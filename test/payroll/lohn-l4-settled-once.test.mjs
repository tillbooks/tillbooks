// @ts-nocheck
// Lohn L4, R-L87: a wage is settled once, whatever way it was settled. Each way a standing run can settle a person's month
// is walked, a second payment is asked for, and every reader of «was this month paid?» must say the same. SYNTHETIC BY
// CONSTRUCTION: people, IBANs and amounts are invented (`lohn-l1c-support.mjs`).

import test from 'node:test';
import assert from 'node:assert/strict';

import { listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { settledWages } from '../../dist/core/payroll/settledWages.js';
import { paidWagesOf } from '../../dist/core/payroll/inhouse/bookFacts.js';
import { IBAN_AMT, IBAN_A2 } from './payout-support.mjs';
import { runBook } from './lohn-l4-run-support.mjs';
import { advance, book27, carry, must, pay, paidIn, profileP, set, stornoOn } from './lohn-l4-support.mjs';

const MONTH = '2027-05';
const Q_LINE = (t) => ({ employeeId: t.Q, netMinor: 500000 });
const again = (t, key, lines) => pay(t, MONTH, lines ?? [{ employeeId: t.P, netMinor: 5000 }], key, { supplementary: true, overrideReason: 'Nachzahlung' });
const claimed = (t, minor) => carry(t, '2027-01', -minor, 'jan').claim;
const byRun = (t) => set(t, 'payroll.claim_offset', 'by_run');

/** Each way: the book before the run, P's net, and what reaches P's or another account of it. */
const WAYS = [
  { way: 'a transfer', net: 5000, wired: 5000 },
  { way: 'two accounts', net: 5000, wired: 5000, before: (t) => profileP(t, { splitIban: IBAN_A2, splitShareBp: 5000 }, 'split') },
  { way: 'all of it to a garnishment office', net: 5000, wired: 5000, before: (t) => profileP(t, { garnishment: { payeeName: 'Amt Muster', iban: IBAN_AMT, amountMinor: 9000 } }, 'garnish') },
  { way: 'an advance of the whole net', net: 5000, wired: 0, before: (t) => must(advance(t, 8000, '2027-02-01', 'adv')) },
  { way: 'a claim of the whole net', net: 5000, wired: 0, before: (t) => (byRun(t), claimed(t, 8000)) },
  { way: 'an advance and a claim of the whole net', net: 5000, wired: 0, before: (t) => (byRun(t), must(advance(t, 2000, '2027-02-01', 'adv')), claimed(t, 3000)) },
  { way: 'an advance, a claim and a transfer', net: 5000, wired: 2000, before: (t) => (byRun(t), must(advance(t, 1000, '2027-02-01', 'adv')), claimed(t, 2000)) },
  { way: 'a refund on top of the wage', net: 5000, wired: 8000, before: (t) => { set(t, 'payroll.claim_overpaid', 'pay_with_next_run'); const c = carry(t, '2027-01', -3000, 'jan'); paidIn(t, c.claim.claimId, 3000, '2027-02-10', 'pi'); stornoOn(t, c.run.entryId, '2027-02-20', 'jan-rev'); } },
  { way: 'a wage below zero, carried beside other wages', net: -5000, wired: 0 },
  { way: 'a wage below zero alone (claim-only run)', net: -5000, wired: 0, alone: true },
];

for (const { way, net, wired, before, alone } of WAYS) {
  test(`settled once: ${way}`, () => {
    const t = book27({ advances: true, claimOnly: 'post' });
    before?.(t);
    const line = { employeeId: t.P, netMinor: net };
    const run = must(pay(t, MONTH, alone ? [line] : [line, Q_LINE(t)], 'first'), 'first');
    const runId = run.runId ?? run.claimRunId;
    const wages = () => settledWages(t.ctx, { employeeId: t.P, runMonth: MONTH });
    assert.deepEqual(wages().map((w) => [w.runId, w.netMinor, w.wiredMinor]), [[runId, net, wired]]);
    assert.deepEqual(paidWagesOf(t.ctx, t.P).filter((w) => w.month === MONTH).length, 1, 'the in-house reader');

    const entries = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(t.workspaceId).n;
    const n = entries();
    for (const [lines, key] of [[undefined, 'again-1'], [[line, Q_LINE(t)], 'again-2'], [[{ employeeId: t.P, netMinor: -100 }], 'again-3']]) {
      const second = again(t, key, lines);
      assert.equal(second.error, 'employee_already_paid', `${way}: ${JSON.stringify(second)}`);
      assert.deepEqual(second.employees.find((e) => e.employeeId === t.P).runId, runId);
    }
    assert.equal(pay(t, MONTH, [line], 'plain').error, 'month_already_paid');
    assert.equal(entries(), n, 'no second entry');

    // Reversed, the month is free again and is paid once more, then never again; the first run revived counts too.
    const rev = stornoOn(t, run.entryId, '2027-06-01', 'rev');
    assert.deepEqual(wages(), []);
    assert.equal(paidWagesOf(t.ctx, t.P).some((w) => w.month === MONTH), false);
    const rerun = must(pay(t, MONTH, [{ employeeId: t.P, netMinor: 400000 }], 'rerun'), 'rerun');
    assert.equal(again(t, 'again-4').error, 'employee_already_paid');
    stornoOn(t, rerun.entryId, '2027-06-02', 'rerun-rev');
    stornoOn(t, rev, '2027-06-03', 'revived');
    assert.deepEqual(wages().map((w) => w.runId), [runId], 'a reversal that was reversed: the first run stands');
    assert.equal(again(t, 'again-5').error, 'employee_already_paid');
  });
}

test('the list of runs names whose wage was kept entirely, with the net, and only them', () => {
  const t = book27({ advances: true });
  byRun(t);
  claimed(t, 8000);
  must(pay(t, MONTH, [{ employeeId: t.P, netMinor: 5000 }, Q_LINE(t)], 'may'));
  must(pay(t, '2027-06', [{ employeeId: t.P, netMinor: 5000 }, Q_LINE(t)], 'jun'));
  const runs = must(listPayrollNetPayRuns(t.ctx, {})).runs;
  assert.deepEqual(runs.map((r) => [r.runMonth, r.keptEntirely]), [['2027-06', undefined], [MONTH, [{ employeeId: t.P, employeeName: 'Petra Beispiel', netMinor: 5000 }]], ['2027-01', undefined]]);
});

test('US-Q02.15: a wage kept entirely is the basis of the advance limit; a month below zero is none', () => {
  const t = book27({ advances: true });
  byRun(t);
  set(t, 'payroll.advance_limit_pct', 50);
  carry(t, '2027-01', -900000, 'jan');
  assert.equal(advance(t, 100, '2027-02-01', 'none').basis, null, 'only a month below zero');
  must(pay(t, '2027-02', [{ employeeId: t.P, netMinor: 400000 }, Q_LINE(t)], 'feb'));
  const over = advance(t, 200001, '2027-03-01', 'over');
  assert.deepEqual([over.error, over.limitMinor, over.basis], ['advance_over_limit', 200000, { runMonth: '2027-02', netMinor: 400000 }]);
  must(pay(t, '2027-03', [{ employeeId: t.P, netMinor: -100 }, Q_LINE(t)], 'mar'));
  assert.deepEqual(advance(t, 200001, '2027-04-01', 'over2').basis, { runMonth: '2027-02', netMinor: 400000 });
});

test('another workspace\'s runs settle nothing here', () => {
  const t = book27();
  must(pay(t, MONTH, [{ employeeId: t.P, netMinor: 5000 }], 'may'));
  assert.equal(settledWages(t.ctx, {}).length, 1);
  assert.deepEqual(settledWages({ ...t.ctx, workspaceId: 'ws_other' }, {}), []);
  assert.deepEqual(settledWages({ ...t.ctx, workspaceId: 'ws_other' }, { employeeId: t.P, runMonth: MONTH }), []);
});

test('live: a run whose only wage a claim took is paid: it is corrected, never taken back', (t) => {
  const w = runBook(t, { live: true });
  const p = w.hire({ amountMinor: 5000 });
  const q = w.hire();
  w.setting('payroll.negative_net', 'carry_forward');
  w.setting('payroll.claim_offset', 'by_run');
  w.payOut('2026-05', [{ employeeId: p.id, netMinor: -8000 }, { employeeId: q.id, netMinor: 600000 }], '2026-05-26');
  const { runId } = w.release('2026-06', { leaveOut: [q.id] });
  assert.equal(w.read('list_payroll_runs', { month: '2026-06' }).runs[0].state, 'released');
  w.payOut('2026-06', [{ employeeId: p.id, netMinor: 5000 }, { employeeId: q.id, netMinor: 600000 }], '2026-06-25');
  assert.equal(w.read('list_payroll_runs', { month: '2026-06' }).runs[0].state, 'paid');
  assert.equal(w.refusal('payroll_run_create', { month: '2026-06', reopenRunId: runId, reason: 'x' }).error, 'run_already_paid');
});
