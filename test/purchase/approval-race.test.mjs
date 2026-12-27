// @ts-nocheck
/**
 * Two money-path races a paper critic found on develop da94f5a4f (18.12.2026), both defect repairs.
 *
 * The Studio and `till mcp` write the SAME SQLite file, so every check that reads before its transaction
 * can be overtaken by the other writer:
 *
 *  1. `approve_vendor_bill` read the bill before its transaction and posted whatever the row said at
 *     commit: an approver who saw CHF 4'000 posted CHF 40'000. Now the read, the guards and an optional
 *     `expectedFingerprint` (the bill's `approvalFingerprint` as the approver saw it) run inside the ONE
 *     IMMEDIATE transaction that writes, and the approval UPDATE is status-guarded with a row count of 1.
 *  2. `release_payment_batch` read the run before its transaction and released it with an unguarded
 *     UPDATE: two releases both answered ok and the second overwrote `released_by`. Now read and update
 *     share one IMMEDIATE transaction, the UPDATE is guarded on an unreleased draft, row count 1, and the
 *     loser gets `already_released` naming the first releaser.
 *
 * The second writer is a REAL second connection on the same file (`location`), injected at the moment the
 * first caller opens its transaction (the seam `test/retainers/critic-0424.test.mjs` uses), which is the
 * latest moment another process can commit before the first one holds the write lock. The same-connection
 * cases below inject a write AFTER the in-transaction read, which no other process can do; they exist to
 * prove the status guard and the row-count check bite on their own.
 *
 * MUTANTS, each run against this file on 18.12.2026 (the emitted dist/*.js lines of the fix weakened, the
 * file run, the lines restored; never committed):
 *  - M0 approve, the develop shape (read and guards before the transaction, no row count): tests 1, 2, 3 red.
 *  - M1 approve: the read and guards moved back BEFORE `ctx.store.tx`, fingerprint compared on that
 *    pre-transaction row: test 1 red (it posts CHF 40'000 under a CHF 4'000 fingerprint).
 *  - M2 approve: the `changed !== 1` check removed: test 3 red.
 *  - M3 approve: `AND status = 'draft'` removed from the approval UPDATE: test 3 red.
 *  - M4 approve: the fingerprint comparison removed: tests 1 and 4 red.
 *  - M0 release, the develop shape (read before the transaction, unguarded UPDATE, no row count): tests 7, 8 red.
 *  - M5 release: `AND released_at IS NULL` removed from the release UPDATE: test 8 red.
 *  - M6 release: the `changed !== 1` check removed: test 8 red.
 *  - M7 release: the read and guards moved back BEFORE `ctx.store.tx`: all green, because the guarded
 *    UPDATE (M5, M6) catches the race. Stated, not hidden: for the release the in-transaction read is the
 *    first layer and the guarded UPDATE the second; the second is proven alone, the pair by M0.
 * Fixtures are synthetic by construction.
 *
 * ROUND 2 MUTANTS (critic FAIL 18.12.2026), on SRC this time: each weakens a src line, re-emits that file's
 * dist with the project's TypeScript (module ESNext; the emit is byte-identical to the build's apart from
 * blank lines), runs this file and critic-race-probes.test.mjs, restores src and dist; never committed.
 * Test numbers are this file's.
 *  - F-a fingerprint without the would-be posting: test 14 red (the VAT period setting moves only the posting).
 *  - F-b without the payee: tests 12 and probe P2a (the IBAN) red.
 *  - F-c without the lines: test 12 red.          - F-d without the retention: test 12 red.
 *  - F-e `received_date` added to the ignore list: tests 11 and 12 red.
 *  - G-1 approve UPDATE without `AND status = 'draft'`: test 3 red.   - G-2 approve without `changed !== 1`: test 3 red.
 *  - G-3 the fingerprint comparison off: tests 1, 4 and probe P2a red.
 *  - G-4 postBillRow without its posted-flip row count: test 20 red.
 *  - G-5 void UPDATE without its status guard: test 19 red.
 *  - G-6 release without `AND released_at IS NULL`: test 8 red.        - G-7 release without its row count: test 8 red.
 *  - G-8 generate without its status guard: test 16 red.               - G-9 generate without its row count: test 16 red.
 *  - G-10 discard without its status guard: test 17 red.               - G-11 mark paid without its status guard: test 18 red.
 *  - G-12 discard with its read back BEFORE the transaction and no guard (the develop shape): tests 15 and 17 red.
 * Studio (app/src/surfaces/Bills/BillEditor.tsx, Bills.round2-drawer.test.tsx):
 *  - S-1 Freigeben sends the refreshed prop's fingerprint (the critic's F2 shape): the saved-echo test and
 *    the re-read test red.  - S-2 a save does not restamp from its echo: the same two red.
 * Every mutant bit; none survived.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import {
  createVendorBill,
  updateVendorBillDraft,
  approveVendorBill,
  postVendorBill,
  voidVendorBill,
  vendorBillEcho,
} from '../../dist/core/purchase/index.js';
import { APPROVAL_FINGERPRINT_IGNORES } from '../../dist/core/purchase/vendorBill.js';
import {
  releasePaymentBatch,
  createPaymentBatch,
  setCreditorBankProfile,
  generatePain001,
  discardPaymentBatch,
  markBatchPaid,
} from '../../dist/core/banking/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, addVendor, billInput, billRow, payablesBalance, secondWorkspace } from './support.mjs';
import { world, postedBill, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';

const ENTRY_COUNT = (store, ws) => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ws).n;
const LINE_COUNT = (store, ws) =>
  store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(ws).n;
const AUDIT_COUNT = (store, ws) => store.db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ?').get(ws).n;

/** A book on a file, a second connection on it, and a context per actor on each. */
function twoConnections(build) {
  const dir = mkdtempSync(join(tmpdir(), 'till-approval-race-'));
  const location = join(dir, 'book.db');
  const t = build(location);
  const storeB = new SqliteStore({ location, clock: t.clock });
  const on = (store, actor) =>
    makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });
  const close = () => {
    t.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { t, storeB, on, close };
}

/** Run `interloper` once, the moment `store` opens its next transaction (before the caller's own read in it). */
function atNextTransaction(store, interloper) {
  const orig = store.tx.bind(store);
  let armed = true;
  store.tx = (fn) => {
    if (armed) {
      armed = false;
      interloper();
    }
    return orig(fn);
  };
  return () => {
    store.tx = orig;
  };
}

/** Run `interloper` once on the SAME connection, inside the open transaction, right before `verb` memoises. */
function beforeMemo(store, verb, interloper) {
  const orig = store.rememberIdempotent.bind(store);
  let armed = true;
  store.rememberIdempotent = (ws, key, v, compute) => {
    if (armed && v === verb) {
      armed = false;
      interloper();
    }
    return orig(ws, key, v, compute);
  };
  return () => {
    store.rememberIdempotent = orig;
  };
}

// --- 1. approve_vendor_bill -----------------------------------------------------------------------------

function billWorld(location) {
  const t = setup(location !== undefined ? { location } : {});
  const vendor = addVendor(t.ctx, 'Synthetica Werkzeug AG', 'v-race');
  const draft = must(createVendorBill(t.ctx, billInput(t, vendor, { amountMinor: 400000, taxCode: 'none', idempotencyKey: 'race-draft' })));
  return { ...t, vendor, billId: draft.vendorBillId };
}

test('approve: a second writer changes the amount after the approver read it: the approval refuses, nothing is booked', () => {
  const w = twoConnections((location) => billWorld(location));
  try {
    const { t } = w;
    const approver = w.on(t.store, 'user_2');
    const drafterElsewhere = w.on(w.storeB, 'user_1');
    const seen = vendorBillEcho(approver, t.billId).approvalFingerprint;
    assert.match(seen, /^vbf2:[0-9a-f]{64}$/);
    const entries0 = ENTRY_COUNT(t.store, t.workspaceId);

    const restore = atNextTransaction(t.store, () => {
      must(updateVendorBillDraft(drafterElsewhere, { vendorBillId: t.billId, amountMinor: 4000000, idempotencyKey: 'race-edit' }), 'the second writer');
    });
    const res = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'race-ap', expectedFingerprint: seen });
    restore();

    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'approval_version_mismatch');
    assert.equal(res.expectedFingerprint, seen);
    assert.notEqual(res.actualFingerprint, seen);
    assert.equal(ENTRY_COUNT(t.store, t.workspaceId), entries0, 'nothing booked');
    const row = billRow(t.store, t.workspaceId, t.billId);
    assert.equal(row.status, 'draft');
    assert.equal(row.approved_by, null);
    assert.equal(payablesBalance(t.store, t.workspaceId), 0, 'no CHF 40\'000 reached 2000 Kreditoren');

    // The approver reads again and approves what the bill says now: that posts, with the new amount.
    const now = vendorBillEcho(approver, t.billId).approvalFingerprint;
    const again = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'race-ap-2', expectedFingerprint: now });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(payablesBalance(t.store, t.workspaceId), 4000000);
  } finally {
    w.close();
  }
});

test('approve without a fingerprint (an existing caller): another person posts it first on the other connection: refused, one entry, the first approver stays', () => {
  const w = twoConnections((location) => billWorld(location));
  try {
    const { t } = w;
    const approver = w.on(t.store, 'user_2');
    const otherApprover = w.on(w.storeB, 'user_3');
    const entries0 = ENTRY_COUNT(t.store, t.workspaceId);
    const restore = atNextTransaction(t.store, () => {
      must(approveVendorBill(otherApprover, { vendorBillId: t.billId, idempotencyKey: 'race-other' }), 'the other approver');
    });
    const res = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'race-mine' });
    restore();
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'not_a_draft');
    assert.equal(ENTRY_COUNT(t.store, t.workspaceId), entries0 + 1, 'exactly one posting');
    assert.equal(payablesBalance(t.store, t.workspaceId), 400000, 'the bill is owed once');
    assert.equal(billRow(t.store, t.workspaceId, t.billId).approved_by, 'user_3');
  } finally {
    w.close();
  }
});

test('approve: status guard + row count (approve): a draft that stops being one after the in-transaction read posts nothing', () => {
  const t = billWorld();
  const approver = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids, ...ledgerPorts({ store: t.store, workspaceId: t.workspaceId, ids: t.ids }) });
  const entries0 = ENTRY_COUNT(t.store, t.workspaceId);
  const restore = beforeMemo(t.store, 'approve_vendor_bill', () => {
    t.store.db.prepare("UPDATE vendor_bill SET status = 'void', void_reason = 'discarded meanwhile' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.billId);
  });
  const res = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'guard-ap' });
  restore();
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'not_a_draft');
  assert.equal(ENTRY_COUNT(t.store, t.workspaceId), entries0, 'nothing booked');
  // The refusal rolled the whole transaction back, the interloper's write with it (it ran inside it).
  const row = billRow(t.store, t.workspaceId, t.billId);
  assert.equal(row.approved_by, null);
  assert.equal(row.entry_id, null);
});

test('approve: a stale fingerprint is refused approval_version_mismatch; a title change keeps the fingerprint; a malformed one is invalid_input', () => {
  const t = billWorld();
  const approver = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids, ...ledgerPorts({ store: t.store, workspaceId: t.workspaceId, ids: t.ids }) });
  const seen = vendorBillEcho(approver, t.billId).approvalFingerprint;
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, title: 'Werkzeug Juli', idempotencyKey: 'fp-title' }));
  assert.equal(vendorBillEcho(approver, t.billId).approvalFingerprint, seen, 'a word is not a money fact');
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, dueDate: '2026-08-31', idempotencyKey: 'fp-due' }));
  const entries0 = ENTRY_COUNT(t.store, t.workspaceId);
  const stale = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'fp-ap', expectedFingerprint: seen });
  assert.equal(stale.error, 'approval_version_mismatch', JSON.stringify(stale));
  assert.equal(ENTRY_COUNT(t.store, t.workspaceId), entries0);
  assert.equal(approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'fp-bad', expectedFingerprint: '' }).field, 'expectedFingerprint');
  // The refusal was not memoised: the same key with the current fingerprint posts.
  const current = vendorBillEcho(approver, t.billId).approvalFingerprint;
  assert.equal(approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'fp-ap', expectedFingerprint: current }).ok, true);
  assert.equal(vendorBillEcho(approver, t.billId).approvalFingerprint, null, 'a posted bill carries no fingerprint');
});

test('approve: a replay with the same key writes the same rows (journal entries and lines counted)', () => {
  const t = billWorld();
  const approver = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids, ...ledgerPorts({ store: t.store, workspaceId: t.workspaceId, ids: t.ids }) });
  const fp = vendorBillEcho(approver, t.billId).approvalFingerprint;
  const first = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'rp-ap', expectedFingerprint: fp });
  assert.equal(first.ok, true, JSON.stringify(first));
  const counts = [ENTRY_COUNT(t.store, t.workspaceId), LINE_COUNT(t.store, t.workspaceId), AUDIT_COUNT(t.store, t.workspaceId)];
  const replay = approveVendorBill(approver, { vendorBillId: t.billId, idempotencyKey: 'rp-ap', expectedFingerprint: fp });
  assert.deepEqual(replay, first, 'the first answer, replayed');
  assert.deepEqual([ENTRY_COUNT(t.store, t.workspaceId), LINE_COUNT(t.store, t.workspaceId), AUDIT_COUNT(t.store, t.workspaceId)], counts);
  assert.equal(payablesBalance(t.store, t.workspaceId), 400000);
});

test('approve: §H-TENANT: another workspace cannot approve this bill, even with its fingerprint', () => {
  const t = billWorld();
  const other = secondWorkspace(t);
  const fp = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
  const entries0 = ENTRY_COUNT(t.store, t.workspaceId);
  const res = approveVendorBill(other.ctx, { vendorBillId: t.billId, idempotencyKey: 'xt-ap', expectedFingerprint: fp });
  assert.equal(res.error, 'not_found', JSON.stringify(res));
  assert.equal(vendorBillEcho(other.ctx, t.billId), null);
  assert.equal(ENTRY_COUNT(t.store, t.workspaceId), entries0);
  assert.equal(ENTRY_COUNT(t.store, other.workspaceId), 0);
  assert.equal(billRow(t.store, t.workspaceId, t.billId).status, 'draft');
});

// --- 2. release_payment_batch ---------------------------------------------------------------------------

function runWorld(location) {
  const t = world(location !== undefined ? { location } : {});
  const bill = postedBill(t, { grossMinor: 100000, seed: 'rr' });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'rr-cbp' }));
  must(settingsSet(t.ctx, { key: 'creditor_payments.release_threshold_minor', value: 50000, idempotencyKey: 'rr-t' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'rr-b' }));
  return { ...t, batchId: batch.batchId };
}

const batchRow = (store, ws, id) => store.db.prepare('SELECT status, released_by, released_at FROM payment_batch WHERE workspace_id = ? AND id = ?').get(ws, id);

test('release: two releases on two connections: the second is refused already_released and released_by stays the first releaser', () => {
  const w = twoConnections((location) => runWorld(location));
  try {
    const { t } = w;
    const mine = w.on(t.store, 'user_2');
    const theirs = w.on(w.storeB, 'user_3');
    const restore = atNextTransaction(t.store, () => {
      must(releasePaymentBatch(theirs, { batchId: t.batchId, idempotencyKey: 'rel-theirs' }), 'the first release');
    });
    const res = releasePaymentBatch(mine, { batchId: t.batchId, idempotencyKey: 'rel-mine' });
    restore();
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, 'already_released');
    assert.equal(res.releasedBy, 'user_3');
    assert.equal(batchRow(t.store, t.workspaceId, t.batchId).released_by, 'user_3', 'never overwritten');
  } finally {
    w.close();
  }
});

test('release: status guard + row count (release): a run released after the in-transaction read is refused, released_by kept', () => {
  const t = runWorld();
  const mine = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids });
  const restore = beforeMemo(t.store, 'release_payment_batch', () => {
    t.store.db.prepare("UPDATE payment_batch SET released_by = 'user_3', released_at = ? WHERE workspace_id = ? AND id = ?").run(t.clock.now(), t.workspaceId, t.batchId);
  });
  const audits0 = AUDIT_COUNT(t.store, t.workspaceId);
  const res = releasePaymentBatch(mine, { batchId: t.batchId, idempotencyKey: 'rel-guard' });
  restore();
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'already_released');
  assert.equal(res.releasedBy, 'user_3');
  assert.equal(AUDIT_COUNT(t.store, t.workspaceId), audits0, 'no release audited');
});

test('release: a replay with the same key returns the first result without a second write', () => {
  const t = runWorld();
  const mine = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_2', clock: t.clock, ids: t.ids });
  const first = releasePaymentBatch(mine, { batchId: t.batchId, idempotencyKey: 'rel-rp' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = [batchRow(t.store, t.workspaceId, t.batchId), ENTRY_COUNT(t.store, t.workspaceId), LINE_COUNT(t.store, t.workspaceId), AUDIT_COUNT(t.store, t.workspaceId)];
  const replay = releasePaymentBatch(mine, { batchId: t.batchId, idempotencyKey: 'rel-rp' });
  assert.deepEqual(replay, first);
  assert.deepEqual([batchRow(t.store, t.workspaceId, t.batchId), ENTRY_COUNT(t.store, t.workspaceId), LINE_COUNT(t.store, t.workspaceId), AUDIT_COUNT(t.store, t.workspaceId)], before);
  // A different key is the second release, and it is refused.
  assert.equal(releasePaymentBatch(mine, { batchId: t.batchId, idempotencyKey: 'rel-rp-2' }).error, 'already_released');
});

test('release: §H-TENANT: another workspace cannot release this run', () => {
  const t = runWorld();
  const other = secondWorkspace(t);
  const res = releasePaymentBatch(other.ctx, { batchId: t.batchId, idempotencyKey: 'rel-xt' });
  assert.equal(res.error, 'not_found', JSON.stringify(res));
  const row = batchRow(t.store, t.workspaceId, t.batchId);
  assert.equal(row.released_by, null);
  assert.equal(row.released_at, null);
});

// --- 3. The fingerprint derives from what posts (critic 18.12.2026, F1 + F3 + Low) ------------------------

const fpOf = (t, id) => vendorBillEcho(t.ctx, id).approvalFingerprint;

test('fingerprint: the ignore list is exactly the words and workflow stamps (widening it is a reviewed change here)', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(APPROVAL_FINGERPRINT_IGNORES)), {
    vendor_bill: [
      'workspace_id', 'title', 'note', 'owner_actor', 'receipt_ref', 'status', 'entry_id', 'reversal_entry_id', 'void_reason',
      'posted_at', 'idempotency_key', 'created_by', 'created_at', 'approved_by', 'approved_at', 'rejected_reason',
      'rejected_by', 'rejected_at', 'hold_reason', 'held_by', 'held_at', 'replaces_bill_id', 'written_off_minor',
    ],
    vendor_bill_line: ['id', 'workspace_id', 'vendor_bill_id', 'text', 'created_at'],
    bill_retention: ['id', 'workspace_id', 'vendor_bill_id', 'created_by', 'created_at'],
    creditor_bank_profile: [
      'id', 'workspace_id', 'contact_id', 'updated_by', 'updated_at', 'pending_iban', 'pending_is_qr_iban', 'pending_by',
      'pending_at', 'pending_source', 'confirmed', 'payment_hold_reason',
    ],
  });
});

/** A draft with lines, a retention and a payee profile, so every covered table has a row to change. */
function richDraft() {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Synthetica Bau AG', 'v-rich');
  must(createAccount(t.ctx, { number: '2009', name: 'Garantierückbehalte Kreditoren', type: 'liability', idempotencyKey: 'acc-ret' }));
  must(settingsSet(t.ctx, { key: 'bills.retention_account', value: '2009', idempotencyKey: 'ret-on' }));
  must(setCreditorBankProfile(t.ctx, { vendorId: vendor, iban: SAVINGS_IBAN, idempotencyKey: 'rich-cbp' }));
  const { amountMinor, ...head } = billInput(t, vendor, { idempotencyKey: 'rich-draft' });
  void amountMinor;
  const draft = must(
    createVendorBill(t.ctx, {
      ...head,
      receivedDate: '2026-07-02',
      retentionMinor: 5000,
      lines: [
        { amountMinor: 60000, taxCode: 'VST-M', accountId: t.acc('6500') },
        { amountMinor: 48100, taxCode: 'VST-M', accountId: t.acc('6500') },
      ],
    }),
  );
  return { t, vendor, billId: draft.vendorBillId };
}

/** A different value of the same kind, for a raw one-column change. */
const other = (v) => (v === null ? 'x-changed' : typeof v === 'number' ? v + 1 : `${v}-changed`);
const otherInt = (v) => (v === null ? 1 : Number(v) + 1000);
/** The other allowed value of a CHECK (kind IN (...)) column. */
const ENUM_OTHER = {
  'vendor_bill_line.kind': (v) => (v === 'discount' ? 'normal' : 'discount'),
  // A JSON column takes another valid document: two percent splits of the line.
  'vendor_bill_line.splits_json': (v) => (v === null ? JSON.stringify([{ percent: 60 }, { percent: 40 }]) : null),
};

test('fingerprint: EVERY covered column of the bill, its lines, its retention and its payee moves it, one at a time', () => {
  const tables = [
    { table: 'vendor_bill', where: (w) => ['id = ?', w.billId] },
    { table: 'vendor_bill_line', where: (w) => ['vendor_bill_id = ? AND position = (SELECT MIN(position) FROM vendor_bill_line WHERE vendor_bill_id = ?)', w.billId, w.billId] },
    { table: 'bill_retention', where: (w) => ['vendor_bill_id = ?', w.billId] },
    { table: 'creditor_bank_profile', where: (w) => ['contact_id = ?', w.vendor] },
  ];
  const checked = [];
  for (const { table, where } of tables) {
    const probe = richDraft();
    const cols = probe.t.store.db.prepare(`PRAGMA table_info(${table})`).all();
    for (const col of cols) {
      if (APPROVAL_FINGERPRINT_IGNORES[table].includes(col.name) || col.name === 'id') continue;
      const w = richDraft();
      const [clause, ...params] = where(w);
      const row = w.t.store.db.prepare(`SELECT ${col.name} AS v FROM ${table} WHERE workspace_id = ? AND ${clause}`).get(w.t.workspaceId, ...params);
      assert.ok(row !== undefined, `${table} has a row for the probe`);
      const before = fpOf(w.t, w.billId);
      // A CHECK-constrained column takes the other value its CHECK allows (an enum, a 0/1 flag).
      const candidates = [ENUM_OTHER[`${table}.${col.name}`]?.(row.v), /INT/i.test(col.type) ? otherInt(row.v) : other(row.v), /INT/i.test(col.type) ? (Number(row.v) === 1 ? 0 : 1) : undefined]
        .filter((c) => c !== undefined);
      w.t.store.db.pragma('foreign_keys = OFF');
      let moved = false;
      for (const next of candidates) {
        try {
          w.t.store.db.prepare(`UPDATE ${table} SET ${col.name} = ? WHERE workspace_id = ? AND ${clause}`).run(next, w.t.workspaceId, ...params);
          moved = true;
          break;
        } catch (e) {
          if (!/CHECK constraint/.test(String(e))) throw new Error(`${table}.${col.name}: ${e}`);
        }
      }
      w.t.store.db.pragma('foreign_keys = ON');
      assert.ok(moved, `${table}.${col.name}: no candidate value passed its CHECK; add it to ENUM_OTHER`);
      assert.notEqual(fpOf(w.t, w.billId), before, `${table}.${col.name} changed and the fingerprint did not move`);
      checked.push(`${table}.${col.name}`);
    }
  }
  // The census: the columns this test changed, so a dropped table or an empty loop cannot pass silently.
  for (const must of ['vendor_bill.received_date', 'vendor_bill.due_date', 'vendor_bill.fx_rate', 'vendor_bill.contact_id', 'vendor_bill.payment_reference', 'vendor_bill.payment_message',
    'vendor_bill_line.account_id', 'vendor_bill_line.splits_json', 'vendor_bill_line.project_id', 'vendor_bill_line.item_id', 'bill_retention.amount_minor', 'creditor_bank_profile.iban']) {
    assert.ok(checked.includes(must), `${must} was probed`);
  }
});

test('fingerprint: a title, a note or an owner never moves it', () => {
  const w = richDraft();
  const before = fpOf(w.t, w.billId);
  w.t.store.db.prepare("UPDATE vendor_bill SET title = 'Neu', note = 'intern', owner_actor = 'user_9' WHERE workspace_id = ? AND id = ?").run(w.t.workspaceId, w.billId);
  assert.equal(fpOf(w.t, w.billId), before);
});

test('fingerprint: what posts moves it without a column moving (F1): the VAT period setting under a received date', () => {
  const w = richDraft();
  const before = fpOf(w.t, w.billId);
  must(settingsSet(w.t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'vpd' }));
  assert.notEqual(fpOf(w.t, w.billId), before, 'the entry date moved to the Eingangsdatum and the fingerprint moved with it');
});

// --- 4. The sibling status flips (critic 18.12.2026, F4 and its sweep) --------------------------------------

function generatedRun(location) {
  const t = world(location !== undefined ? { location } : {});
  const bill = postedBill(t, { grossMinor: 100000, seed: 'gr' });
  must(setCreditorBankProfile(t.ctx, { vendorId: bill.vendorId, iban: SAVINGS_IBAN, idempotencyKey: 'gr-cbp' }));
  const batch = must(createPaymentBatch(t.ctx, { bankAccountId: t.bankAccountId, itemIds: [bill.vendorBillId], executionDate: '2026-07-20', idempotencyKey: 'gr-b' }));
  return { ...t, batchId: batch.batchId };
}
const PAYMENTS = (t) => t.store.db.prepare('SELECT COUNT(*) AS n FROM payment WHERE workspace_id = ?').get(t.workspaceId).n;
const batchStatus = (t) => t.store.db.prepare('SELECT status FROM payment_batch WHERE workspace_id = ? AND id = ?').get(t.workspaceId, t.batchId).status;

test('discard vs mark paid on two connections: the discard is refused already_paid and never overwrites paid', () => {
  const w = twoConnections((location) => generatedRun(location));
  try {
    const { t } = w;
    must(generatePain001(t.ctx, { batchId: t.batchId, idempotencyKey: 'dp-g' }));
    const elsewhere = w.on(w.storeB, 'user_1');
    const restore = atNextTransaction(t.store, () => {
      must(markBatchPaid(elsewhere, { batchId: t.batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'dp-paid' }), 'the other connection pays');
    });
    const res = discardPaymentBatch(t.ctx, { batchId: t.batchId, confirmation: true, idempotencyKey: 'dp-discard' });
    restore();
    assert.equal(res.error, 'already_paid', JSON.stringify(res));
    assert.equal(batchStatus(t), 'paid');
  } finally {
    w.close();
  }
});

test('generate: status guard + row count: a run discarded after the in-transaction read is never turned into generated', () => {
  const t = generatedRun();
  const restore = beforeMemo(t.store, 'generate_pain001', () => {
    t.store.db.prepare("UPDATE payment_batch SET status = 'discarded' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.batchId);
  });
  const res = generatePain001(t.ctx, { batchId: t.batchId, idempotencyKey: 'gg-1' });
  restore();
  assert.equal(res.error, 'batch_discarded', JSON.stringify(res));
  assert.notEqual(batchStatus(t), 'generated');
});

test('discard: status guard + row count: a run paid after the in-transaction read is refused already_paid', () => {
  const t = generatedRun();
  const restore = beforeMemo(t.store, 'discard_payment_batch', () => {
    t.store.db.prepare("UPDATE payment_batch SET status = 'paid' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.batchId);
  });
  const res = discardPaymentBatch(t.ctx, { batchId: t.batchId, idempotencyKey: 'dd-1' });
  restore();
  assert.equal(res.error, 'already_paid', JSON.stringify(res));
  assert.notEqual(batchStatus(t), 'discarded');
});

test('mark paid: status guard + row count: a run discarded after the read posts no payment', () => {
  const t = generatedRun();
  must(generatePain001(t.ctx, { batchId: t.batchId, idempotencyKey: 'mp-g' }));
  const p0 = PAYMENTS(t);
  const restore = beforeMemo(t.store, 'mark_batch_paid', () => {
    t.store.db.prepare("UPDATE payment_batch SET status = 'discarded' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.batchId);
  });
  const res = markBatchPaid(t.ctx, { batchId: t.batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: 'mp-1' });
  restore();
  assert.equal(res.error, 'batch_discarded', JSON.stringify(res));
  assert.equal(PAYMENTS(t), p0, 'no payment posted for a discarded run');
});

test('void: status guard + row count: a bill that changed status after the in-transaction read is not voided over it', () => {
  const t = billWorld();
  const restore = beforeMemo(t.store, 'void_vendor_bill', () => {
    t.store.db.prepare("UPDATE vendor_bill SET status = 'void' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.billId);
  });
  const res = voidVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'vv-1' });
  restore();
  assert.equal(res.error, 'already_void', JSON.stringify(res));
});

test('post: the posted flip must touch the one draft: a bill voided after the read books no entry', () => {
  const t = billWorld();
  const e0 = ENTRY_COUNT(t.store, t.workspaceId);
  const restore = beforeMemo(t.store, 'post_vendor_bill', () => {
    t.store.db.prepare("UPDATE vendor_bill SET status = 'void' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.billId);
  });
  const res = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'pp-1' });
  restore();
  assert.equal(res.error, 'already_void', JSON.stringify(res));
  assert.equal(ENTRY_COUNT(t.store, t.workspaceId), e0, 'the entry rolled back with the refusal');
});
