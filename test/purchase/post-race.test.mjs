// @ts-nocheck
/**
 * Round 4 on claude/fix-approval-race-1812 (18.12.2026): the last instance of the class on the money path, a defect
 * repair. Synthetic data only, every fixture invented here.
 *
 * THE CLASS: the Studio acts on a vendor bill it read earlier while a second writer (the agent over MCP, or another
 * Studio tab: D12 puts both on the same SQLite file) may have changed it meanwhile. Rounds 1 to 3 closed it for
 * `approve_vendor_bill`, `release_payment_batch` and `update_vendor_bill_draft`. `post_vendor_bill` (below the
 * approval threshold, no second person) had the same hole: Buchen in the bill drawer, the bill panel and the
 * Belegerfassung booked whatever stood in the row at post time, not what the person saw. Now the verb takes an
 * optional `expectedFingerprint` and compares it with `approvalFingerprintOf` inside the ONE IMMEDIATE transaction
 * that posts, after the replay recall and the status guards; a difference is `approval_version_mismatch` and writes
 * nothing (no entry, no status flip, no audit row, no memo). D172: absent, the verb behaves as before (agents).
 *
 * MUTANTS, each run on 18.12.2026 (the src line weakened, `npm run build`, this file run, src restored and rebuilt;
 * never committed). Test numbers are this file's.
 *  - P1 post: the fingerprint comparison off (`actual !== actual`): tests 1, 2, 3, 9 red.
 *  - P2 post: no outer transaction (the read and the comparison before the write lock, only the memo's own
 *    transaction left): tests 1 and 2 red, the two-connection races. Tests 3 and 9 stay green, stated and not
 *    hidden: on one connection the stale stamp is caught by the comparison alone; the outer transaction is what
 *    closes the window between that comparison and the post, and only a second connection can use it.
 *  - P3 capture: the commit answers no approvalFingerprint (tsc flags the unused local and emits anyway): test 9 red.
 * Studio (`npx vitest run --maxWorkers=4` on Bills.post-stamp.test.tsx and Capture.post-stamp.test.tsx):
 *  - S1 BillEditor's Buchen sends no `expectedFingerprint`: the four drawer tests red.
 *  - S2 BillPanel's Buchen sends no `expectedFingerprint`: the two panel tests red.
 *  - S3 Capture's post sends no `expectedFingerprint`: the two capture tests red.
 * Every mutant bit.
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
  postVendorBill,
  vendorBillEcho,
  captureIntake,
  captureExtract,
  captureCommit,
} from '../../dist/core/purchase/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { buildScorReference } from '../../dist/core/sales/qrbill.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, addVendor, billInput, billRow, billCounts, secondWorkspace } from './support.mjs';
import { must } from '../banking/bank-inbox-support.mjs';

const ENTRIES = (store, ws) => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(ws).n;
const ENTRY_DATE = (store, ws, billId) =>
  store.db.prepare('SELECT e.date AS d FROM journal_entry e JOIN vendor_bill b ON b.entry_id = e.id WHERE b.workspace_id = ? AND b.id = ?').get(ws, billId)?.d;
const MEMO = (store, ws, billId, key) =>
  store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = ?').get(ws, JSON.stringify(['post_vendor_bill', billId, key])).n;

const on = (store, t, actor) =>
  makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });

/** A draft of CHF 4'000 under the threshold (none is set): the person posts it alone. */
function draftWorld(location, extra = {}) {
  const t = setup(location !== undefined ? { location } : {});
  const vendor = addVendor(t.ctx, 'Synthetica Werkzeug AG', 'v-r4');
  const draft = must(createVendorBill(t.ctx, billInput(t, vendor, { amountMinor: 400000, taxCode: 'none', idempotencyKey: 'r4-draft', ...extra })));
  return { ...t, vendor, billId: draft.vendorBillId };
}

/** One file, two connections: the Studio (A) and `till mcp` (B). */
function twoConnections(extra) {
  const dir = mkdtempSync(join(tmpdir(), 'till-post-race-'));
  const location = join(dir, 'book.db');
  const t = draftWorld(location, extra);
  const storeB = new SqliteStore({ location, clock: t.clock });
  const close = () => {
    t.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { t, storeB, writerB: on(storeB, t, 'user_1'), close };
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

/** A refused post wrote nothing: the same rows everywhere (entries, lines, audit trail), still a draft, no memo. */
function assertNothingWritten(t, key, countsBefore) {
  assert.deepEqual(billCounts(t.store, t.workspaceId), countsBefore, 'no entry, no line, no audit row');
  const row = billRow(t.store, t.workspaceId, t.billId);
  assert.equal(row.status, 'draft', 'no status flip');
  assert.equal(row.entry_id ?? null, null);
  assert.equal(MEMO(t.store, t.workspaceId, t.billId, key), 0, 'no memo under the refused key');
}

test('1. two connections: B moves the Eingangsdatum the moment A\'s Buchen opens its transaction: the post refuses, the journal count is unchanged', () => {
  const w = twoConnections({ receivedDate: '2026-07-02' });
  try {
    const { t } = w;
    must(settingsSet(t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'r4-vpd' }));
    const fp0 = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
    assert.match(fp0, /^vbf2:[0-9a-f]{64}$/);
    const entries0 = ENTRIES(t.store, t.workspaceId);
    let countsAfterB;
    const restore = atNextTransaction(t.store, () => {
      must(updateVendorBillDraft(w.writerB, { vendorBillId: t.billId, receivedDate: '2026-10-05', idempotencyKey: 'r4-b1' }), 'writer B');
      countsAfterB = billCounts(t.store, t.workspaceId);
    });
    const res = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-a1', expectedFingerprint: fp0 });
    restore();
    assert.equal(res.ok, false, `the post booked a bill the person never saw: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(res.error, 'approval_version_mismatch');
    assert.equal(res.expectedFingerprint, fp0);
    assert.notEqual(res.actualFingerprint, fp0);
    assert.equal(ENTRIES(t.store, t.workspaceId), entries0, 'the journal count is unchanged');
    assertNothingWritten(t, 'r4-a1', countsAfterB);
    assert.equal(billRow(t.store, t.workspaceId, t.billId).received_date, '2026-10-05', 'B\'s write stands');
  } finally {
    w.close();
  }
});

test('2. two connections: B changes the amount the moment A\'s Buchen opens its transaction: the post refuses, nothing booked', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const fp0 = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
    const entries0 = ENTRIES(t.store, t.workspaceId);
    let countsAfterB;
    const restore = atNextTransaction(t.store, () => {
      must(updateVendorBillDraft(w.writerB, { vendorBillId: t.billId, amountMinor: 940000, idempotencyKey: 'r4-b2' }), 'writer B');
      countsAfterB = billCounts(t.store, t.workspaceId);
    });
    const res = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-a2', expectedFingerprint: fp0 });
    restore();
    assert.equal(res.error, 'approval_version_mismatch', JSON.stringify(res).slice(0, 300));
    assert.equal(ENTRIES(t.store, t.workspaceId), entries0, 'the journal count is unchanged');
    assertNothingWritten(t, 'r4-a2', countsAfterB);
  } finally {
    w.close();
  }
});

test('3. one connection: a changed amount refuses the stale stamp; the person reads again and books what it says now', () => {
  const t = draftWorld();
  const fp0 = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, amountMinor: 410000, idempotencyKey: 'r4-b3' }), 'writer B');
  const counts0 = billCounts(t.store, t.workspaceId);
  const res = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-a3', expectedFingerprint: fp0 });
  assert.equal(res.error, 'approval_version_mismatch', JSON.stringify(res).slice(0, 300));
  assertNothingWritten(t, 'r4-a3', counts0);
  // The same key, now under the current stamp: a refused attempt left no memo behind, so it posts.
  const fp1 = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
  const posted = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-a3', expectedFingerprint: fp1 });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 300));
  assert.equal(billRow(t.store, t.workspaceId, t.billId).status, 'posted');
});

test('4. a matching stamp posts the period the person saw', () => {
  const t = draftWorld(undefined, { receivedDate: '2026-10-05' });
  must(settingsSet(t.ctx, { key: 'bills.vat_period_date', value: 'received_date', idempotencyKey: 'r4-vpd4' }));
  const fp = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
  const posted = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-ok', expectedFingerprint: fp });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 300));
  assert.equal(ENTRY_DATE(t.store, t.workspaceId, t.billId), '2026-10-05');
});

test('5. a replay answers its first result, whatever stamp it carries, and books once', () => {
  const t = draftWorld();
  const fp = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
  const first = must(postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-rp', expectedFingerprint: fp }));
  const counts1 = billCounts(t.store, t.workspaceId);
  const replay = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-rp', expectedFingerprint: 'vbf2:other' });
  assert.deepEqual(replay, first, 'a replay answers the first result');
  const bare = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-rp' });
  assert.deepEqual(bare, first, 'with no stamp too');
  assert.deepEqual(billCounts(t.store, t.workspaceId), counts1, 'the replays wrote nothing');
});

test('6. D172: no stamp is today\'s behaviour: the post books the row as it stands at commit', () => {
  const t = draftWorld();
  must(updateVendorBillDraft(t.ctx, { vendorBillId: t.billId, amountMinor: 410000, idempotencyKey: 'r4-b6' }), 'writer B');
  const entries0 = ENTRIES(t.store, t.workspaceId);
  const posted = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-agent' });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 300));
  assert.equal(ENTRIES(t.store, t.workspaceId), entries0 + 1);
  assert.equal(billRow(t.store, t.workspaceId, t.billId).gross_minor, 410000);
});

test('7. a blank or non-string stamp is invalid_input and writes nothing', () => {
  const t = draftWorld();
  const counts0 = billCounts(t.store, t.workspaceId);
  for (const [i, stamp] of ['', '   ', 42].entries()) {
    const res = postVendorBill(t.ctx, { vendorBillId: t.billId, idempotencyKey: `r4-blank-${i}`, expectedFingerprint: stamp });
    assert.equal(res.error, 'invalid_input', JSON.stringify(res));
    assert.equal(res.field, 'expectedFingerprint');
    assertNothingWritten(t, `r4-blank-${i}`, counts0);
  }
});

test('8. §H-TENANT: another workspace\'s post with this bill\'s stamp answers not_found and never a fingerprint', () => {
  const t = draftWorld();
  const fp = vendorBillEcho(t.ctx, t.billId).approvalFingerprint;
  const other = secondWorkspace(t);
  const counts0 = billCounts(t.store, t.workspaceId);
  const res = postVendorBill(other.ctx, { vendorBillId: t.billId, idempotencyKey: 'r4-x', expectedFingerprint: fp });
  assert.equal(res.error, 'not_found', JSON.stringify(res));
  assert.equal(JSON.stringify(res).includes('vbf2:'), false);
  assertNothingWritten(t, 'r4-x', counts0);
});

// --- the doors and the Belegerfassung -------------------------------------------------------------------------

const RASTER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 4, 6, 8, 10, 12, 14, 16]).toString('base64');
const qrBill = (ref = 'POSTR4') =>
  [
    'SPC', '0200', '1', 'CH9300762011623852957',
    'S', 'Beispiel Druckerei GmbH', 'Seeweg', '12', '6000', 'Luzern', 'CH',
    '', '', '', '', '', '', '',
    '250.00', 'CHF',
    '', '', '', '', '', '', '',
    'SCOR', buildScorReference(ref), '', 'EPD',
  ].join('\n');

test('9. capture_commit answers the draft\'s stamp; a change before the post refuses it, the stamp from the commit posts it', () => {
  const t = setup();
  const v = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Druckerei GmbH', idempotencyKey: 'r4-cv' }));
  const intake = must(captureIntake(t.ctx, { contentBase64: RASTER, mime: 'image/png', filename: 'beleg.png', idempotencyKey: 'r4-in' }));
  must(captureExtract(t.ctx, { captureId: intake.captureId, source: 'operator', qrPayload: qrBill(), idempotencyKey: 'r4-x' }));
  const commit = must(captureCommit(t.ctx, {
    captureId: intake.captureId,
    target: { taxCode: 'none', kind: 'vendor_bill', vendorId: v.contact.id, billDate: '2026-07-01', expenseAccountId: t.acc('6500') },
    idempotencyKey: 'r4-c',
  }));
  assert.match(commit.approvalFingerprint, /^vbf2:[0-9a-f]{64}$/, 'the commit answers the stamp of the draft it made');
  assert.equal(commit.approvalFingerprint, vendorBillEcho(t.ctx, commit.targetId).approvalFingerprint);
  // Writer B moves the amount between the commit and the post: the Belegerfassung's post refuses.
  must(updateVendorBillDraft(t.ctx, { vendorBillId: commit.targetId, amountMinor: 52000, idempotencyKey: 'r4-cb' }), 'writer B');
  const entries0 = ENTRIES(t.store, t.workspaceId);
  const refused = postVendorBill(t.ctx, { vendorBillId: commit.targetId, idempotencyKey: 'r4-cp', expectedFingerprint: commit.approvalFingerprint });
  assert.equal(refused.error, 'approval_version_mismatch', JSON.stringify(refused).slice(0, 300));
  assert.equal(ENTRIES(t.store, t.workspaceId), entries0);
  // A second capture with no interloper: the commit's stamp posts.
  const intake2 = must(captureIntake(t.ctx, { contentBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3, 5, 7, 9, 11, 13, 15, 17]).toString('base64'), mime: 'image/png', filename: 'b2.png', idempotencyKey: 'r4-in2' }));
  must(captureExtract(t.ctx, { captureId: intake2.captureId, source: 'operator', qrPayload: qrBill('POSTR5'), idempotencyKey: 'r4-x2' }));
  const commit2 = must(captureCommit(t.ctx, {
    captureId: intake2.captureId,
    target: { taxCode: 'none', kind: 'vendor_bill', vendorId: v.contact.id, billDate: '2026-07-02', expenseAccountId: t.acc('6500') },
    idempotencyKey: 'r4-c2',
  }));
  const posted = postVendorBill(t.ctx, { vendorBillId: commit2.targetId, idempotencyKey: 'r4-cp2', expectedFingerprint: commit2.approvalFingerprint });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 300));
});

test('10. the MCP verb and its REST twin carry expectedFingerprint (one registry entry, one schema)', () => {
  const action = getAction('post_vendor_bill');
  assert.equal(action.inputSchema.properties.expectedFingerprint?.type, 'string');
  assert.equal((action.inputSchema.required ?? []).includes('expectedFingerprint'), false, 'optional on the wire (D172)');
  assert.match(action.summary, /expectedFingerprint/);
});
