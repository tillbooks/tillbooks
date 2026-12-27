// @ts-nocheck
// Lohn L6, US-Q04.51: the contributions to the pension fund (BVG) through the REST door. The expected francs are worked out
// here by hand: from what each test lets the fund notify, or from the limits of 2027 (threshold 23'040, coordination
// deduction 26'880, upper limit 92'160, smallest insured wage 3'840 a year), never by the code under test.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, fund, plan and rate is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { runBook } from './lohn-l4-run-support.mjs';
import { daysThatCount } from '../../dist/core/payroll/inhouse/pensionFacts.js';
import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';

/** 37 in 2027: the age credit of the law is 10 %. */
const ADULT = '1990-04-11';

const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', ...opts });
  const contract = (rates, more = {}) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind: 'bvg', name: 'Kasse Muster', validFrom: '2027-01-01', ...more });
    if (rates !== undefined) w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates });
    return contractId;
  };
  const plan = (employeeId, contractId, more = {}) => w.pay({ employeeId, kind: 'bvg_plan', plan: 'K1', contractId, validFrom: '2027-01-01', ...more });
  const month = (m, more = {}) => {
    const draftId = w.draft(m);
    return { draftId, ...w.calculate(draftId, more) };
  };
  /** The person's lines to pension funds: [plan and part, side, month it is for or '', amount]. */
  const bvg = (answer, id, contractId) => answer.lines
    .filter((l) => l.employeeId === id && ['deduction', 'employer'].includes(l.origin) && l.code.startsWith(`bvg:${contractId ?? ''}`))
    .map((l) => [l.code.split(':').slice(2).join(':'), l.origin, (l.from ?? '').slice(0, 7), l.amountMinor]);
  /** What the person pays, by the month it is for. */
  const own = (answer, id) => Object.fromEntries(bvg(answer, id).filter(([, side]) => side === 'deduction').map(([, , m, n]) => [m, n]));
  const flag = (answer, code, id) => answer.flags.find((f) => f.code === code && (id === undefined || f.employeeId === id));
  const person = (amountMinor = 600000, more = {}) => w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT, ...more }).id;
  /** The commission (2200) counts for one fund alone. */
  const wagetypeFor = (contractId) => w.call('payroll_wagetype_set', { number: '2200', bvg: [contractId], reason: 'Nur eine Kasse' });
  const pays = (m, id) => w.payOut(m, [{ employeeId: id, netMinor: 100000 }], '2027-12-20');
  return { ...w, pays, wagetypeFor, contract, plan, month, bvg, own, flag, person };
};
const both = (minor) => ({ employeeYearMinor: minor, employerYearMinor: minor });
/** Saving 5 % each side, risk 1 % for the person and 1.5 % for the company. */
const RATES = [{ part: 'saving', employeePct: '5', employerPct: '5' }, { part: 'risk', employeePct: '1', employerPct: '1.5' }];

test('the fund notified contributions of a year: a twelfth a month, also in a month without a full wage', (t) => {
  const w = book(t);
  const c = w.contract();
  const p = w.person();
  w.plan(p, c, { employeeYearMinor: 120000, employerYearMinor: 180000 });
  assert.deepEqual(w.bvg(w.month('2027-01'), p), [['K1:fund', 'deduction', '', -10000], ['K1:fund', 'employer', '', 15000]]);
});

test('Swissdec 6.0.1 §8.6.6.4: a new notice from its day, a correction backwards and a late one settle in the next run', (t) => {
  const w = book(t, { live: true });
  const c = w.contract();
  const [q, r, s] = [w.person(), w.person(), w.person()];
  w.plan(q, c, both(180000));
  const first = w.plan(r, c, both(180000));
  w.plan(s, c, both(120000));
  const jan = w.release('2027-01');
  assert.deepEqual([w.own(w.read('payroll_run_get', { draftId: jan.draftId }), q)], [{ '': -15000 }]);
  // 150.00 taken, 100.00 right: 100.00 less 50.00 of January.
  w.plan(r, c, { ...both(120000), replaces: first.personPayId ?? first.id, reason: 'Meldung der Kasse' });
  const feb = w.release('2027-02');
  const at = (run, id) => w.own(w.read('payroll_run_get', { draftId: run.draftId }), id);
  assert.deepEqual(at(feb, r), { '': -10000, '2027-01': 5000 });
  assert.deepEqual(at(feb, q), { '': -15000 });
  // From March 2'400.00 a year, told only for April: 200.00 and the missing 100.00 of March.
  w.release('2027-03');
  w.plan(s, c, { ...both(240000), validFrom: '2027-03-01', reason: 'Meldung der Kasse' });
  assert.deepEqual(at(w.release('2027-04'), s), { '': -20000, '2027-03': -10000 });
  assert.deepEqual(at(w.release('2027-05'), s), { '': -20000 });
});

test('BVG Art. 8: TILL works out the insured wage where the fund notified none, and says so', (t) => {
  const w = book(t);
  const c = w.contract(RATES);
  const [mid, high, low, under] = [w.person(600000), w.person(1000000), w.person(200000), w.person(192000)];
  for (const p of [mid, high, low, under]) w.plan(p, c);
  const jan = w.month('2027-01');
  // 72'000 - 26'880 = 45'120: 5 % = 2'256 a year = 188.00; 1 % = 451.20 = 37.60; 1.5 % = 676.80 = 56.40.
  assert.deepEqual(w.bvg(jan, mid).sort(), [[':risk', 'deduction', '', -3760], [':risk', 'employer', '', 5640], [':saving', 'deduction', '', -18800], [':saving', 'employer', '', 18800]]);
  assert.deepEqual([w.flag(jan, 'bvg_wage_calculated', mid)].map((f) => [f.annualMinor, f.insuredMinor, f.blocksRelease ?? false]), [[7200000, 4512000, false]]);
  // 120'000: cut at 92'160, so 65'280. 24'000 is above the threshold but below the deduction: 3'840. 23'040 is not above it.
  assert.deepEqual([high, low].map((p) => w.flag(jan, 'bvg_wage_calculated', p).insuredMinor), [6528000, 384000]);
  assert.deepEqual([w.bvg(jan, under), w.flag(jan, 'bvg_below_threshold', under).annualMinor], [[], 2304000]);
  assert.equal(jan.flags.some((f) => f.code === 'deductions_incomplete' && f.kinds.includes('bvg')), false);
});

test('the deduction goes by the contract: fixed, by the level of employment, or none', (t) => {
  const insured = (basis) => {
    const w = book(t);
    const c = w.contract([...RATES, ...(basis === undefined ? [] : [{ part: 'coordination', basis }])]);
    const p = w.person(250000);
    w.plan(p, c, basis === 'pro_rata' ? { pct: '50' } : {});
    return w.flag(w.month('2027-01'), 'bvg_wage_calculated', p).insuredMinor;
  };
  // 30'000 a year at 50 %: 30'000 - 26'880 = 3'120, at least 3'840; 30'000 - 13'440 = 16'560; 30'000.
  assert.deepEqual([undefined, 'fixed', 'pro_rata', 'none'].map(insured), [384000, 384000, 1656000, 3000000]);
});

test('the insured wage the fund notified goes before the one of TILL; bands, amounts and plans of a contract', (t) => {
  const w = book(t);
  const c = w.contract([
    { part: 'total', code: 'K1', employeePct: '6', employerPct: '6', ceilingMinor: 6000000 },
    { part: 'total', code: 'K2', employeePct: '8', employerPct: '10', floorMinor: 6000000 },
    { part: 'admin', code: 'K1', employerMinor: 24000 },
  ]);
  const p = w.person(800000);
  w.plan(p, c, { plan: 'K1, K2', insuredYearMinor: 9000000 });
  const jan = w.month('2027-01');
  // 60'000 at 6 % = 3'600 = 300.00; 30'000 at 8 % = 2'400 = 200.00 and at 10 % = 250.00; 240.00 a year = 20.00.
  assert.deepEqual(w.bvg(jan, p).sort(), [['K1:admin', 'employer', '', 2000], ['K1:total', 'deduction', '', -30000], ['K1:total', 'employer', '', 30000], ['K2:total', 'deduction', '', -20000], ['K2:total', 'employer', '', 25000]]);
  assert.equal(w.flag(jan, 'bvg_wage_calculated', p), undefined);
});

test('BVG Art. 7 and 10: risk from 18, saving from 25, both to the month of the reference age', (t) => {
  const w = book(t);
  const c = w.contract(RATES);
  // 17, 18, 24, 25 in 2027 by the year of birth, and a man who is 65 on 10 March 2027.
  const people = ['2010-01-01', '2009-12-31', '2003-01-01', '2002-12-31'].map((birthDate) => w.person(600000, { birthDate }));
  const old = w.person(600000, { birthDate: '1962-03-10', sex: 'm' });
  for (const p of [...people, old]) w.plan(p, c);
  const jan = w.month('2027-01');
  assert.deepEqual(people.map((p) => [...new Set(w.bvg(jan, p).map(([code]) => code))].sort()), [[], [':risk'], [':risk'], [':risk', ':saving']]);
  const parts = (m) => w.bvg(w.month(m), old).filter(([, side, late]) => side === 'deduction' && late === '').length;
  w.month('2027-02');
  assert.deepEqual(['2027-03', '2027-04'].map(parts), [2, 0]);
});

test('an agreed plan after the reference age goes on', (t) => {
  const w = book(t);
  const c = w.contract(RATES);
  const old = w.person(600000, { birthDate: '1961-03-10', sex: 'm' });
  w.plan(old, c, both(60000));
  assert.deepEqual(w.own(w.month('2027-01'), old), { '': -5000 });
});

test('part of a month: the 15th, by days, or the whole month', (t) => {
  const amounts = (choice) => {
    const w = book(t);
    if (choice !== undefined) w.setting('payroll.bvg_part_month', choice);
    const c = w.contract();
    const people = [['2027-04-15'], ['2027-04-16'], ['2027-01-01', '2027-04-14'], ['2027-01-01', '2027-04-30']].map(([startsOn, endsOn]) => w.person(600000, { startsOn, endsOn }));
    for (const p of people) w.plan(p, c, both(120000));
    for (const m of ['2027-01', '2027-02', '2027-03']) w.month(m);
    const april = w.month('2027-04');
    return people.map((p) => w.own(april, p)[''] ?? 0);
  };
  // 100.00 a month; from the 15th 16 days = 53.33, from the 16th 15 = 50.00, to the 14th 14 = 46.67, in steps of 5 Rappen.
  assert.deepEqual([undefined, 'days', 'full_month'].map(amounts), [[-10000, 0, 0, -10000], [-5335, -5000, -4665, -10000], [-10000, -10000, -10000, -10000]]);
});

test('a raise in the year counts from its day, or from next January by choice', (t) => {
  const insured = (choice) => {
    const w = book(t);
    if (choice !== undefined) w.setting('payroll.bvg_wage_change', choice);
    const c = w.contract(RATES);
    const p = w.person(600000);
    w.plan(p, c);
    w.pay({ employeeId: p, kind: 'basis', basis: 'monthly', amountMinor: 700000, validFrom: '2027-02-01' });
    w.month('2027-01');
    return w.flag(w.month('2027-02'), 'bvg_wage_calculated', p).insuredMinor;
  };
  assert.deepEqual([undefined, 'next_january'].map(insured), [5712000, 4512000]);
});

test('BVG Art. 16: the credits of the law where a plan has no rate for saving, only if the company chose so', (t) => {
  const run = (choice) => {
    const w = book(t);
    if (choice) w.setting('payroll.bvg_own_credits', 'on');
    const c = w.contract();
    // 25, 34, 35, 44, 45, 54, 55 and 65 in 2027.
    const people = [2002, 1993, 1992, 1983, 1982, 1973, 1972].map((y) => w.person(600000, { birthDate: `${y}-06-15`, sex: 'f' }));
    for (const p of people) w.plan(p, c, { insuredYearMinor: 2400000 });
    const jan = w.month('2027-01');
    return people.map((p) => (choice ? w.own(jan, p)[''] : w.flag(jan, 'insurer_rates_missing', p)?.blocksRelease));
  };
  // Of 24'000 a year half of 7, 10, 15 and 18 %: 70.00, 100.00, 150.00, 180.00 a month.
  assert.deepEqual(run(true), [-7000, -7000, -10000, -10000, -15000, -15000, -18000]);
  assert.deepEqual(run(false), Array(7).fill(true));
});

test('with the credits of the law a plan with a rate for the risk alone takes both, and a plan the contract does not name stops the run', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_own_credits', 'on');
  const c = w.contract([{ part: 'risk', code: 'K1', employeePct: '1', employerPct: '1' }]);
  const [p, q, young] = [w.person(), w.person(), w.person(600000, { birthDate: '2005-01-01' })];
  for (const [id, code] of [[p, 'K1'], [q, 'K9'], [young, 'K1']]) w.plan(id, c, { plan: code, insuredYearMinor: 2400000 });
  const jan = w.month('2027-01');
  const own = (id) => w.bvg(jan, id).filter(([, side]) => side === 'deduction').map(([part, , , n]) => [part, n]).sort();
  assert.deepEqual([own(p), own(young)], [[['K1:credit', -10000], ['K1:risk', -2000]], [['K1:risk', -2000]]]);
  assert.deepEqual([w.flag(jan, 'insurer_rates_missing', q).rateCode, w.flag(jan, 'insurer_rates_missing', q).blocksRelease], ['K9', true]);
});

test('what is missing stops the run at the person; plan 0 answers it', (t) => {
  const w = book(t);
  const c = w.contract(RATES);
  const [none, hourly, gone] = [w.person(), w.person(3500, { basis: 'hourly' }), w.person()];
  w.plan(gone, c);
  w.plan(gone, c, { plan: '0', validFrom: '2027-02-01' });
  const jan = w.month('2027-01');
  assert.deepEqual([w.flag(jan, 'bvg_plan_missing', none).blocksRelease, w.flag(jan, 'bvg_plan_missing', none).annualMinor, w.flag(jan, 'bvg_plan_check', hourly)], [true, 7200000, undefined]);
  w.plan(hourly, c);
  assert.equal(w.flag(w.calculate(jan.draftId), 'bvg_wage_missing', hourly).blocksRelease, true);
  w.pay({ employeeId: none, kind: 'bvg_plan', plan: '0', validFrom: '2027-01-01' });
  const again = w.calculate(jan.draftId);
  assert.deepEqual([w.flag(again, 'bvg_plan_missing', none), w.bvg(again, none)], [undefined, []]);
  // «0» at the fund ends that fund and does not say «not insured».
  const feb = w.month('2027-02');
  assert.deepEqual([w.bvg(feb, gone), w.flag(feb, 'bvg_plan_missing', gone).blocksRelease], [[], true]);
});

test('a book without a pension contract says so once, where somebody earns more than the threshold', (t) => {
  const w = book(t);
  w.person(100000);
  const missing = (answer) => answer.flags.filter((f) => f.code === 'insurer_missing' && f.kind === 'bvg').length;
  const jan = w.month('2027-01');
  assert.equal(missing(jan), 0);
  w.person();
  w.person();
  assert.equal(missing(w.calculate(jan.draftId)), 1);
});

test('two funds at a time both count, after a question; the sums of a fund follow BVG Art. 66', (t) => {
  const w = book(t);
  const [base, extra] = [w.contract(), w.contract(undefined, { name: 'Kader Muster' })];
  const p = w.person();
  const q = w.person();
  w.plan(p, base, { employeeYearMinor: 480000, employerYearMinor: 360000 });
  const second = w.plan(p, extra, { employeeYearMinor: 60000, employerYearMinor: 60000 });
  assert.deepEqual(second.warnings.map((x) => x.code), ['bvg_second_contract']);
  w.pay({ employeeId: q, kind: 'bvg_plan', plan: '0', validFrom: '2027-01-01' });
  const jan = w.month('2027-01');
  assert.deepEqual([w.bvg(jan, p, base).length, w.bvg(jan, p, extra).length], [2, 2]);
  const parity = (answer) => answer.flags.filter((f) => f.code === 'bvg_parity_warning').map((f) => [f.contractId, f.employeesMinor, f.employerMinor]);
  assert.deepEqual(parity(jan), [[base, 40000, 30000]]);
  // Somebody else for whom the company pays more evens out the sum of the fund.
  w.plan(q, base, { employeeYearMinor: 120000, employerYearMinor: 240000 });
  assert.deepEqual(parity(w.calculate(jan.draftId)), []);
});

test('a contribution below the credits of the law is named', (t) => {
  const w = book(t);
  const c = w.contract();
  const [p, q] = [w.person(), w.person()];
  // 72'000: coordinated 45'120, 10 % = 4'512.00 a year.
  w.plan(p, c, { employeeYearMinor: 225600, employerYearMinor: 225599 });
  w.plan(q, c, { employeeYearMinor: 225600, employerYearMinor: 225600 });
  const jan = w.month('2027-01');
  assert.deepEqual([w.flag(jan, 'bvg_below_minimum', p).minimumMinor, w.flag(jan, 'bvg_below_minimum', q)], [451200, undefined]);
});

test('the doors: two sides, no amounts with plan 0, only a pension line knows a basis', (t) => {
  const w = book(t);
  const c = w.contract();
  const p = w.person();
  const no = (more) => { const e = w.refusal('payroll_person_pay_set', { employeeId: p, kind: 'bvg_plan', plan: 'K1', contractId: c, validFrom: '2027-01-01', ...more }); return [e.error, e.field]; };
  assert.deepEqual(no({ employeeYearMinor: 100 }), ['invalid_input', 'employerYearMinor']);
  assert.deepEqual(no({ employerYearMinor: 100 }), ['invalid_input', 'employeeYearMinor']);
  assert.deepEqual(no({ insuredYearMinor: -1 }), ['invalid_amount', 'insuredYearMinor']);
  assert.deepEqual(no({ plan: '0', ...both(100) }), ['invalid_input', 'plan']);
  const rates = (contractId, line) => w.refusal('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates: [line] }).error;
  assert.deepEqual([rates(c, { part: 'coordination', basis: 'half' }), rates(c, { part: 'coordination', basis: 'none', employeePct: '1' }), rates(c, { part: 'saving', employeePct: '1', basis: 'none' })], ['invalid_input', 'invalid_input', 'invalid_input']);
});

test('US-Q04.52: a buy-in leaves with the net wage of its month, once, and goes back in a correction', (t) => {
  const w = book(t, { live: true });
  const c = w.contract();
  const p = w.person();
  w.pay({ employeeId: w.person(), kind: 'bvg_plan', plan: '0', validFrom: '2027-01-01' });
  w.plan(p, c, both(120000));
  const buyIn = (answer) => w.bvg(answer, p).length + answer.lines.filter((l) => l.code?.startsWith('bvg_buyin:')).length;
  const net = (answer) => answer.lines.filter((l) => l.employeeId === p && l.origin !== 'employer').reduce((n, l) => n + l.amountMinor, 0);
  const bought = { buyIns: [{ employeeId: p, contractId: c, amountMinor: 500000 }] };
  const plain = w.month('2027-01');
  const jan = w.calculate(plain.draftId, bought);
  assert.deepEqual([net(plain) - net(jan), jan.lines.filter((l) => l.code === `bvg_buyin:${c}`).map((l) => [l.origin, l.label, l.amountMinor])], [500000, [['deduction', 'BVG Einkauf', -500000]]]);
  // Left out, the person owes nothing; back in, the buy-in is there again.
  assert.equal(w.calculate(plain.draftId, { leaveOut: [p] }).lines.filter((l) => l.employeeId === p).length, 0);
  assert.equal(buyIn(w.calculate(plain.draftId, { leaveOut: [] })), 3);
  w.review(plain.draftId);
  const { runId } = w.call('payroll_run_release', { draftId: plain.draftId });
  const feb = w.release('2027-02');
  assert.equal(w.read('payroll_run_get', { draftId: feb.draftId }).lines.some((l) => l.code?.startsWith('bvg_buyin')), false);
  w.pays('2027-01', p);
  const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Kein Einkauf', buyIns: [] });
  assert.deepEqual(w.read('payroll_run_get', { draftId }).lines.filter((l) => l.code?.startsWith('bvg')).map((l) => [l.code, l.amountMinor]), [[`bvg_buyin:${c}`, 500000]]);
});

test('a buy-in names a pension fund and somebody of the month', (t) => {
  const w = book(t);
  const c = w.contract();
  const uvg = w.call('payroll_insurer_set', { record: 'contract', kind: 'uvg', name: 'Unfall Muster', validFrom: '2027-01-01' }).contractId;
  const [p, later] = [w.person(), w.person(600000, { startsOn: '2027-06-01' })];
  const draftId = w.draft('2027-01');
  const no = (line) => { const e = w.refusal('payroll_run_calculate', { draftId, buyIns: [{ employeeId: p, contractId: c, amountMinor: 100, ...line }] }); return [e.error, e.field]; };
  assert.deepEqual([no({ contractId: uvg }), no({ employeeId: later }), no({ amountMinor: 0 }), no({ note: 'x' })], [['insurer_unknown', 'buyIns[0].contractId'], ['invalid_input', 'buyIns[0].employeeId'], ['invalid_input', 'buyIns[0].amountMinor'], ['unknown_field', 'buyIns[0].note']]);
});

test('a notice from a day in the year before is settled by a correction of its December; the run says so until then', (t) => {
  const w = book(t, { live: true });
  const c = w.contract(undefined, { validFrom: '2026-01-01' });
  const p = w.person(600000, { startsOn: '2026-12-01' });
  const row = w.plan(p, c, { ...both(120000), validFrom: '2026-12-01' });
  const december = w.release('2026-12');
  const { draftId: january } = w.month('2027-01');
  assert.equal(w.flag(w.calculate(january), 'last_year_not_settled'), undefined);
  w.plan(p, c, { ...both(180000), validFrom: '2026-12-01', replaces: row.personPayId, reason: 'Meldung der Kasse' });
  const now = w.calculate(january);
  assert.deepEqual([w.flag(now, 'last_year_not_settled').people.map((x) => x.employeeId), w.own(now, p)], [[p], { '': -15000 }]);
  w.pays('2026-12', p);
  const { draftId } = w.call('payroll_run_correct', { runId: december.runId, reason: 'Meldung der Kasse' });
  assert.deepEqual(w.own(w.read('payroll_run_get', { draftId }), p), { '': -5000 });
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  assert.equal(w.flag(w.calculate(january), 'last_year_not_settled'), undefined);
});

test('a trial payroll file and a live book from before the pension fund read as before and take a notice', (t) => {
  for (const live of [false, true]) {
    const w = book(t, { live, file: true });
    const p = w.person();
    const c = w.contract();
    const db = live ? w.fx.db : new Database(shadowPathOf(w.path, w.fx.workspaceId));
    const prefix = live ? 'payroll_' : 'payroll_shadow_';
    for (const column of ['insured_year_minor', 'employee_year_minor', 'employer_year_minor']) db.exec(`ALTER TABLE ${prefix}person_pay DROP COLUMN ${column}`);
    if (live) for (const column of ['bvg_part_month', 'bvg_wage_change', 'bvg_own_credits']) db.exec(`ALTER TABLE payroll_year_choices DROP COLUMN ${column}`);
    else { db.pragma('user_version = 3'); db.close(); }
    const then = w.read('payroll_person_pay_get', { employeeId: p, asOf: '2027-01-01' });
    assert.equal(then.employments[0].amountMinor, 600000);
    w.plan(p, c, both(120000));
    assert.equal(w.read('payroll_person_pay_get', { employeeId: p, asOf: '2027-01-01' }).bvgPlan.employeeYearMinor, 120000);
    assert.deepEqual(w.own(w.month('2027-01'), p), { '': -10000 });
  }
});

test('the level of employment counts from its day: the months before it stay as they are settled', (t) => {
  const w = book(t, { live: true });
  const c = w.contract([...RATES, { part: 'coordination', basis: 'pro_rata' }]);
  const p = w.person();
  w.plan(p, c);
  assert.equal(w.flag(w.month('2027-01'), 'bvg_level_missing', p).blocksRelease, true);
  w.call('payroll_run_discard', { draftId: w.read('list_payroll_runs', {}).runs.at(-1).draftId, reason: 'Neu' });
  const first = w.get(p, '2027-01-01').bvgPlan;
  w.plan(p, c, { pct: '100', replaces: first.personPayId });
  w.release('2027-01');
  w.pay({ employeeId: p, kind: 'basis', basis: 'monthly', amountMinor: 300000, validFrom: '2027-02-01' });
  w.plan(p, c, { pct: '50', validFrom: '2027-02-01' });
  // 36'000 - 13'440 = 22'560: 5 % = 94.00, 1 % = 18.80; nothing for January.
  assert.deepEqual(w.bvg(w.month('2027-02'), p).filter(([, side]) => side === 'deduction').sort(), [[':risk', 'deduction', '', -1880], [':saving', 'deduction', '', -9400]]);
});

test('a line without a plan holds once for a person under two plans; a plan no line names stops the run', (t) => {
  const w = book(t);
  const c = w.contract([{ part: 'saving', code: 'K1', employeePct: '5', employerPct: '5' }, { part: 'saving', code: 'K2', employeePct: '2', employerPct: '2' }, { part: 'risk', employeePct: '1', employerPct: '1' }]);
  const [p, q] = [w.person(), w.person()];
  w.plan(p, c, { plan: 'K1, K2', insuredYearMinor: 4800000 });
  w.plan(q, c, { plan: 'K1, K3', insuredYearMinor: 4800000 });
  const jan = w.month('2027-01');
  assert.deepEqual(w.bvg(jan, p).filter(([, side]) => side === 'deduction').sort(), [[':risk', 'deduction', '', -4000], ['K1:saving', 'deduction', '', -20000], ['K2:saving', 'deduction', '', -8000]]);
  assert.equal(w.flag(jan, 'insurer_rates_missing', q).rateCode, 'K3');
});

test('from 18 to 24 a contract without a rate for the risks is named', (t) => {
  const w = book(t);
  const c = w.contract([{ part: 'saving', employeePct: '5', employerPct: '5' }]);
  const p = w.person(600000, { birthDate: '2006-05-05' });
  w.plan(p, c);
  const jan = w.month('2027-01');
  assert.deepEqual([w.bvg(jan, p), w.flag(jan, 'bvg_no_contribution', p) !== undefined], [[], true]);
});

test('a month in the file of another program owes TILL nothing, also without an AHV wage', (t) => {
  const w = book(t);
  const c = w.contract();
  const p = w.person(480000);
  w.plan(p, c, both(480000));
  const rows = [[4800, 4800], [4800, 0], [0, 0]].map(([gross, ahv], i) => `${p};2027-0${i + 1};${gross}.00;0.00;${ahv}.00;${ahv}.00;${ahv}.00;${ahv}.00`);
  w.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-03', employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(['employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base', ...rows].join('\n')).toString('base64') });
  assert.deepEqual(w.own(w.month('2027-04'), p), { '': -40000 });
  // March is in the file without a wage; paid in TILL after all, it is a month of TILL.
  assert.deepEqual(w.own(w.month('2027-03'), p), { '': -40000 });
});

test('a buy-in is taken to the Rappen, also without a wage that month, and named where the person is left out', (t) => {
  const w = book(t);
  const c = w.contract();
  const [p, idle] = [w.person(), w.person(null)];
  for (const id of [p, idle]) w.plan(id, c, both(120000));
  const buyIns = [p, idle].map((employeeId) => ({ employeeId, contractId: c, amountMinor: 500003 }));
  const jan = w.month('2027-01', { buyIns });
  const bought = (answer) => answer.lines.filter((l) => l.code === `bvg_buyin:${c}`).map((l) => [l.employeeId, l.amountMinor]).sort();
  assert.deepEqual(bought(jan), [[p, -500003], [idle, -500003]].sort());
  assert.ok(w.flag(jan, 'negative_net', idle) ?? w.flag(jan, 'catchup_shortfall', idle));
  const without = w.calculate(jan.draftId, { leaveOut: [idle] });
  assert.deepEqual([bought(without), w.flag(without, 'bvg_buyin_not_taken', idle).amountMinor, w.flag(without, 'bvg_buyin_not_taken', p)], [[[p, -500003]], 500003, undefined]);
});

test('a correction that left somebody out keeps their buy-in for the next one', (t) => {
  const w = book(t, { live: true });
  const c = w.contract();
  const [p, q] = [w.person(), w.person()];
  for (const id of [p, q]) w.plan(id, c, both(120000));
  const line = (employeeId) => ({ employeeId, contractId: c, amountMinor: 500000 });
  const { runId } = w.release('2027-01', { buyIns: [line(p)] });
  w.payOut('2027-01', [p, q].map((employeeId) => ({ employeeId, netMinor: 100000 })), '2027-12-20');
  const first = w.call('payroll_run_correct', { runId, reason: 'Einkauf der anderen Person', leaveOut: [p], buyIns: [line(q)] });
  w.review(first.draftId);
  w.call('payroll_run_release', { draftId: first.draftId });
  w.raise(q, 610000);
  const second = w.call('payroll_run_correct', { runId, reason: 'Lohn' });
  assert.deepEqual(w.read('payroll_run_get', { draftId: second.draftId }).lines.filter((l) => l.code?.startsWith('bvg')), []);
});

test('not insured ends the fund before it; a new fund later stands alone', (t) => {
  const w = book(t);
  const [a, b] = [w.contract(), w.contract(undefined, { name: 'Neue Kasse Muster' })];
  const p = w.person();
  w.plan(p, a, both(120000));
  w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', validFrom: '2027-02-01' });
  w.plan(p, b, { ...both(240000), validFrom: '2027-03-01' });
  const of = (m) => { const run = w.month(m); return [w.own(run, p)[''], w.flag(run, 'bvg_two_funds', p)]; };
  assert.deepEqual(['2027-01', '2027-02', '2027-03'].map(of), [[-10000, undefined], [undefined, undefined], [-20000, undefined]]);
});

test('under «days» a contribution below the law is named too; the 31st and the end of February', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_part_month', 'days');
  const c = w.contract();
  const [p, late, feb, left] = [w.person(), w.person(600000, { startsOn: '2027-01-31' }), w.person(600000, { startsOn: '2027-02-28' }), w.person(600000, { endsOn: '2027-02-28' })];
  w.plan(p, c, both(1200));
  for (const id of [late, feb, left]) w.plan(id, c, both(360000));
  const jan = w.month('2027-01');
  assert.equal(w.flag(jan, 'bvg_below_minimum', p).minimumMinor, 451200);
  const second = w.month('2027-02');
  // 300.00 a month, 10.00 a day.
  assert.deepEqual([w.own(jan, late)[''], w.own(second, late)[''], w.own(second, feb)[''], w.own(second, left)['']], [-1000, -30000, -1000, -30000]);
});

test('whoever was not paid all year owes in December what the fund notified', (t) => {
  const w = book(t, { live: true });
  const c = w.contract();
  const [idle, p] = [w.person(null, { startsOn: '2027-11-01' }), w.person(600000, { startsOn: '2027-11-01' })];
  for (const id of [idle, p]) w.plan(id, c, both(120000));
  w.release('2027-11');
  assert.deepEqual(w.own(w.month('2027-12'), idle), { '': -10000, '2027-11': -10000 });
});

test('the wage types and their additions count as the wage type says; from next January the entry counts', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_wage_change', 'next_january');
  const c = w.contract(RATES);
  const p = w.person(600000, { startsOn: '2027-02-01' });
  w.plan(p, c);
  const more = (wagetypeNumber, amountMinor) => w.pay({ employeeId: p, kind: 'recurring', direction: 'addition', label: 'Zulage', amountMinor, wagetypeNumber, validFrom: '2027-02-01' });
  more('2200', 10000);
  more('2300', 70000);
  w.pay({ employeeId: p, kind: 'basis', basis: 'monthly', amountMinor: 800000, validFrom: '2027-03-01' });
  w.month('2027-02');
  assert.equal(w.flag(w.month('2027-03'), 'bvg_wage_calculated', p).annualMinor, 7320000);
});

test('the amounts of a pension plan need the right to sensitive data, to read and to write', (t) => {
  const w = book(t);
  const c = w.contract();
  const p = w.person();
  const row = w.plan(p, c, { ...both(987600), reason: 'Meldung 9876' });
  w.plan(p, c, { employeeYearMinor: 987600, employerYearMinor: 987600, validFrom: '2027-06-01' });
  const wage = w.person();
  w.plan(wage, c, { insuredYearMinor: 9876000 });
  w.withoutSensitive();
  const seen = JSON.stringify([p, wage].map((id) => w.get(id, '2027-01-01', { history: true })));
  assert.equal(seen.includes('9876'), false, seen);
  assert.ok(seen.includes('K1'));
  const no = (more) => w.refusal('payroll_person_pay_set', { employeeId: p, ...more }).error;
  const wants = no({ kind: 'basis', basis: 'monthly', amountMinor: 1, validFrom: '2027-08-01' });
  assert.deepEqual([no({ kind: 'bvg_plan', plan: 'K1', contractId: c, validFrom: '2027-08-01', ...both(1) }), no({ kind: 'bvg_plan', plan: 'K1', contractId: c, validFrom: '2027-01-01', replaces: row.personPayId }), no({ replaces: row.personPayId, withdraw: true })], [wants, wants, wants]);
});

// --- after the second critic ------------------------------------------------------------------------------------------------

const PRO_RATA = [...RATES, { part: 'coordination', basis: 'pro_rata' }];
const basis = (w, employeeId, amountMinor, validFrom) => w.pay({ employeeId, kind: 'basis', basis: 'monthly', amountMinor, validFrom });
const deducted = (w, answer, id) => w.bvg(answer, id).filter(([, side]) => side === 'deduction').reduce((n, [, , , minor]) => n - minor, 0);

test('from next January the level of employment waits with the wage; from its day both count at once', (t) => {
  const april = (choice) => {
    const w = book(t, { live: true });
    w.setting('payroll.bvg_wage_change', choice);
    const c = w.contract(PRO_RATA);
    const [less, more] = [w.person(600000), w.person(300000)];
    w.plan(less, c, { pct: '100' });
    w.plan(more, c, { pct: '50' });
    for (const m of ['2027-01', '2027-02', '2027-03']) w.release(m);
    basis(w, less, 300000, '2027-04-01');
    w.plan(less, c, { pct: '50', validFrom: '2027-04-01' });
    basis(w, more, 600000, '2027-04-01');
    w.plan(more, c, { pct: '100', validFrom: '2027-04-01' });
    const run = w.month('2027-04');
    return [less, more].map((id) => deducted(w, run, id));
  };
  // Nothing moves for January to March. 72'000 - 26'880 = 45'120, 6 % a twelfth = 225.60; 36'000 - 13'440 = 22'560: 112.80.
  assert.deepEqual([april('next_january'), april('from_change')], [[22560, 11280], [11280, 22560]]);
});

test('from next January the first pay of the year counts, and for a new fund the pay of its first day', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_wage_change', 'next_january');
  const [a, b] = [w.contract(RATES), w.contract(RATES, { name: 'Neue Kasse Muster' })];
  const [late, moved] = [w.person(null), w.person(600000)];
  w.plan(late, a);
  basis(w, late, 600000, '2027-02-01');
  basis(w, late, 700000, '2027-04-01');
  w.plan(moved, a, { validTo: '2027-03-31' });
  basis(w, moved, 700000, '2027-04-01');
  w.plan(moved, b, { validFrom: '2027-04-01' });
  basis(w, moved, 800000, '2027-05-01');
  const may = w.month('2027-05');
  // The one of February, 72'000; the one of 1 April, 84'000.
  assert.deepEqual([late, moved].map((id) => w.flag(may, 'bvg_wage_calculated', id).annualMinor), [7200000, 8400000]);
});

test('a plan code written twice holds once', (t) => {
  const w = book(t);
  const c = w.contract([{ part: 'total', code: 'K1', employeePct: '5', employerPct: '5' }]);
  const p = w.person();
  w.plan(p, c, { plan: 'K1, K1', insuredYearMinor: 4800000 });
  assert.deepEqual(w.bvg(w.month('2027-01'), p), [['K1:total', 'deduction', '', -20000], ['K1:total', 'employer', '', 20000]]);
});

test('whoever was not paid all year owes in December also what the rates take of a notified insured wage', (t) => {
  const w = book(t, { live: true });
  const c = w.contract(RATES);
  const [idle, p] = [w.person(null, { startsOn: '2027-11-01' }), w.person(600000, { startsOn: '2027-11-01' })];
  for (const id of [idle, p]) w.plan(id, c, { insuredYearMinor: 4800000 });
  w.release('2027-11');
  assert.equal(deducted(w, w.month('2027-12'), idle), 48000);
});

test('a buy-in that stands in the month is not called left out by a correction that leaves the person alone', (t) => {
  const w = book(t, { live: true });
  const c = w.contract();
  const [p, q] = [w.person(), w.person()];
  for (const id of [p, q]) w.plan(id, c, both(120000));
  const line = (employeeId, amountMinor = 500000) => ({ employeeId, contractId: c, amountMinor });
  const { runId } = w.release('2027-01', { buyIns: [line(p)] });
  w.payOut('2027-01', [p, q].map((employeeId) => ({ employeeId, netMinor: 100000 })), '2027-12-20');
  w.raise(q, 610000);
  const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Lohn', leaveOut: [p] });
  const read = () => w.read('payroll_run_get', { draftId });
  assert.equal(w.flag(read(), 'bvg_buyin_not_taken', p), undefined);
  // Another amount for somebody left out is one the run does not take, before and after the release.
  w.calculate(draftId, { leaveOut: [p], buyIns: [line(p, 600000)] });
  assert.equal(w.flag(read(), 'bvg_buyin_not_taken', p).amountMinor, 600000);
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  assert.equal(w.flag(read(), 'bvg_buyin_not_taken', p).amountMinor, 600000);
  // The next correction holds the one the month was paid with, and it alone.
  w.raise(q, 620000);
  const next = w.call('payroll_run_correct', { runId, reason: 'Lohn' });
  assert.deepEqual(w.read('payroll_run_get', { draftId: next.draftId }).lines.filter((l) => l.code?.startsWith('bvg')), []);
});

test('a corrected «not insured» keeps its place: the fund entered after it on the same day goes on', (t) => {
  const w = book(t);
  const c = w.contract();
  w.contract(undefined, { name: 'Zweite Muster' });
  const [p, q] = [w.person(), w.person()];
  const none = w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', validFrom: '2027-01-01' });
  w.plan(p, c, both(480000));
  w.pay({ employeeId: p, replaces: none.personPayId, validTo: '2027-03-31', reason: 'Ende nachgetragen' });
  w.plan(q, c, both(480000));
  w.pay({ employeeId: q, kind: 'bvg_plan', plan: '0', validFrom: '2027-01-01' });
  const jan = w.month('2027-01');
  assert.deepEqual([deducted(w, jan, p), deducted(w, jan, q)], [40000, 0]);
});

test('a rate that comes to nothing is named; a line for the young holds beside a plan that saves later', (t) => {
  const w = book(t);
  const [none, high, saves] = [
    w.contract([{ part: 'risk', employeePct: '0', employerPct: '0' }], { name: 'Null Muster' }),
    w.contract([{ part: 'risk', employeePct: '1', employerPct: '1', floorMinor: 9000000 }], { name: 'Kader Muster' }),
    w.contract([{ part: 'saving', code: 'K1', employeePct: '5', employerPct: '5' }, { part: 'saving', ageFrom: 18, ageTo: 24, employeePct: '2', employerPct: '2' }]),
  ];
  const young = [none, high, saves].map((c) => { const p = w.person(600000, { birthDate: '2006-05-05' }); w.plan(p, c, { insuredYearMinor: 4800000 }); return p; });
  const jan = w.month('2027-01');
  assert.deepEqual(young.map((p) => [w.flag(jan, 'bvg_no_contribution', p) !== undefined, deducted(w, jan, p)]), [[true, 0], [true, 0], [false, 8000]]);
});

test('a wage band without a plan beside a plan of the same part is refused', (t) => {
  const w = book(t);
  const c = w.contract();
  const plan = { part: 'saving', code: 'K1', employeePct: '5', employerPct: '5', ceilingMinor: 6000000 };
  const band = { part: 'saving', employeePct: '10', employerPct: '10', floorMinor: 6000000 };
  const rates = (lines) => ({ record: 'rates', contractId: c, year: 2027, rates: lines });
  for (const lines of [[plan, band], [band, plan], [{ ...plan, canton: 'BE' }, band], [plan, { part: 'saving', employeePct: '1', employerPct: '1' }], [{ part: 'saving', employeePct: '5', employerPct: '5' }, { ...band, code: 'KADER' }]]) assert.equal(w.refusal('payroll_insurer_set', rates(lines)).field, 'rates[1]');
  // Another canton, another part, other ages, or no band at all: nothing is lost.
  w.call('payroll_insurer_set', { ...rates([{ ...plan, canton: 'BE' }, { ...band, canton: 'VS' }]), contractId: w.contract(undefined, { name: 'Dritte Muster' }) });
  w.call('payroll_insurer_set', rates([plan, { ...band, part: 'risk' }, { ...plan, code: 'K2', ageFrom: 45 }, { ...band, code: 'K1' }]));
  w.call('payroll_insurer_set', { ...rates([{ part: 'saving', code: 'K1', employeePct: '5', employerPct: '5' }, { part: 'saving', employeePct: '1', employerPct: '1' }]), contractId: w.contract(undefined, { name: 'Andere Muster' }) });
});

test('two funds are named, a wage type can count for one of them, and the later of two rows for a fund holds', (t) => {
  const w = book(t);
  const [a, b] = [w.contract(RATES), w.contract(RATES, { name: 'Kader Muster' })];
  w.wagetypeFor(b);
  const p = w.person(600000);
  w.plan(p, a);
  w.plan(p, b);
  w.pay({ employeeId: p, kind: 'recurring', direction: 'addition', label: 'Kaderzulage', amountMinor: 100000, wagetypeNumber: '2200', validFrom: '2027-01-01' });
  const jan = w.month('2027-01');
  assert.deepEqual([w.flag(jan, 'bvg_two_funds', p).contractIds.sort(), jan.flags.filter((f) => f.code === 'bvg_wage_calculated').map((f) => [f.contractId, f.annualMinor]).sort()], [[a, b].sort(), [[a, 7200000], [b, 8400000]].sort()]);
  // One row names the only fund, the other names none: they are about the same one, and the later says what holds.
  const one = book(t);
  const c = one.contract();
  const q = one.person();
  one.plan(q, c, both(240000));
  one.pay({ employeeId: q, kind: 'bvg_plan', plan: 'K1', validFrom: '2027-02-01', ...both(120000) });
  assert.deepEqual(['2027-01', '2027-02'].map((m) => one.own(one.month(m), q)['']), [-20000, -10000]);
});

test('the least contribution of a month with a raise is weighed by its days; the whole month goes by its last entry', (t) => {
  const run = (choice) => {
    const w = book(t);
    w.setting('payroll.bvg_part_month', choice);
    const c = w.contract();
    const [p, late] = [w.person(600000), w.person(600000, { startsOn: '2027-01-21' })];
    w.plan(late, c, both(1200));
    w.plan(p, c, both(1200));
    w.plan(p, c, { ...both(2400), validFrom: '2027-01-11' });
    basis(w, p, 500000, '2027-01-11');
    const jan = w.month('2027-01');
    return [w.flag(jan, 'bvg_below_minimum', p).minimumMinor, deducted(w, jan, p), w.flag(jan, 'bvg_below_minimum', late).minimumMinor];
  };
  // 4'512.00 for ten thirtieths and 10 % of 33'120 = 3'312.00 for twenty: 3'712.00. The person: a third of 1.00 and two of 2.00, each to 5 Rappen. Who comes on the 21st: ten thirtieths of 4'512.00.
  assert.deepEqual([run('days'), run('full_month')], [[371200, 170, 150400], [331200, 200, 451200]]);
});

test('February of a leap year: who comes or leaves on the 28th or 29th does so on the 30th', () => {
  const days = (startsOn, endsOn) => daysThatCount('2028-02', [{ startsOn, endsOn }], 'days').reduce((n, d) => n + d.days, 0);
  assert.deepEqual([days('2028-01-01', null), days('2028-01-01', '2028-02-28'), days('2028-01-01', '2028-02-29'), days('2028-02-28', null), days('2028-02-29', null), days('2028-02-27', null), days('2028-01-01', '2028-02-27')], [30, 30, 30, 1, 1, 4, 27]);
});

test('without the sex a rate by sex stops the run; after the reference age the credits of the law end', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_own_credits', 'on');
  const c = w.contract([{ part: 'risk', sex: 'f', employeePct: '1', employerPct: '1' }, { part: 'risk', sex: 'm', employeePct: '2', employerPct: '2' }]);
  const only = w.contract([{ part: 'admin', employeePct: '1', employerPct: '1' }], { name: 'Zweite Muster' });
  const [p, old] = [w.person(), w.person(600000, { birthDate: '1955-05-05', sex: 'm' })];
  w.plan(p, c, { insuredYearMinor: 4800000 });
  w.plan(old, only, { insuredYearMinor: 4800000 });
  const jan = w.month('2027-01');
  assert.equal(w.flag(jan, 'birth_date_missing', p).field, 'sex');
  // Agreed for the time after it: the 1 % of the contract, no credit of the law beside it.
  assert.deepEqual(w.bvg(jan, old), [[':admin', 'deduction', '', -4000], [':admin', 'employer', '', 4000]]);
});

test('a notice told late that takes more than the wage is a catch-up, not a wage below zero', (t) => {
  const w = book(t, { live: true });
  const c = w.contract();
  const p = w.person();
  const first = w.plan(p, c, both(120000));
  w.release('2027-01');
  w.plan(p, c, { ...both(4800000), replaces: first.personPayId, reason: 'Meldung der Kasse' });
  // 4'000.00 for February and 3'900.00 more for January, of 6'000.00.
  const feb = w.month('2027-02');
  assert.deepEqual([deducted(w, feb, p), w.flag(feb, 'catchup_shortfall', p) !== undefined, w.flag(feb, 'negative_net', p)], [790000, true, undefined]);
});
