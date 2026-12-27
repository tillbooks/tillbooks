// @ts-nocheck
/**
 * Critic round 2 on claude/fix-approval-race-1812 (18.12.2026): R2-F1 and L1, both defect repairs. Synthetic
 * data only, every fixture invented here.
 *
 * R2-F1, THE CLASS: the Studio approval drawer adopted server state it never showed as "what the approver saw".
 * Round 1 hit it through a refreshed prop, round 2 through the SAVE ECHO: `update_vendor_bill_draft` is a
 * patch, so a field the drawer does not send (the Eingangsdatum, the QR reference, the lines, the payee IBAN
 * in its own table) keeps whatever a second writer stored, the echo carries that change, and the drawer took
 * the echo's fingerprint as its stamp. Fixed at the WRITE: `update_vendor_bill_draft` takes an optional
 * `expectedFingerprint` and compares it with `approvalFingerprintOf` inside its ONE IMMEDIATE transaction,
 * before it writes; a difference is `approval_version_mismatch` and stores nothing. The Studio sends its
 * stamp on every save (Bills.round2-drawer.test.tsx), so the echo it adopts is the shown bill plus its own
 * edit. D172: optional on the wire, so agents and older callers keep today's behaviour.
 *
 * L1: `reject_vendor_bill` read the bill before any transaction and ignored the UPDATE's row count, so a bill
 * approved and posted between the read and the write answered ok and left a `reject` audit row on a posted
 * bill. Now one IMMEDIATE transaction, the status-guarded UPDATE must touch one row, else `not_a_draft`.
 *
 * MUTANTS, each run on 18.12.2026 (the src line weakened, `tsc -p tsconfig.json`, this file run, src restored and
 * rebuilt; never committed). Test numbers are this file's.
 *  - M1 update: the fingerprint comparison off (`actual !== actual`): tests 1, 2, 3, 4, 5 red.
 *  - M2 update: no outer transaction (read and comparison before the write lock, only the memo's own
 *    transaction left): tests 2 and 7 red.
 *  - M3 update: the draft UPDATE without `AND status = 'draft'`: test 7 red.
 *  - M4 update: the draft UPDATE's row-count check off: test 7 red.
 *  - M5 reject: no outer transaction, row count kept: test 10 red. Test 9 stays green, stated and not hidden:
 *    the guarded UPDATE with its row count catches the two-connection race on its own; the in-transaction read
 *    is the first layer, the guarded UPDATE the second, and the pair is proven by M5+M6.
 *  - M6 reject: the row-count check off: test 10 red.   - M5+M6 (the round-2 shape): tests 9 and 10 red.
 *  - M7 reject: the UPDATE without `AND status = 'draft'`: test 10 red.
 *  - M8 update: the receivedDate merge line removed: tests 1, 2 and 12 red.
 * Studio (app/src/surfaces/Bills/BillEditor.tsx, run against Bills.round2-drawer.test.tsx):
 *  - S1 the save sends no `expectedFingerprint`: both new save tests red.
 *  - S2 a refused save adopts the refusal's `actualFingerprint` (a silent adopt): the refused-save test red.
 *  - S3 a save restamps from the refreshed prop instead of the checked echo: three drawer tests red.
 * Every mutant bit except M5 alone, explained above.
 *
 * The critic's own probe (critic-race-r2-probes.test.mjs on claude/critic-race-r2-1812) saves WITHOUT a stamp,
 * the D172 path an agent keeps; test 1 here is that probe with the stamp the Studio now always sends.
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
  updateVendorBillReference,
  approveVendorBill,
  rejectVendorBill,
  vendorBillEcho,
} from '../../dist/core/purchase/index.js';
import { setCreditorBankProfile, confirmCreditorIban } from '../../dist/core/banking/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, addVendor, billInput, billRow, secondWorkspace } from './support.mjs';
import { must } from '../banking/bank-inbox-support.mjs';

const ENTRIES = (store, ws) => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ws).n;
const AUDITS = (store, ws, action) =>
  store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND action = ?").get(ws, action).n;
const ENTRY_DATE = (store, ws, billId) =>
  store.db.prepare('SELECT e.date AS d FROM journal_entry e JOIN vendor_bill b ON b.entry_id = e.id WHERE b.workspace_id = ? AND b.id = ?').get(ws, billId)?.d;

const on = (store, t, actor) =>
  makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });

/** A draft of CHF 4'000 by user_1; `user_2` is the approver with the drawer open. */
function draftWorld(location, extra = {}) {
  const t = setup(location !== undefined ? { location } : {});
  const vendor = addVendor(t.ctx, 'Synthetica Werkzeug AG', 'v-r3');
  const draft = must(createVendorBill(t.ctx, billInput(t, vendor, { amountMinor: 400000, taxCode: 'none', idempotencyKey: 'r3-draft', ...extra })));
  return { ...t, vendor, billId: draft.vendorBillId, approver: on(t.store, t, 'user_2') };
}

/** The drawer's save of a note: its own fields only, never the Eingangsdatum, the reference, the lines or an IBAN. */
const drawerSave = (ctx, billId, stamp, key, note = 'geprüft') =>
  updateVendorBillDraft(ctx, { vendorBillId: billId, note, currency: 'CHF', idempotencyKey: key, ...(stamp === undefined ? {} : { expectedFingerprint: stamp }) });

/** A refused save stored nothing: the row's note is untouched, no update audit row, no memo under the key. */
function assertNothingStored(t, key, notesBefore, updatesBefore) {
  assert.equal(billRow(t.store, t.workspaceId, t.billId).note ?? null, notesBefore, 'the note was not written');
  assert.equal(AUDITS(t.store, t.workspaceId, 'update'), updatesBefore, 'no update audit row');
  const memo = t.store.db
    .prepare("SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = ?")
    .get(t.workspaceId, JSON.stringify(['update_vendor_bill_draft', t.billId, key])).n;
  assert.equal(memo, 0, 'no memo under the refused key');
}

/** One file, two connections: the Studio and `till mcp`. */
function twoConnections(extra) {
  const dir = mkdtempSync(join(tmpdir(), 'till-approval-race-save-'));
  const location = join(dir, 'book.db');
  const t = draftWorld(location, extra);
  const storeB = new SqliteStore({ location, clock: t.clock });
  const close = () => {
    t.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { t, storeB, close };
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

// --- R2-F1 ---------------------------------------------------------------------------------------------------

test('1. R2-F1: B moves the Eingangsdatum while A has the drawer open; A saves a note and approves: both refuse, nothing stored, nothing booked', () => {
  const t = draftWorld(undefined, { receivedDate: '2026-07-02' });
  must(settingsSet(t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'r3-vpd' }));
  // The drawer opens: it shows the July Eingangsdatum and stamps fp0.
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  assert.match(fp0, /^vbf2:[0-9a-f]{64}$/);
  // Writer B (`till mcp`) moves the Eingangsdatum into Q4: another VAT period.
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, receivedDate: '2026-10-05', idempotencyKey: 'r3-b' }));
  const notes0 = billRow(t.store, t.workspaceId, t.billId).note ?? null;
  const updates0 = AUDITS(t.store, t.workspaceId, 'update');
  const entries0 = ENTRIES(t.store, t.workspaceId);

  // A edits the note and clicks Freigeben: the drawer saves with its stamp ...
  const saved = drawerSave(t.approver, t.billId, fp0, 'r3-a');
  assert.equal(saved.ok, false, `the save took a draft the drawer never showed: ${JSON.stringify(saved).slice(0, 300)}`);
  assert.equal(saved.error, 'approval_version_mismatch');
  assert.equal(saved.expectedFingerprint, fp0);
  assert.notEqual(saved.actualFingerprint, fp0);
  assertNothingStored(t, 'r3-a', notes0, updates0);
  // ... and the approval with the only stamp it may hold (fp0) refuses too: Q4 is never booked unseen.
  const res = approveVendorBill(t.approver, { vendorBillId: t.billId, idempotencyKey: 'r3-ap', expectedFingerprint: fp0 });
  assert.equal(res.error, 'approval_version_mismatch', JSON.stringify(res).slice(0, 300));
  assert.equal(ENTRIES(t.store, t.workspaceId), entries0, 'nothing booked');
  assert.equal(billRow(t.store, t.workspaceId, t.billId).status, 'draft');

  // A reopens the bill, sees October, saves under the new stamp: the echo is that bill plus the note, and it posts in Q4.
  const fp1 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  const again = must(drawerSave(t.approver, t.billId, fp1, 'r3-a'), 'the same key, now under the current stamp');
  assert.equal(again.vendorBill.note, 'geprüft');
  const posted = approveVendorBill(t.approver, { vendorBillId: t.billId, idempotencyKey: 'r3-ap', expectedFingerprint: again.vendorBill.approvalFingerprint });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 300));
  assert.equal(ENTRY_DATE(t.store, t.workspaceId, t.billId), '2026-10-05', 'the period the approver saw');
});

test('2. R2-F1 on two connections: B commits the Eingangsdatum the moment A\'s save opens its transaction: the save refuses', () => {
  const w = twoConnections({ receivedDate: '2026-07-02' });
  try {
    const { t } = w;
    must(settingsSet(t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'r3-vpd2' }));
    const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
    const writerB = on(w.storeB, t, 'user_1');
    const notes0 = billRow(t.store, t.workspaceId, t.billId).note ?? null;
    const updates0 = AUDITS(t.store, t.workspaceId, 'update');
    const restore = atNextTransaction(t.store, () => {
      must(updateVendorBillDraft(writerB, { vendorBillId: t.billId, receivedDate: '2026-10-05', idempotencyKey: 'r3-b2' }), 'writer B');
    });
    const saved = drawerSave(t.approver, t.billId, fp0, 'r3-a2');
    restore();
    assert.equal(saved.error, 'approval_version_mismatch', JSON.stringify(saved).slice(0, 300));
    // B's write is the one row update; A's left nothing.
    assertNothingStored(t, 'r3-a2', notes0, updates0 + 1);
    assert.equal(billRow(t.store, t.workspaceId, t.billId).received_date, '2026-10-05');
  } finally {
    w.close();
  }
});

test('3. R2-F1 probe: a changed QR reference refuses the drawer\'s save', () => {
  const t = draftWorld();
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  must(updateVendorBillReference(t.ctx, { vendorBillId: t.billId, paymentReferenceKind: 'qrr', paymentReference: '210000000003139471430009017', idempotencyKey: 'r3-qr' }), 'writer B');
  const notes0 = billRow(t.store, t.workspaceId, t.billId).note ?? null;
  const updates0 = AUDITS(t.store, t.workspaceId, 'update');
  const saved = drawerSave(t.approver, t.billId, fp0, 'r3-qa');
  assert.equal(saved.error, 'approval_version_mismatch', JSON.stringify(saved).slice(0, 300));
  assertNothingStored(t, 'r3-qa', notes0, updates0);
});

test('4. R2-F1 probe: changed lines refuse the drawer\'s save', () => {
  const t = draftWorld();
  const lines = (a, b) => [
    { text: 'Werkzeug', amountMinor: a, taxCode: 'none', accountId: t.acc('6500') },
    { text: 'Zubehör', amountMinor: b, taxCode: 'none', accountId: t.acc('6000') },
  ];
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, lines: lines(300000, 100000), idempotencyKey: 'r3-l0' }), 'the draft gets two lines');
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  // Writer B moves money between the lines: the same total, other accounts.
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, lines: lines(100000, 300000), idempotencyKey: 'r3-l1' }), 'writer B');
  const notes0 = billRow(t.store, t.workspaceId, t.billId).note ?? null;
  const updates0 = AUDITS(t.store, t.workspaceId, 'update');
  const saved = drawerSave(t.approver, t.billId, fp0, 'r3-la');
  assert.equal(saved.error, 'approval_version_mismatch', JSON.stringify(saved).slice(0, 300));
  assertNothingStored(t, 'r3-la', notes0, updates0);
});

test('5. R2-F1 probe: a confirmed new payee IBAN refuses the drawer\'s save', () => {
  const t = draftWorld();
  must(setCreditorBankProfile(t.ctx, { vendorId: t.vendor, iban: 'CH9300762011623852957', idempotencyKey: 'r3-iban1' }));
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  // A new IBAN is proposed (it waits) and a person confirms it: only the confirmation moves the paid IBAN.
  must(setCreditorBankProfile(t.ctx, { vendorId: t.vendor, iban: 'CH5604835012345678009', idempotencyKey: 'r3-iban2' }));
  const confirmer = on(t.store, t, 'user_3');
  must(confirmCreditorIban(confirmer, { vendorId: t.vendor, confirm: true, iban: 'CH5604835012345678009', idempotencyKey: 'r3-iban-c' }), 'the confirmation');
  assert.notEqual(vendorBillEcho(t.approver, t.billId).approvalFingerprint, fp0);
  const notes0 = billRow(t.store, t.workspaceId, t.billId).note ?? null;
  const updates0 = AUDITS(t.store, t.workspaceId, 'update');
  const saved = drawerSave(t.approver, t.billId, fp0, 'r3-ia');
  assert.equal(saved.error, 'approval_version_mismatch', JSON.stringify(saved).slice(0, 300));
  assertNothingStored(t, 'r3-ia', notes0, updates0);
});

test('6. update: a checked save echoes the shown bill plus its edit; a replay answers the first result whatever stamp it carries; no stamp is today\'s behaviour; a blank stamp is invalid_input', () => {
  const t = draftWorld();
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  const first = must(drawerSave(t.approver, t.billId, fp0, 'r3-ok'));
  assert.equal(first.vendorBill.approvalFingerprint, vendorBillEcho(t.approver, t.billId).approvalFingerprint);
  const updates1 = AUDITS(t.store, t.workspaceId, 'update');
  const replay = drawerSave(t.approver, t.billId, 'vbf2:other', 'r3-ok');
  assert.deepEqual(replay, first, 'a replay answers the first result, whatever the stamp');
  assert.equal(AUDITS(t.store, t.workspaceId, 'update'), updates1, 'the replay wrote nothing');
  // D172: an agent or an older caller without a stamp keeps the patch semantics of today.
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, amountMinor: 410000, idempotencyKey: 'r3-agent' }), 'no stamp');
  assert.equal(drawerSave(t.approver, t.billId, '  ', 'r3-blank').error, 'invalid_input');
});

test('7. update: status guard + row count: a draft that stops being one after the in-transaction read is not written', () => {
  const t = draftWorld();
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  const restore = beforeMemo(t.store, 'update_vendor_bill_draft', () => {
    t.store.db.prepare("UPDATE vendor_bill SET status = 'void', void_reason = 'discarded meanwhile' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.billId);
  });
  const res = drawerSave(t.approver, t.billId, fp0, 'r3-guard');
  restore();
  assert.equal(res.ok, false, JSON.stringify(res).slice(0, 300));
  assert.equal(res.error, 'not_a_draft');
  // The refusal rolled the whole transaction back, the interloper's write with it (it ran inside it).
  const row = billRow(t.store, t.workspaceId, t.billId);
  assert.equal(row.status, 'draft');
  assert.equal(row.note ?? null, null);
});

test('8. update: §H-TENANT: another workspace\'s save with this bill\'s stamp answers not_found and never a fingerprint', () => {
  const t = draftWorld();
  const fp0 = vendorBillEcho(t.approver, t.billId).approvalFingerprint;
  const other = secondWorkspace(t);
  const res = drawerSave(other.ctx, t.billId, fp0, 'r3-x');
  assert.equal(res.error, 'not_found', JSON.stringify(res));
  assert.equal(JSON.stringify(res).includes('vbf2:'), false);
});

// --- L1 reject_vendor_bill -----------------------------------------------------------------------------------

test('9. L1: B approves and posts the bill the moment A\'s reject opens its transaction: the reject refuses not_a_draft, no reject audit row, no memo', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const otherApprover = on(w.storeB, t, 'user_3');
    const rejects0 = AUDITS(t.store, t.workspaceId, 'reject');
    const restore = atNextTransaction(t.store, () => {
      must(approveVendorBill(otherApprover, { vendorBillId: t.billId, idempotencyKey: 'r3-other-ap' }), 'the other approver');
    });
    const res = rejectVendorBill(t.approver, { vendorBillId: t.billId, reason: 'falscher Betrag', idempotencyKey: 'r3-rej' });
    restore();
    assert.equal(res.error, 'not_a_draft', JSON.stringify(res).slice(0, 300));
    assert.equal(res.status, 'posted');
    assert.equal(AUDITS(t.store, t.workspaceId, 'reject'), rejects0, 'no rejection on record that never happened');
    const row = billRow(t.store, t.workspaceId, t.billId);
    assert.equal(row.rejected_reason ?? null, null);
    const memo = t.store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = ?')
      .get(t.workspaceId, JSON.stringify(['reject_vendor_bill', t.billId, 'r3-rej'])).n;
    assert.equal(memo, 0);
  } finally {
    w.close();
  }
});

test('10. L1: status guard + row count (reject): a draft that stops being one after the in-transaction read records no rejection', () => {
  const t = draftWorld();
  const rejects0 = AUDITS(t.store, t.workspaceId, 'reject');
  const restore = beforeMemo(t.store, 'reject_vendor_bill', () => {
    t.store.db.prepare("UPDATE vendor_bill SET status = 'void', void_reason = 'discarded meanwhile' WHERE workspace_id = ? AND id = ?").run(t.workspaceId, t.billId);
  });
  const res = rejectVendorBill(t.approver, { vendorBillId: t.billId, reason: 'falscher Betrag', idempotencyKey: 'r3-rej-g' });
  restore();
  assert.equal(res.error, 'not_a_draft', JSON.stringify(res).slice(0, 300));
  assert.equal(AUDITS(t.store, t.workspaceId, 'reject'), rejects0);
  const row = billRow(t.store, t.workspaceId, t.billId);
  assert.equal(row.status, 'draft', 'the whole transaction rolled back, the interloper with it');
  assert.equal(row.rejected_reason ?? null, null);
});

test('11. L1: a reject of a draft still works and replays its first answer', () => {
  const t = draftWorld();
  const first = must(rejectVendorBill(t.approver, { vendorBillId: t.billId, reason: 'falscher Betrag', idempotencyKey: 'r3-rej-ok' }));
  assert.equal(first.rejectedReason, 'falscher Betrag');
  const again = rejectVendorBill(t.approver, { vendorBillId: t.billId, reason: 'falscher Betrag', idempotencyKey: 'r3-rej-ok' });
  assert.deepEqual(again, first);
  assert.equal(AUDITS(t.store, t.workspaceId, 'reject'), 1);
});

test('12. update keeps the Eingangsdatum it is not given, and takes the one it is given (the patch semantics the drawer relies on)', () => {
  const t = draftWorld(undefined, { receivedDate: '2026-07-02' });
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, note: 'ohne Datum', idempotencyKey: 'r3-rd1' }));
  assert.equal(billRow(t.store, t.workspaceId, t.billId).received_date, '2026-07-02', 'an edit that does not name it keeps it');
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, receivedDate: '2026-10-05', idempotencyKey: 'r3-rd2' }));
  assert.equal(billRow(t.store, t.workspaceId, t.billId).received_date, '2026-10-05', 'an edit that names it writes it');
});
