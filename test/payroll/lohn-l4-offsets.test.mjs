// Lohn slice L4 (US-Q02.12 to US-Q02.15, D282 point 10): what a net-pay run takes from a net and adds to it.
//   - payroll.offset_cap: the Existenzminimum limits advances and claims together (OR 323b Abs. 2)
//   - payroll.claim_offset: a run deducts open claims, and only then
//   - payroll.claim_overpaid: a run pays back what a claim owes, never a write-off
//   - a garnishment of everything above a floor, with a last day; the limit on advances; the order of the steps
// Every default is today's behaviour. SYNTHETIC BY CONSTRUCTION.

import test from 'node:test';
import assert from 'node:assert/strict';

import { deductionOrder } from '../../dist/core/payroll/deductionOrder.js';
import { payrollNetPay, payrollPayoutProfileSet, payrollPayoutProfileGet, listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { SETTINGS, settingDef } from '../../dist/core/settings/registry.js';
import { xmlOf, IBAN_AMT, IBAN_A2 } from './payout-support.mjs';
import {
  book27, at, set, pay, bal, balances, settle, claimOf, claimRows, assert1140, must, IBAN_A, IBAN_B,
  profileP, advance, carry, paidIn, stornoOn, verb, figures, wageJournal,
} from './lohn-l4-support.mjs';

const P_ONLY = (t, netMinor, extra = {}) => [{ employeeId: t.P, netMinor, ...extra }];
const codes = (r) => (r.warnings ?? []).map((w) => w.code);
const preview = (t, runMonth, lines, extra = {}) =>
  must(payrollNetPay(t.ctx, { runMonth, bankAccountId: t.bankAccountId, lines, idempotencyKey: 'pv', ...extra }), 'preview');
const moves = (t) => t.store.db.prepare('SELECT * FROM payroll_net_claim_moves WHERE workspace_id = ? ORDER BY created_at, id').all(t.workspaceId);
const sumOf = (xml) => Math.round(Number(/<CtrlSum>([\d.]+)<\/CtrlSum>/.exec(xml)[1]) * 100);

test('L4: the five keys default to today, each a person\'s to change', () => {
  const expected = {
    'payroll.offset_cap': 'none', 'payroll.claim_offset': 'none', 'payroll.claim_overpaid': 'hold', 'payroll.claim_set_off': 'off', 'payroll.advance_limit_pct': 0,
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(settingDef(key)?.default, value, key);
    assert.equal(settingDef(key)?.humanOnly, true, key);
  }
  assert.equal(SETTINGS.filter((d) => d.key in expected).length, 5);
});

// --- US-Q02.13: the cap (r3 R3) -----------------------------------------------------------------------------------------

test('US-Q02.13 r3 R3: an advance of 1000.00 against a net of 4000.00 pays 3000.00 by default, 4000.00 without a figure, 3500.00 with one', () => {
  const run = (prepare) => {
    const t = book27({ advances: true });
    must(advance(t, 100000, '2027-03-10', 'adv'), 'advance');
    prepare(t);
    return { t, r: must(pay(t, '2027-04', P_ONLY(t, 400000), 'apr'), 'April') };
  };
  const today = run(() => {});
  assert.equal(today.r.run.fileTotalMinor, 300000, 'none is the default: up to the whole net');
  assert.equal(bal(today.t, '1140'), 0);
  assert.equal(codes(today.r).includes('offset_basis_missing'), false);

  const missing = run((t) => set(t, 'payroll.offset_cap', 'existenzminimum'));
  assert.equal(missing.r.run.fileTotalMinor, 400000);
  const w = missing.r.warnings.find((x) => x.code === 'offset_basis_missing');
  assert.deepEqual(w.employees, [{ employeeId: missing.t.P, employeeName: 'Petra Beispiel' }]);
  assert.equal(bal(missing.t, '1140'), 100000, 'the advance stays open');

  const capped = run((t) => {
    set(t, 'payroll.offset_cap', 'existenzminimum');
    profileP(t, { existenzminimumMinor: 350000 }, 'em');
  });
  assert.equal(capped.r.run.fileTotalMinor, 350000);
  assert.equal(capped.r.run.totalOffsetMinor, 50000);
  assert.equal(bal(capped.t, '1140'), 50000);
  assert1140(capped.t, 'capped');
});

test('US-Q02.13: net 4100.00, Existenzminimum 3900.00, a claim of 400.00: 200.00 now, the rest next month; none deducts nothing', () => {
  const t = book27();
  const { claim } = carry(t, '2027-03', -40000, 'mar');
  const before = must(pay(t, '2027-04', P_ONLY(t, 410000), 'apr-none'), 'April, claim_offset none');
  assert.equal(before.run.fileTotalMinor, 410000, 'no run deducts a claim by default');
  assert.equal('claimOffsets' in before.run, false);
  set(t, 'payroll.claim_offset', 'by_run');
  set(t, 'payroll.offset_cap', 'existenzminimum');
  profileP(t, { existenzminimumMinor: 390000 }, 'em');
  const may = must(pay(t, '2027-05', P_ONLY(t, 410000), 'may'), 'May');
  assert.equal(may.run.fileTotalMinor, 390000);
  assert.deepEqual(may.run.claimOffsets, [{ employeeId: t.P, claimId: claim.claimId, claimMonth: '2027-03', amountMinor: 20000 }]);
  assert.equal(sumOf(xmlOf(may)), 390000);
  assert.deepEqual(figures(t, claim.claimId), [0, 20000]);
  assert.equal('info' in may, false, 'no offset_uncapped while the cap holds');
  assert.ok(codes(may).includes('claim_offset_on_handoff'), 'the payroll program may have deducted it too');
  assert1140(t, 'May');
  const m = moves(t).at(-1);
  assert.deepEqual([m.kind, m.amount_minor, m.entry_id, m.run_id, m.reason], ['offset_by_run', 20000, may.entryId, may.runId, null]);
  // The run taken back takes its deduction back with it.
  stornoOn(t, may.entryId, '2027-06-01', 'may-rev');
  assert.deepEqual(figures(t, claim.claimId), [0, 40000]);
  assert1140(t, 'May reversed');
});

test('US-Q02.13: the cap covers advances and claims together, advances first, then claims oldest first', () => {
  const t = book27({ advances: true });
  set(t, 'payroll.claim_offset', 'by_run');
  const a = carry(t, '2027-02', -10000, 'feb').claim;
  const b = carry(t, '2027-03', -10000, 'mar').claim;
  must(advance(t, 5000, '2027-03-28', 'adv'), 'advance');
  profileP(t, { existenzminimumMinor: 300000 }, 'em');
  set(t, 'payroll.offset_cap', 'existenzminimum');
  const r = must(pay(t, '2027-04', P_ONLY(t, 318000), 'apr'), 'April');
  assert.deepEqual([r.run.totalOffsetMinor, r.run.fileTotalMinor], [18000, 300000]);
  assert.deepEqual(r.run.claimOffsets.map((c) => [c.claimId, c.amountMinor]), [[a.claimId, 10000], [b.claimId, 3000]]);
  assert.equal(r.warnings.find((w) => w.code === 'advance_double_dock_risk').totalOffsetMinor, 5000, 'the advance warning names the advances only');
  assert1140(t, 'together');
  assert.equal(must(payrollNetPay(t.ctx, { runMonth: '2027-05', bankAccountId: t.bankAccountId, lines: P_ONLY(t, 299999), idempotencyKey: 'below' }), 'below').preview.totalOffsetMinor, 0, 'a net below the Existenzminimum loses nothing');
});

test('US-Q02.13: uncapped, a claim deduction says what OR 323b allows; the default never does', () => {
  const t = book27();
  carry(t, '2027-03', -8000, 'mar');
  assert.equal('info' in preview(t, '2027-04', P_ONLY(t, 300000)), false);
  set(t, 'payroll.claim_offset', 'by_run');
  const p = preview(t, '2027-04', P_ONLY(t, 300000));
  assert.equal(p.info[0].code, 'offset_uncapped');
  assert.match(p.info[0].reason, /OR 323b Abs\. 2/);
  assert.equal(p.preview.fileTotalMinor, 292000);
});

test('US-Q02.13 r3 R4: a claim settled by paid_in or provider_carried is not deducted again', () => {
  const t = book27();
  set(t, 'payroll.claim_offset', 'by_run');
  const a = carry(t, '2027-03', -8000, 'mar').claim;
  paidIn(t, a.claimId, 8000, '2027-04-10', 'pi');
  assert.equal(preview(t, '2027-05', P_ONLY(t, 300000)).preview.fileTotalMinor, 300000);
  const b = carry(t, '2027-04', -8000, 'apr').claim;
  const wj = wageJournal(t, { date: '2027-05-31', grossMinor: 300000, credit1140: 8000, key: 'wj' });
  must(settle(t, { claimId: b.claimId, kind: 'provider_carried', amountMinor: 8000, wageJournalPostId: wj.wageJournalPostId, journalLineId: wj.lineId, payerConfirmed: true, reason: 'Lohnprogramm', idempotencyKey: 'pc' }), 'provider_carried');
  assert.equal(preview(t, '2027-05', P_ONLY(t, 300000)).preview.fileTotalMinor, 300000);
});

test('US-Q02.13 R-L69: a person lifts the cap for one person\'s claims with a reason, never for an advance; an agent never does', () => {
  const t = book27({ advances: true });
  set(t, 'payroll.claim_offset', 'by_run');
  const c = carry(t, '2027-03', -40000, 'mar').claim;
  must(advance(t, 10000, '2027-04-01', 'adv'), 'advance');
  set(t, 'payroll.offset_cap', 'existenzminimum');
  profileP(t, { existenzminimumMinor: 300000 }, 'em');
  assert.equal(preview(t, '2027-04', P_ONLY(t, 300000)).preview.totalOffsetMinor, 0);
  assert.equal(pay(t, '2027-04', P_ONLY(t, 300000, { offsetUnlimitedReason: '  ' }), 'empty').error, 'invalid_input');
  const r = must(pay(t, '2027-04', P_ONLY(t, 300000, { offsetUnlimitedReason: 'Schaden absichtlich' }), 'apr'), 'April');
  assert.equal(r.run.totalOffsetMinor, 40000, 'the claim in full, the advance not at all');
  assert.equal(r.run.fileTotalMinor, 260000);
  const m = moves(t).at(-1);
  assert.deepEqual([m.claim_id, m.reason], [c.claimId, 'Schaden absichtlich']);
  assert.equal(t.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payroll_offset_unlimited'").get(t.workspaceId).n, 1);
  assert.equal(t.store.db.prepare('SELECT description FROM journal_entry WHERE id = ?').get(r.entryId).description.includes('Schaden'), false, 'the reason stays off the entry');
});

test('US-Q02.13, .15: an agent\'s reason is refused before a Vorschlag is drafted, so no approval turns it into the person\'s', async () => {
  const { handleRest } = await import('../../dist/api/rest.js');
  const t = book27({ advances: true });
  const deps = { store: t.store, clock: t.ctx.clock, ids: t.ctx.ids, actor: 'agent' };
  const cards = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action WHERE workspace_id = ?').get(t.workspaceId).n;
  const call = (name, input) => handleRest(name, { workspaceId: t.workspaceId, confirm: true, ...input }, deps).body;
  const run = call('payroll_net_pay', { runMonth: '2027-04', bankAccountId: t.bankAccountId, lines: P_ONLY(t, 300000, { offsetUnlimitedReason: 'x' }), idempotencyKey: 'a1' });
  const adv = call('payroll_advance_post', { employeeId: t.P, amountMinor: 100, date: '2027-04-01', bankAccountId: t.bankAccountId, limitOverrideReason: 'x', idempotencyKey: 'a2' });
  assert.deepEqual([run.error, adv.error], ['person_only', 'person_only'], JSON.stringify([run, adv]));
  assert.equal(cards(), 0);
});

// --- US-Q02.13: owed back with the next run (r6 M4, r7 M1) ------------------------------------------------------------------

test('US-Q02.13: pay_with_next_run never adds a write-off (sequence 1): 3000.00, claim_writeoff_excess in the preview', () => {
  const t = book27();
  const { run, claim } = carry(t, '2027-03', -8000, 'n1');
  must(settle(t, { claimId: claim.claimId, kind: 'written_off', amountMinor: 8000, reason: 'Austritt', date: '2027-07-15', idempotencyKey: 'w' }), 'W');
  stornoOn(t, run.entryId, '2027-07-20', 'n1-rev');
  must(pay(t, '2027-03', [{ employeeId: t.Q, netMinor: 500000 }], 'n2'), 'N2');
  assert.equal('warnings' in preview(t, '2027-10', P_ONLY(t, 300000)), false, 'under hold the run says nothing');
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  assert.ok(codes(preview(t, '2027-10', P_ONLY(t, 300000))).includes('claim_writeoff_excess'));
  const oct = must(pay(t, '2027-10', P_ONLY(t, 300000), 'oct'), 'October');
  assert.equal(oct.run.fileTotalMinor, 300000);
  assert.equal('refunds' in oct.run, false);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [-8000, 8000]);
});

test('US-Q02.13: pay_with_next_run adds the owed 50.00, never 80.00 (sequence 2), books 1140 and records refunded; hold adds nothing', () => {
  const t = book27();
  const { run, claim } = carry(t, '2027-03', -8000, 'n1');
  paidIn(t, claim.claimId, 5000, '2027-04-10', 'pi');
  must(settle(t, { claimId: claim.claimId, kind: 'written_off', amountMinor: 3000, reason: 'Rest', date: '2027-07-15', idempotencyKey: 'w' }), 'W');
  stornoOn(t, run.entryId, '2027-07-20', 'n1-rev');
  assert.equal(preview(t, '2027-10', P_ONLY(t, 300000)).preview.fileTotalMinor, 300000, 'hold');
  set(t, 'payroll.claim_overpaid', 'pay_with_next_run');
  // A second account and a garnishment take from the wage only, never from the amount owed back.
  profileP(t, { splitIban: IBAN_A2, splitShareBp: 5000, garnishment: { payeeName: 'Betreibungsamt Musterwil', iban: IBAN_AMT, floorMinor: 280000 } }, 'split');
  const rows = claimRows(t);
  const oct = must(pay(t, '2027-10', P_ONLY(t, 300000), 'oct'), 'October');
  assert.deepEqual(oct.run.refunds, [{ employeeId: t.P, claimId: claim.claimId, claimMonth: '2027-03', amountMinor: 5000, text: 'Guthaben aus Lohnforderung' }]);
  assert.deepEqual([oct.run.totalRefundMinor, oct.run.fileTotalMinor, sumOf(xmlOf(oct))], [5000, 305000, 305000]);
  const amounts = Object.fromEntries(oct.run.transfers.map((x) => [x.creditorIban, x.amountMinor]));
  assert.deepEqual([amounts[IBAN_AMT], amounts[IBAN_A2], amounts[IBAN_A]], [20000, 140000, 145000]);
  assert.equal(t.store.db.prepare('SELECT total_refund_minor AS n FROM payroll_net_pay_runs WHERE id = ?').get(oct.runId).n, 5000);
  const m = moves(t).at(-1);
  assert.deepEqual([m.kind, m.amount_minor, m.entry_id, m.run_id], ['refunded', 5000, oct.entryId, oct.runId]);
  assert.deepEqual(figures(t, claim.claimId), [0, 0]);
  assert.deepEqual([balances(t).a1140, balances(t).a5800], [-3000, 3000]);
  assert1140(t, 'refunded');
  // Idempotent on rows, and the next run pays nothing a second time.
  assert.deepEqual(must(pay(t, '2027-10', P_ONLY(t, 300000), 'oct'), 'again').runId, oct.runId);
  const after = claimRows(t);
  assert.deepEqual([after.moves - rows.moves, after.runs - rows.runs, after.entries - rows.entries], [1, 1, 1]);
  assert.equal('refunds' in preview(t, '2027-11', P_ONLY(t, 300000)).preview, false);
  const listed = must(listPayrollNetPayRuns(t.ctx, { runMonth: '2027-10' }), 'list').runs[0];
  assert.equal(listed.totalRefundMinor, 5000);
  stornoOn(t, oct.entryId, '2027-11-02', 'oct-rev');
  assert.deepEqual(figures(t, claim.claimId), [5000, 0], 'the reversed run owes it again');
  assert1140(t, 'October reversed');
});

test('US-Q02.13: what is open is read again inside the write: a settlement between plan and write aborts the run, nothing written', () => {
  const t = book27();
  set(t, 'payroll.claim_offset', 'by_run');
  const { claim } = carry(t, '2027-03', -8000, 'mar');
  const rows = claimRows(t);
  // A second process settles the claim after this run was planned: the first write of the run is where it lands.
  const real = t.ctx.store.rememberIdempotent.bind(t.ctx.store);
  let raced = false;
  t.ctx.store.rememberIdempotent = (ws, key, name, fn) =>
    real(ws, key, name, () => {
      if (!raced && String(name).startsWith('payroll_net_pay')) {
        raced = true;
        t.store.db.prepare("INSERT INTO payroll_net_claim_moves (id, workspace_id, claim_id, kind, amount_minor, entry_id, actor, created_at) SELECT 'raced', ?, ?, 'paid_in', 8000, id, 'user_1', '2027-04-01' FROM journal_entry WHERE workspace_id = ? LIMIT 1").run(t.workspaceId, claim.claimId, t.workspaceId);
      }
      return fn();
    });
  const r = pay(t, '2027-04', P_ONLY(t, 300000), 'apr');
  t.ctx.store.rememberIdempotent = real;
  assert.equal(raced, true);
  assert.deepEqual([r.error, r.retryable], ['offset_changed', true]);
  assert.deepEqual(claimRows(t), rows, 'the whole write rolled back');
});

test('US-Q02.13: a run without a claim or refund carries none of the new fields, and stores a refund of 0', () => {
  const t = book27();
  const r = must(pay(t, '2027-04', [...P_ONLY(t, 300000), { employeeId: t.Q, netMinor: 100 }], 'apr'), 'April');
  const text = JSON.stringify([r, preview(t, '2027-05', P_ONLY(t, 300000)), must(listPayrollNetPayRuns(t.ctx, {}), 'list'), must(payrollPayoutProfileGet(t.ctx, { employeeId: t.P }), 'get')]);
  for (const field of ['claimOffset', 'refund', 'Refund', 'steps', 'info', 'existenzminimum', 'floorMinor', 'until', 'limit']) assert.equal(text.includes(`"${field}`), false, field);
  assert.equal(t.store.db.prepare('SELECT total_refund_minor AS n FROM payroll_net_pay_runs WHERE id = ?').get(r.runId).n, 0);
});

test('US-Q02.13: a prepared run releases what was prepared; a claim settled meanwhile is release_plan_changed', () => {
  const t = book27();
  set(t, 'payroll.claim_offset', 'by_run');
  const { claim } = carry(t, '2027-03', -8000, 'mar');
  set(t, 'payroll.run_release_by_other', 'on');
  const prepared = must(pay(t, '2027-04', P_ONLY(t, 300000), 'apr'), 'prepared');
  assert.equal(moves(t).length, 0, 'preparing writes no deduction');
  const other = { ...t, ctx: { ...t.ctx, actor: 'user_2' } };
  paidIn(t, claim.claimId, 3000, '2027-04-10', 'pi');
  const release = { runMonth: '2027-04', bankAccountId: t.bankAccountId, releaseRequestId: prepared.releaseRequestId, confirm: true };
  assert.equal(payrollNetPay(other.ctx, { ...release, idempotencyKey: 'rel' }).error, 'release_plan_changed');
});

test('US-Q02.13: every read of claims is this workspace\'s alone', async () => {
  const { secondWorkspace } = await import('./support.mjs');
  const t = book27();
  const { claim } = carry(t, '2027-03', -8000, 'mar');
  const foreign = secondWorkspace(t);
  const { claimState, claimsOfPerson, claimEvents, linesOf, movesOf } = await import('../../dist/core/payroll/claimState.js');
  assert.equal(claimsOfPerson(foreign.ctx ?? foreign, t.P).length, 0);
  assert.equal(claimEvents(foreign.ctx ?? foreign, claim.claimId).length, 0);
  assert.equal(claimState(foreign.ctx ?? foreign, claim.claimId).openMinor, 0);
  paidIn(t, claim.claimId, 1000, '2027-04-10', 'pi');
  assert.deepEqual([linesOf(foreign.ctx ?? foreign, claim.claimId).length, movesOf(foreign.ctx ?? foreign, claim.claimId).length], [0, 0]);
  assert.equal(claimState(t.ctx, claim.claimId).openMinor, 7000);
});

// --- US-Q02.12: the order -----------------------------------------------------------------------------------------------------

test('US-Q02.12: one fixed order whatever order the steps come in, unused steps hidden, the remainder running', () => {
  const taken = [
    { step: 'split', amountMinor: 100 }, { step: 'garnishment', amountMinor: 50 }, { step: 'social', amountMinor: 30 },
    { step: 'offset', amountMinor: 20 }, { step: 'qst', amountMinor: 10 }, { step: 'advance', amountMinor: 40 },
  ];
  const expected = [
    ['social', 30, 970], ['qst', 10, 960], ['net', 960, 960], ['advance', 40, 920], ['offset', 20, 900], ['garnishment', 50, 850], ['split', 100, 750],
  ];
  const shape = (rows) => rows.map((r) => [r.step, r.amountMinor, r.remainderMinor]);
  assert.deepEqual(shape(deductionOrder(1000, taken)), expected);
  assert.deepEqual(shape(deductionOrder(1000, [...taken].reverse())), expected);
  assert.deepEqual(shape(deductionOrder(1000, [taken[3], taken[0], taken[5], taken[2], taken[4], taken[1]])), expected);
  assert.deepEqual(shape(deductionOrder(1000, [{ step: 'advance', amountMinor: 0 }])), [['net', 1000, 1000]]);
});

test('US-Q02.12: the preview shows the steps only when asked', () => {
  const t = book27({ advances: true });
  must(advance(t, 5000, '2027-03-10', 'adv'), 'advance');
  profileP(t, { garnishment: { payeeName: 'Betreibungsamt Musterwil', iban: IBAN_AMT, amountMinor: 1000 } }, 'g');
  const p = preview(t, '2027-04', P_ONLY(t, 300000), { showSteps: true });
  assert.deepEqual(p.steps, [{ employeeId: t.P, steps: [
    { step: 'net', amountMinor: 300000, remainderMinor: 300000 },
    { step: 'advance', amountMinor: 5000, remainderMinor: 295000 },
    { step: 'garnishment', amountMinor: 1000, remainderMinor: 294000 },
  ] }]);
  assert.equal('steps' in preview(t, '2027-04', P_ONLY(t, 300000)), false);
});

// --- US-Q02.14: the garnishment floor ---------------------------------------------------------------------------------------

test('US-Q02.14: everything above 3200.00 goes to the office until the end date, below the floor nothing, and it says so', () => {
  const t = book27();
  const office = { payeeName: 'Betreibungsamt Musterwil', iban: IBAN_AMT };
  for (const bad of [{ floorMinor: 320000, amountMinor: 1 }, { floorMinor: 320000, shareBp: 1000 }, {}, { floorMinor: -1 }, { floorMinor: 1, until: '2027-02-30' }]) {
    assert.equal(payrollPayoutProfileSet(t.ctx, { employeeId: t.P, iban: IBAN_A, garnishment: { ...office, ...bad }, idempotencyKey: `bad-${JSON.stringify(bad)}` }).error, 'invalid_input', JSON.stringify(bad));
  }
  profileP(t, { garnishment: { ...office, floorMinor: 320000, until: '2027-06-25' } }, 'floor');
  const to = (p, iban) => p.preview.transfers.filter((x) => x.creditorIban === iban).reduce((n, x) => n + x.amountMinor, 0);
  const april = preview(t, '2027-04', P_ONLY(t, 410000));
  assert.deepEqual([to(april, IBAN_AMT), to(april, IBAN_A)], [90000, 320000]);
  assert.equal(codes(april).includes('garnishment_zero'), false);
  const low = preview(t, '2027-04', P_ONLY(t, 320000));
  assert.deepEqual([to(low, IBAN_AMT), to(low, IBAN_A)], [0, 320000]);
  assert.deepEqual(low.warnings.find((w) => w.code === 'garnishment_zero').employees, [{ employeeId: t.P, employeeName: 'Petra Beispiel', reason: 'below_floor' }]);
  // The pay day decides, and the last day still counts.
  const last = preview(t, '2027-06', P_ONLY(t, 410000), { executionDate: '2027-06-25', overrideReason: 'Test' });
  assert.equal(to(last, IBAN_AMT), 90000);
  const ended = preview(t, '2027-06', P_ONLY(t, 410000), { executionDate: '2027-06-28', overrideReason: 'Test' });
  assert.deepEqual([to(ended, IBAN_AMT), to(ended, IBAN_A)], [0, 410000]);
  assert.equal(ended.warnings.find((w) => w.code === 'garnishment_zero').employees[0].reason, 'ended');
});

test('US-Q02.14 R-L71: a version that leaves the Existenzminimum or the end date out keeps them; null ends them', () => {
  const t = book27();
  const g = { payeeName: 'Betreibungsamt Musterwil', iban: IBAN_AMT, floorMinor: 320000 };
  const read = () => {
    const p = must(payrollPayoutProfileGet(t.ctx, { employeeId: t.P }), 'get').profile;
    return [p.existenzminimumMinor, p.garnishment?.until];
  };
  profileP(t, { existenzminimumMinor: 350000, garnishment: { ...g, until: '2027-06-25' } }, '1');
  assert.deepEqual(read(), [350000, '2027-06-25']);
  profileP(t, { garnishment: { ...g, floorMinor: 330000 } }, '2');
  assert.deepEqual(read(), [350000, '2027-06-25'], 'kept');
  profileP(t, { garnishment: { ...g, iban: IBAN_B } }, '3');
  assert.deepEqual(read(), [350000, undefined], 'another payee is another order');
  profileP(t, { existenzminimumMinor: null, garnishment: { ...g, until: null } }, '4');
  assert.deepEqual(read(), [undefined, undefined]);
  assert.equal(payrollPayoutProfileSet(t.ctx, { employeeId: t.P, iban: IBAN_A, existenzminimumMinor: 0, idempotencyKey: 'zero' }).error, 'invalid_input');
});

// --- US-Q02.15: the limit on advances ------------------------------------------------------------------------------------------

test('US-Q02.15 R-L72: 50 percent of the last net, open advances counted; a person overrides with a reason', () => {
  const t = book27({ advances: true });
  must(advance(t, 999900, '2027-01-05', 'no-limit'), 'no limit by default');
  const s = book27({ advances: true });
  set(s, 'payroll.advance_limit_pct', 50);
  const first = advance(s, 100, '2027-03-05', 'no-basis');
  assert.deepEqual([first.error, first.limitMinor, first.basis], ['advance_over_limit', 0, null]);
  const mar = must(pay(s, '2027-03', P_ONLY(s, 400000), 'mar'), 'March');
  must(advance(s, 150000, '2027-04-05', 'a1'), 'within');
  const over = advance(s, 50001, '2027-04-06', 'a2');
  assert.deepEqual([over.error, over.limitMinor, over.openMinor, over.basis], ['advance_over_limit', 200000, 150000, { runMonth: '2027-03', netMinor: 400000 }]);
  must(advance(s, 50000, '2027-04-06', 'a3'), 'exactly the limit');
  const by = must(advance(s, 100, '2027-04-07', 'a4', { limitOverrideReason: 'Notlage, Zahnarzt' }), 'override');
  assert.equal(s.store.db.prepare('SELECT limit_override_reason AS r FROM payroll_advances WHERE id = ?').get(by.advanceId).r, 'Notlage, Zahnarzt');
  assert.equal(s.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payroll_advance_limit_override'").get(s.workspaceId).n, 1);
  assert.equal(must(listPayrollNetPayRuns(s.ctx, {}), 'list').advances.filter((a) => a.limitOverrideReason === 'Notlage, Zahnarzt').length, 1);
  stornoOn(s, mar.entryId, '2027-04-08', 'mar-rev');
  assert.equal(advance(s, 100, '2027-04-09', 'a5').basis, null, 'a reversed run is no basis');
});

test('L4: the verbs answer the same over their registry entry (MCP and REST share it)', () => {
  const t = book27();
  const r = must(verb(t, 'payroll_payout_profile_set', { employeeId: t.P, iban: IBAN_A, existenzminimumMinor: 350000, idempotencyKey: 'v1' }), 'profile over the door');
  assert.ok(r);
  assert.equal(must(verb(t, 'payroll_payout_profile_get', { employeeId: t.P }), 'get').profile.existenzminimumMinor, 350000);
  must(verb(t, 'payroll_payout_profile_set', { employeeId: t.P, iban: IBAN_A, existenzminimumMinor: null, idempotencyKey: 'v2' }), 'null over the door');
  assert.equal('existenzminimumMinor' in must(verb(t, 'payroll_payout_profile_get', { employeeId: t.P }), 'get').profile, false);
  assert.ok(at(t, '2027-01-01'));
});
