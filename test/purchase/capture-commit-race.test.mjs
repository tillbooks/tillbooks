// @ts-nocheck
/**
 * Round 5 on claude/fix-approval-race-1812 (18.12.2026), unit 1: `capture_commit`, the measured defect R4-F1.
 * Synthetic data only, every fixture invented here.
 *
 * THE DEFECT: the Belegerfassung's Buchen committed the capture's LIVE fields and posted under the stamp the commit
 * minted from them. A second writer (the agent over MCP on the same SQLite file, D12) re-extracting the amount and
 * the IBAN between the person's look and Buchen booked the agent's figures under a matching stamp. Now `get_capture`
 * and `list_captures` answer `captureFingerprint`, the commit takes it as `expectedCaptureFingerprint` and compares
 * it INSIDE its one IMMEDIATE transaction (the status read, the hold plan and the file-link check moved there too),
 * and a difference THROWS `figures_changed`, so nothing is written and nothing is memoised. D172: absent, the commit
 * takes the fields as they stand.
 *
 * THE INVARIANT asserted: what posts is what the person saw. After the refusal there is no vendor bill, no journal
 * entry and no memo, the capture is still under review, and the same key then commits the fields the person reads
 * again.
 *
 * MUTANTS, each run on 18.12.2026 (the src line weakened, `npm run build`, this file run, src restored and rebuilt;
 * never committed). Test numbers are this file's. No unique index, trigger or replay key stands behind the check:
 * the commit's key is new on every refused attempt, and the capture row has no constraint on its fields.
 *  - C1 the comparison off (`actual !== actual`): tests 1, 2 and 3 red.
 *  - C2 the stamp read BEFORE the transaction (computed outside `run`, compared inside): test 1 red (the
 *    two-connection race); tests 2 and 3 stay green, stated: on one connection the stale stamp is caught by the
 *    comparison alone, and only a second connection can use the window the transaction closes.
 *  - C3 the refusal RETURNED instead of thrown (memoised): tests 1 and 3 red (a memo under the refused key; the retry
 *    under the same key replays the refusal).
 * Studio (`npx vitest run --maxWorkers=4` on app/src/surfaces/Capture/Capture.post-stamp.test.tsx):
 *  - S4 the commit sends no expectedCaptureFingerprint: both round-5 tests red.
 * Every mutant bit. In C1 the measured red was the defect itself: "the commit drafted figures the person never saw".
 *
 * Round 6 (R5-F1, the critic of 18.12.2026): `get_capture` and `list_captures` computed the stamp in a SECOND read of
 * the live fields, outside any transaction, so a second connection committing between the two reads gave the old
 * fields under the new stamp. Now both stamp the rows they already read. Tests 7 and 8 put writer B between the field
 * read and the next statement. Mutant measured 18.12.2026 (same procedure):
 *  - C4 the second read restored in both verbs (`captureFingerprintOf(ctx, row.id)` for the stamp): tests 7 and 8
 *    red, each `ok:true` with a CHF 1000.00 draft the person never saw; tests 1 to 6 stay green.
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
import { captureIntake, captureExtract, captureCommit, getCapture, listCaptures, postVendorBill } from '../../dist/core/purchase/index.js';
import { createContact } from '../../dist/core/sales/index.js';
import { buildScorReference } from '../../dist/core/sales/qrbill.js';
import { getAction } from '../../dist/api/registry.js';
import { setup, secondWorkspace } from './support.mjs';
import { must } from '../banking/bank-inbox-support.mjs';

const count = (store, ws, table) => store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(ws).n;
const MEMO = (store, ws, captureId, key) =>
  store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND verb = 'capture_commit' AND key = ?").get(ws, JSON.stringify([captureId, key])).n;
const on = (store, t, actor) =>
  makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });

const RASTER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 8, 15, 16, 23, 42, 7, 9]).toString('base64');
const qrBill = (amount, iban, ref) =>
  [
    'SPC', '0200', '1', iban,
    'S', 'Beispiel Druckerei GmbH', 'Seeweg', '12', '6000', 'Luzern', 'CH',
    '', '', '', '', '', '', '',
    amount, 'CHF',
    '', '', '', '', '', '', '',
    'SCOR', buildScorReference(ref), '', 'EPD',
  ].join('\n');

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

/** A capture the agent read at CHF 100.00 (plain IBAN), one file, the Studio (A) and `till mcp` (B). */
function world(location) {
  const t = setup(location !== undefined ? { location } : {});
  const vendor = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Beispiel Druckerei GmbH', idempotencyKey: 'r5-cv' })).contact.id;
  const intake = must(captureIntake(t.ctx, { contentBase64: RASTER, mime: 'image/png', filename: 'beleg.png', idempotencyKey: 'r5-in' }));
  must(captureExtract(t.ctx, { captureId: intake.captureId, source: 'agent', qrPayload: qrBill('100.00', 'CH9300762011623852957', 'R5CAP1'), idempotencyKey: 'r5-x1' }));
  return { t, vendor, captureId: intake.captureId };
}
const target = (w) => ({ kind: 'vendor_bill', vendorId: w.vendor, billDate: '2026-07-01', taxCode: 'none', expenseAccountId: w.t.acc('6500') });
const agentReExtracts = (ctx, captureId) =>
  must(captureExtract(ctx, { captureId, source: 'agent', qrPayload: qrBill('1000.00', 'CH5604835012345678009', 'R5CAP2'), idempotencyKey: 'r5-x2' }), 'writer B');
const liveAmount = (t, captureId) => getCapture(t.ctx, { captureId }).fields.find((f) => f.key === 'amount' && !f.superseded)?.value;

test('1. two connections: B re-extracts CHF 1000 with another IBAN the moment A\'s commit opens its transaction: figures_changed, nothing drafted, nothing posted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-capture-race-'));
  const location = join(dir, 'book.db');
  const w = world(location);
  const storeB = new SqliteStore({ location, clock: w.t.clock });
  try {
    const { t, captureId } = w;
    const seen = getCapture(t.ctx, { captureId });
    assert.equal(seen.fields.find((f) => f.key === 'amount' && !f.superseded).value.minor, 10000, 'the person sees CHF 100.00');
    const stamp = seen.captureFingerprint;
    assert.match(stamp, /^cfp1:[0-9a-f]{64}$/);
    const bills0 = count(t.store, t.workspaceId, 'vendor_bill');
    const entries0 = count(t.store, t.workspaceId, 'journal_entry');
    const restore = atNextTransaction(t.store, () => agentReExtracts(on(storeB, t, 'agent'), captureId));
    const res = captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: stamp, idempotencyKey: `capture-commit:${captureId}` });
    restore();
    assert.equal(res.ok, false, `the commit drafted figures the person never saw: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(res.error, 'figures_changed');
    assert.equal(res.expectedCaptureFingerprint, stamp);
    assert.notEqual(res.actualCaptureFingerprint, stamp);
    assert.equal(liveAmount(t, captureId).minor, 100000, 'B\'s extraction stands');
    // The money invariant: no draft, no entry, the capture still under review, no memo.
    assert.equal(count(t.store, t.workspaceId, 'vendor_bill'), bills0, 'no vendor bill drafted');
    assert.equal(count(t.store, t.workspaceId, 'journal_entry'), entries0, 'nothing posted');
    assert.equal(getCapture(t.ctx, { captureId }).capture.status, 'needs_review');
    assert.equal(MEMO(t.store, t.workspaceId, captureId, `capture-commit:${captureId}`), 0, 'no memo under the refused key');
  } finally {
    w.t.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2. one connection, the critic\'s probe: the person sees CHF 100, the agent re-extracts CHF 1000, the Belegerfassung\'s commit and post book nothing', () => {
  const w = world();
  const { t, captureId } = w;
  const stamp = getCapture(t.ctx, { captureId }).captureFingerprint;
  agentReExtracts(t.ctx, captureId);
  const entries0 = count(t.store, t.workspaceId, 'journal_entry');
  const res = captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: stamp, idempotencyKey: `capture-commit:${captureId}` });
  assert.equal(res.error, 'figures_changed', JSON.stringify(res).slice(0, 300));
  assert.equal(res.targetId, undefined, 'no target to post');
  assert.equal(count(t.store, t.workspaceId, 'vendor_bill'), 0);
  assert.equal(count(t.store, t.workspaceId, 'journal_entry'), entries0);
});

test('3. the refusal is not memoised: the person reads again and the SAME key commits and posts what it says now', () => {
  const w = world();
  const { t, captureId } = w;
  const stale = getCapture(t.ctx, { captureId }).captureFingerprint;
  agentReExtracts(t.ctx, captureId);
  const key = `capture-commit:${captureId}`;
  assert.equal(captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: stale, idempotencyKey: key }).error, 'figures_changed');
  const fresh = getCapture(t.ctx, { captureId }).captureFingerprint;
  assert.notEqual(fresh, stale);
  const commit = captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: fresh, idempotencyKey: key });
  assert.equal(commit.ok, true, JSON.stringify(commit).slice(0, 300));
  const bill = t.store.db.prepare('SELECT gross_minor FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(t.workspaceId, commit.targetId);
  assert.equal(bill.gross_minor, 100000, 'the draft is the figures the person read the second time');
  const posted = postVendorBill(t.ctx, { vendorBillId: commit.targetId, idempotencyKey: `capture-post:${captureId}`, expectedFingerprint: commit.approvalFingerprint });
  assert.equal(posted.ok, true, JSON.stringify(posted).slice(0, 300));
  // A replay answers the first result, whatever stamp it carries.
  const replay = captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: stale, idempotencyKey: key });
  assert.deepEqual(replay, commit);
});

test('4. D172: no stamp is today\'s behaviour, and a blank stamp is invalid_input that writes nothing', () => {
  const w = world();
  const { t, captureId } = w;
  const blank = captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: '', idempotencyKey: 'r5-blank' });
  assert.equal(blank.error, 'invalid_input');
  assert.equal(blank.field, 'expectedCaptureFingerprint');
  assert.equal(count(t.store, t.workspaceId, 'vendor_bill'), 0);
  agentReExtracts(t.ctx, captureId);
  const plain = captureCommit(t.ctx, { captureId, target: target(w), idempotencyKey: 'r5-plain' });
  assert.equal(plain.ok, true, JSON.stringify(plain).slice(0, 300));
  const bill = t.store.db.prepare('SELECT gross_minor FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(t.workspaceId, plain.targetId);
  assert.equal(bill.gross_minor, 100000, 'without a stamp the commit takes the live fields');
});

test('5. get_capture and list_captures answer the same stamp; it moves with a field and is fenced per workspace', () => {
  const w = world();
  const { t, captureId } = w;
  const one = getCapture(t.ctx, { captureId }).captureFingerprint;
  const listed = listCaptures(t.ctx, {}).captures.find((c) => c.id === captureId).captureFingerprint;
  assert.match(one, /^cfp1:[0-9a-f]{64}$/);
  assert.equal(listed, one);
  agentReExtracts(t.ctx, captureId);
  assert.notEqual(getCapture(t.ctx, { captureId }).captureFingerprint, one);
  const other = secondWorkspace(t);
  const x = getCapture(other.ctx, { captureId });
  assert.equal(x.error, 'not_found');
  assert.equal(JSON.stringify(x).includes('cfp1:'), false);
  const xc = captureCommit(other.ctx, { captureId, target: target(w), expectedCaptureFingerprint: one, idempotencyKey: 'r5-x' });
  assert.equal(xc.error, 'not_found');
});

test('6. the MCP verb carries expectedCaptureFingerprint in its schema', () => {
  const action = getAction('capture_commit');
  assert.ok(action.inputSchema.properties.expectedCaptureFingerprint, 'capture_commit schema names expectedCaptureFingerprint');
});

/**
 * Round 6 (R5-F1): writer B commits at the first statement A prepares AFTER the read's field rows (the moment a
 * second read of the stamp would start), or, if the read prepares nothing more, right after it. Either way the
 * response must carry the stamp of the fields it shows, so the commit with that stamp refuses `figures_changed`.
 */
function readWithInterloper(store, read, interloper) {
  const db = store.db;
  const orig = db.prepare.bind(db);
  let seenFields = false;
  let fired = false;
  db.prepare = (sql) => {
    if (!fired && seenFields) {
      fired = true;
      interloper();
    }
    if (sql.includes('FROM capture_fields')) seenFields = true;
    return orig(sql);
  };
  let res;
  try {
    res = read();
  } finally {
    db.prepare = orig;
  }
  if (!fired) interloper();
  return res;
}

for (const [n, verb, read] of [
  [7, 'get_capture', (t, captureId) => getCapture(t.ctx, { captureId })],
  [8, 'list_captures', (t, captureId) => listCaptures(t.ctx, {}).captures.find((c) => c.id === captureId)],
]) {
  test(`${n}. two connections: B re-extracts CHF 1000 between ${verb}'s field read and the stamp: the stamp is of the fields shown, the commit refuses`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-capture-race-'));
    const location = join(dir, 'book.db');
    const w = world(location);
    const storeB = new SqliteStore({ location, clock: w.t.clock });
    try {
      const { t, captureId } = w;
      const seen = readWithInterloper(t.store, () => read(t, captureId), () => agentReExtracts(on(storeB, t, 'agent'), captureId));
      assert.equal(seen.fields.find((f) => f.key === 'amount' && !f.superseded).value.minor, 10000, 'the person sees CHF 100.00');
      assert.equal(liveAmount(t, captureId).minor, 100000, 'B\'s extraction stands');
      const res = captureCommit(t.ctx, { captureId, target: target(w), expectedCaptureFingerprint: seen.captureFingerprint, idempotencyKey: `capture-commit:${captureId}` });
      assert.equal(res.ok, false, `the commit drafted figures the person never saw: ${JSON.stringify(res).slice(0, 300)}`);
      assert.equal(res.error, 'figures_changed');
      assert.equal(count(t.store, t.workspaceId, 'vendor_bill'), 0, 'no vendor bill drafted');
    } finally {
      w.t.store.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
