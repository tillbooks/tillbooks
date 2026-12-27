// @ts-nocheck
/**
 * NON-AUTHOR CRITIC PROBES, ROUND 3, of G24 slice K6 (the status door after the K6R2-H1, M1, L1, L3 fixes).
 * Report: `docs/planning/critics/config-k6-r3-code-critic.md`. Every number below is synthetic.
 *
 * A probe that FAILS on the branch (a real defect) carries `{ todo: '<finding id>' }` so the suite stays green and the
 * fixer un-todos it. A probe that passes stays as a regression test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ACTIONS } from '../../dist/api/registry.js';
import { FAMILY_DEFS, STATUS_FAMILIES } from '../../dist/core/customization/process/statusFamilies.js';
import { SCENARIOS, fixture, seatFor } from '../api/conformance-contract.mjs';

/** Every status-changing UPDATE of the named tables becomes a no-op (a racing writer moved the row first), logged. */
function forceRace(db, tables) {
  db.exec('CREATE TEMP TABLE IF NOT EXISTS k6r3_skips (t TEXT, old TEXT, new TEXT)');
  for (const table of tables) {
    db.exec(
      `CREATE TEMP TRIGGER IF NOT EXISTS k6r3_race_${table} BEFORE UPDATE OF status ON main.${table} ` +
        `WHEN NEW.status IS NOT OLD.status BEGIN INSERT INTO temp.k6r3_skips VALUES ('${table}', OLD.status, NEW.status); ` +
        `SELECT RAISE(IGNORE); END`,
    );
  }
}

const ALL_TABLES = STATUS_FAMILIES.map((f) => FAMILY_DEFS[f].table);

function runRaced(name) {
  const a = ACTIONS.find((x) => x.name === name);
  const fx = fixture();
  try {
    const input = SCENARIOS[name](fx);
    forceRace(fx.deps.store.db, ALL_TABLES);
    const r = a.run(seatFor(fx, name), input);
    const skips = fx.deps.store.db.prepare('SELECT t, old, new FROM temp.k6r3_skips').all();
    return { r, skips };
  } finally {
    fx.deps.store.close();
  }
}

/**
 * The refusal census exempts six verbs as a whole (`SKIP_IS_DESIGN`). The exemption is only sound while each of them
 * skips nothing but its side-effect move: the PO close or re-open of a match, the time entry a release finds already
 * restored. Pinned here, so a new money move inside one of those verbs cannot hide behind the verb-wide exemption.
 */
test('K6-R3 probe census scope: the six exempt verbs skip only their side-effect family', () => {
  const allowed = {
    billing_release_time: 'time_entry',
    billing_release_credited_time: 'time_entry',
    match_bill: 'purchase_order',
    match_three_way_create: 'purchase_order',
    match_three_way_override: 'purchase_order',
    match_three_way_reverse: 'purchase_order',
  };
  const wrong = [];
  for (const [name, table] of Object.entries(allowed)) {
    const { r, skips } = runRaced(name);
    assert.equal(r.ok, true, `${name} answers ok under the forced race (${JSON.stringify(r).slice(0, 200)})`);
    assert.ok(skips.length > 0, `${name}: the forced race reaches its side-effect move`);
    for (const s of skips) if (s.t !== table) wrong.push(`${name}: skipped ${s.t} ${s.old}>${s.new}`);
  }
  assert.deepEqual(wrong, []);
});

/**
 * K6R2-H1 moved `revertReimbursedClaimsForPayment` (the claim walk-back of a reversed reimbursement payment) onto the
 * throwing `moveStatus`, but no suite reached it: a dist mutant that restores `tryMoveStatus` there survived every
 * slice suite. This probe forces the race on the claim alone: reimburse a claim of CHF 40.00 by bank, then reverse
 * the payment while the claim's `reimbursed -> approved` walk-back is skipped. The payment must not be reversed over
 * a claim that still reads `reimbursed`: the call refuses and the journal keeps its lines.
 */
test('K6-R3 probe race (payment reversal): a skipped claim walk-back reverses no reimbursement payment', () => {
  const fx = fixture();
  try {
    const input = SCENARIOS.expense_claim_reimburse(fx);
    const reimburse = ACTIONS.find((x) => x.name === 'expense_claim_reimburse');
    const paid = reimburse.run(seatFor(fx, 'expense_claim_reimburse'), input);
    assert.equal(paid.ok, true, JSON.stringify(paid).slice(0, 300));
    assert.ok(typeof paid.paymentId === 'string', 'the bank reimbursement made a payment');
    const db = fx.deps.store.db;
    const linesBefore = db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
    forceRace(db, ['expense_claim']);
    const reverse = ACTIONS.find((x) => x.name === 'reverse_payment');
    const r = reverse.run(seatFor(fx, 'reverse_payment'), {
      workspaceId: fx.workspaceId,
      paymentId: paid.paymentId,
      date: '2026-07-16',
      intent: 'reverse_payment',
      idempotencyKey: 'k6r3-rev-1',
    });
    const skips = db.prepare('SELECT t, old, new FROM temp.k6r3_skips').all();
    const linesAfter = db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n;
    const claim = db.prepare('SELECT status FROM expense_claim WHERE workspace_id = ? AND id = ?').get(fx.workspaceId, input.claimId);
    assert.equal(claim.status, 'reimbursed');
    assert.equal(r.ok, false, `reverse_payment answered ok over a skipped claim walk-back (skips: ${JSON.stringify(skips)})`);
    assert.equal(r.error, 'status_changed', JSON.stringify(r).slice(0, 300));
    assert.equal(linesAfter, linesBefore, 'no reversal lines were posted');
  } finally {
    fx.deps.store.close();
  }
});

/**
 * K6R3-L1: the K6-M1 census promises that no write verb answers a refused status move as `unexpected_error`. Three
 * purchase-order writers (`po_send`, `po_cancel`, `po_close_short`) still do: K0's `movePoStatus` throws a plain
 * `Error("purchase_order po_1: draft -> sent not written (status_changed)")`, which the registry maps to
 * `unexpected_error`, and the census's `/status door/` message filter does not match it. Nothing is written (the
 * transaction rolls back, `partial: false`) and each writer reads the order inside its own write transaction, so no
 * real second process reaches it; the answer is still the wrong code for a race.
 */
test('K6-R3 probe refusal face: a raced purchase-order writer answers status_changed', { todo: 'K6R3-L1' }, () => {
  const wrong = [];
  for (const name of ['po_send', 'po_cancel', 'po_close_short']) {
    const { r } = runRaced(name);
    if (!(r.ok === false && r.error === 'status_changed')) wrong.push(`${name}: ${r.ok ? 'ok' : r.error} ${r.message ?? ''}`);
  }
  assert.deepEqual(wrong, []);
});
