// @ts-nocheck
// Lohn L5, US-Q04.45 to .48, .53 and .54: AHV/IV/EO, ALV and FAK of a month, through the REST door. The expected francs are
// written out here and computed by hand from the shipped 2027 values (AHV/IV/EO 10.6 %, ALV 2.2 % to 148'200 a year,
// Freibetrag 1'400 a month, small wage 2'500 a year), never by the code under test.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, office and rate is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { key, must, runBook } from './lohn-l4-run-support.mjs';
import { pctShare, svDays } from '../../dist/core/payroll/inhouse/social.js';

const ADULT = '1990-04-11';
/** A trial book on 20.12.2027, where every month of the year may be calculated. */
const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', ...opts });
  const month = (m, more = {}) => {
    const draftId = w.draft(m);
    return { draftId, ...w.calculate(draftId, more) };
  };
  /** One person's contributions of a month: [code, side, wage, percent, amount]. */
  const social = (answer, id) => answer.lines.filter((l) => l.employeeId === id && ['deduction', 'employer'].includes(l.origin)).map((l) => [l.code, l.origin, l.baseMinor, l.pct, l.amountMinor]);
  /** The AHV and the ALV the person pays, as [wage, amount]. */
  const own = (answer, id) => Object.fromEntries(['ahv', 'alv'].map((k) => [k, social(answer, id).filter(([code, side]) => side === 'deduction' && code.startsWith(k)).map(([, , wage, , amount]) => [wage, amount])]));
  const problem = (answer, code, id) => answer.flags.find((f) => f.code === code && (id === undefined || f.employeeId === id));
  const bonus = (employeeId, amountMinor, more = {}) => ({ employeeId, employment: 1, wagetypeNumber: '2000', amountMinor, ...more });
  const contract = (kind, name, rates, more = {}) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind, name, validFrom: '2027-01-01', ...more });
    if (rates !== null) w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates });
    return contractId;
  };
  const ytd = (through, header, row) => w.call('payroll_ytd_import', { year: 2027, throughMonth: through, contentBase64: Buffer.from(`${header}\n${row}\n`).toString('base64'), confirm: true });
  return { ...w, month, social, own, problem, bonus, contract, ytd };
};

// --- the two pure rules -----------------------------------------------------------------------------------------------------

test('US-Q04.47: insurance days are 30 a month, an entry and an exit count their own days', () => {
  assert.deepEqual([
    svDays(2027, '2020-05-01', null), svDays(2027, '2027-04-16', null), svDays(2027, '2027-01-31', '2027-02-28'), svDays(2027, '2027-08-01', '2027-09-30'),
    svDays(2027, '2027-02-10', '2027-02-20'), svDays(2027, '2028-01-01', null), svDays(2027, '2020-01-01', '2026-12-31'), svDays(2028, '2028-02-29', '2028-02-29'),
  ], [360, 255, 31, 60, 11, 0, 0, 1]);
});

test('a percent is a fraction in lowest terms, each side half of the total', () => {
  assert.deepEqual([pctShare(['8.7', '1.4', '0.5'], 2), pctShare(['2.2'], 2), pctShare(['0']), pctShare(['0.123456'])], [{ num: 53, den: 1000 }, { num: 11, den: 1000 }, { num: 0, den: 1 }, { num: 1929, den: 1562500 }]);
});

// --- US-Q04.45: the rates -----------------------------------------------------------------------------------------------------

test('US-Q04.45: both sides pay half, on every wage of the month that is subject to it', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-03-01', amountMinor: 650000, birthDate: ADULT });
  const march = w.month('2027-03', { entries: [w.bonus(p.id, 1000000)] });
  // 16'500.00 AHV wage; the ALV of the first 30 days ends at 148'200 / 360 x 30 = 12'350.00.
  assert.deepEqual(w.social(march, p.id), [
    ['ahv', 'deduction', 1650000, '5.3', -87450], ['alv', 'deduction', 1235000, '1.1', -13585],
    ['ahv', 'employer', 1650000, '5.3', 87450], ['alv', 'employer', 1235000, '1.1', 13585],
  ]);
  assert.deepEqual([march.sums.grossMinor, march.sums.deductionsMinor, march.sums.netToPayMinor, march.sums.employerCostMinor], [1650000, 101035, 1548965, 101035]);
  assert.deepEqual(w.problem(march, 'deductions_incomplete').kinds, ['qst']);
  assert.equal(w.problem(march, 'deductions_not_computed'), undefined);
  // April: the ceiling of 60 days is 24'700.00, so the rest of the bonus is charged as far as there is room.
  assert.deepEqual(w.own(w.month('2027-04'), p.id), { ahv: [[650000, -34450]], alv: [[1065000, -11715]] });
});

test('nobody under the AHV pays, and needs no birth-date question answered: from 1 January after the 17th birthday', (t) => {
  const w = book(t);
  const [child, first] = ['2010-01-02', '2009-08-15'].map((birthDate) => w.hire({ startsOn: '2027-01-01', amountMinor: 100000, birthDate }));
  const jan = w.month('2027-01');
  assert.deepEqual([w.social(jan, child.id), w.own(jan, first.id)], [[], { ahv: [[100000, -5300]], alv: [[100000, -1100]] }]);
  assert.deepEqual([w.codes(jan.flags, child.id), w.codes(jan.flags, first.id)], [[], []]);
});

// --- US-Q04.46: the reference age ------------------------------------------------------------------------------------------------

test('US-Q04.46: after the month of the reference age 1’400 a month stay free and the ALV ends', (t) => {
  const w = book(t);
  // Reaches 65 on 15.05.2027: May is the last month with everything.
  const [plain, waived] = [1, 2].map(() => w.hire({ startsOn: '2027-05-01', amountMinor: 200000, birthDate: '1962-05-15', sex: 'm' }));
  w.pay({ employeeId: waived.id, kind: 'ahv_waiver' });
  assert.deepEqual(w.own(w.month('2027-05'), plain.id), { ahv: [[200000, -10600]], alv: [[200000, -2200]] });
  const june = w.month('2027-06');
  assert.deepEqual([w.own(june, plain.id), w.own(june, waived.id)], [{ ahv: [[60000, -3180]], alv: [] }, { ahv: [[200000, -10600]], alv: [] }]);
  // A month below it does not lose the rest: 2 x 2'000 + 1'000 less 3 x 1'400 is 800, of which 600 are charged.
  const july = w.month('2027-07');
  assert.deepEqual(w.own(july, plain.id).ahv, [[60000, -3180]]);
});

test('a reference age that depends on the sex asks for it, and only in the year it matters', (t) => {
  const w = book(t);
  // Women born 1963 reach it at 64 years and 9 months, so in 2028 or late 2027; men at 65, in 2028.
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: '1963-01-20' });
  const jan = w.month('2027-01');
  assert.deepEqual([w.problem(jan, 'birth_date_missing', p.id)?.field, w.social(jan, p.id)], ['sex', []]);
});

// --- US-Q04.47: the ALV ceiling -------------------------------------------------------------------------------------------------------

test('US-Q04.47: the ceiling counts over the year, or by month with the difference at the end', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', endsOn: '2027-04-30', amountMinor: 500000, birthDate: ADULT });
  const alvOf = (extras) => Object.entries(extras).map(([m, extra]) => {
    const answer = w.month(m, extra === 0 ? {} : { entries: [w.bonus(p.id, extra)] });
    return w.own(answer, p.id).alv[0]?.[0] ?? 0;
  });
  // 20'000, 5'000, 5'000, 5'000 against room for 12'350, 24'700, 37'050 and 49'400 so far.
  assert.deepEqual(alvOf({ '2027-01': 1500000, '2027-02': 0, '2027-03': 0, '2027-04': 0 }), [1235000, 1235000, 530000, 500000]);
});

// The example of Merkblatt 2.08, Ziff. 4 (Stand 1.1.2025, https://www.ahv-iv.ch/p/2.08.d): 15 April to 29 December are 255 days,
// the ceiling is 104'975.00, 11'225.00 lie above it; 14'626.65 in all, 7'313.35 each side.
for (const method of ['cumulative', 'monthly']) {
  test(`the official example of a part year, ceiling ${method}`, (t) => {
    const w = book(t, { day: '2027-12-31' });
    w.setting('payroll.alv_ceiling_method', method);
    // 13'600.00 a month is 8.5 months, 115'600.00, and 600.00 beside it: 116'200.00.
    const p = w.hire({ startsOn: '2027-04-15', endsOn: '2027-12-29', amountMinor: 1360000, birthDate: ADULT });
    const months = ['04', '05', '06', '07', '08', '09', '10', '11', '12'].map((m) => w.own(w.month(`2027-${m}`, m === '12' ? { entries: [w.bonus(p.id, 60000)] } : {}), p.id));
    const sum = (kind, at) => months.flatMap((m) => m[kind]).reduce((n, l) => n + l[at], 0);
    assert.deepEqual([sum('ahv', 0), sum('alv', 0)], [11620000, 10497500]);
    // Each month rounds to 5 Rappen, so the year may differ from the example's one rounding by 2.5 Rappen a line and month.
    assert.ok(Math.abs(sum('ahv', 1) + sum('alv', 1) + 731335) <= 45, String(sum('ahv', 1) + sum('alv', 1)));
  });
}

test('the official example paid at once: 7’313.35 each side to the Rappen', (t) => {
  const w = book(t, { day: '2027-12-31' });
  const p = w.hire({ startsOn: '2027-04-15', endsOn: '2027-12-29', amountMinor: null, birthDate: ADULT });
  w.basis(p.id, 3000, '2027-12-01');
  const other = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  // Nothing paid to them before December; its 29 days are 29.00.
  for (let m = 1; m <= 11; m += 1) w.month(`2027-${String(m).padStart(2, '0')}`);
  const year = w.month('2027-12', { entries: [w.bonus(p.id, 11620000 - 2900)] });
  assert.deepEqual(w.social(year, p.id), [
    ['ahv', 'deduction', 11620000, '5.3', -615860], ['alv', 'deduction', 10497500, '1.1', -115475],
    ['ahv', 'employer', 11620000, '5.3', 615860], ['alv', 'employer', 10497500, '1.1', 115475],
  ]);
  assert.equal(w.own(year, other.id).ahv.length, 1);
});

test('US-Q04.47: by month the room of a quiet month is only used in the last one', (t) => {
  const w = book(t);
  w.setting('payroll.alv_ceiling_method', 'monthly');
  const p = w.hire({ startsOn: '2027-01-01', endsOn: '2027-03-31', amountMinor: 500000, birthDate: ADULT });
  const wages = [['2027-01', { entries: [w.bonus(p.id, 1500000)] }], ['2027-02', {}], ['2027-03', {}]].map(([m, more]) => w.own(w.month(m, more), p.id).alv[0][0]);
  // 30'000 in 90 days, room for 37'050: all of it is insured in the end.
  assert.deepEqual(wages, [1235000, 500000, 1265000]);
});

// --- US-Q04.48: the office and the family fund ----------------------------------------------------------------------------------

test('US-Q04.48: the administration cost is a percent of the AHV contributions, the family fund one of the AHV wage', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 600000, birthDate: ADULT });
  const bare = w.month('2027-01');
  assert.deepEqual(bare.flags.filter((f) => f.code === 'insurer_missing').map((f) => f.kind), ['ausgleichskasse', 'fak', 'uvg', 'bvg']);
  assert.equal(w.codes(bare.flags, p.id).length, 0, 'said once for the book, never per person');
  w.call('payroll_run_discard', { draftId: bare.draftId, reason: 'Kasse zuerst' });
  const office = w.contract('ausgleichskasse', 'Kasse Muster', [{ part: 'admin', employerPct: '3' }]);
  const fund = w.contract('fak', 'FAK Muster', [{ part: 'fak', canton: 'BE', employerPct: '1.5' }, { part: 'fak', canton: 'VS', employeePct: '0.17', employerPct: '2.5' }, { part: 'levy', code: 'KITA', canton: 'BE', employerPct: '0.1' }]);
  // 6'000 x 10.6 % = 636.00, of it 3 % = 19.08; 6'000 x 1.5 % = 90.00; 6'000 x 0.1 % = 6.00.
  const jan = w.month('2027-01');
  assert.deepEqual(w.social(jan, p.id).slice(2), [
    ['ahv', 'employer', 600000, '5.3', 31800], ['alv', 'employer', 600000, '1.1', 6600],
    [`admin:${office}`, 'employer', 63600, '3', 1910], [`fak:${fund}`, 'employer', 600000, '1.5', 9000], [`fak_levy:${fund}:KITA`, 'employer', 600000, '0.1', 600],
  ]);
  assert.deepEqual(jan.flags.filter((f) => f.code === 'insurer_missing').map((f) => f.kind), ['uvg', 'bvg']);
});

test('a rate nobody entered, a canton without one and two offices are named, and no line is guessed', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 600000, birthDate: ADULT });
  const a = w.contract('ausgleichskasse', 'Kasse Muster', null);
  const said = () => {
    const draftId = w.read('list_payroll_runs', { month: '2027-01' }).runs[0]?.draftId ?? w.draft('2027-01');
    const answer = w.calculate(draftId);
    assert.deepEqual(w.social(answer, p.id), []);
    return answer.flags.filter((f) => f.employeeId === p.id && f.blocksRelease === true).map((f) => [f.code, f.kind, f.part ?? null]);
  };
  assert.deepEqual(said(), [['insurer_rates_missing', 'ausgleichskasse', null]]);
  w.call('payroll_insurer_set', { record: 'rates', contractId: a, year: 2027, rates: [{ part: 'admin', employerPct: '3' }] });
  w.contract('fak', 'FAK Muster', [{ part: 'fak', canton: 'VS', employerPct: '2.5' }]);
  assert.deepEqual(said(), [['insurer_rates_missing', 'fak', 'fak']]);
  w.contract('fak', 'FAK Zwei', [{ part: 'fak', employerPct: '2' }]);
  assert.deepEqual(said(), [['insurer_unclear', 'fak', null]]);
});

// --- US-Q04.54: small wages ------------------------------------------------------------------------------------------------------------

test('US-Q04.54: a year up to 2’500 pays nothing unless the person asks', (t) => {
  const w = book(t);
  const [free, asks] = [1, 2].map(() => w.hire({ startsOn: '2027-11-01', amountMinor: 120000, birthDate: ADULT }));
  w.pay({ employeeId: asks.id, kind: 'small_wage', value: true, declaredOn: '2027-11-01', lastPaidMonth: '2027-10', reason: 'Neu im Betrieb' });
  for (const m of ['2027-11', '2027-12']) {
    const answer = w.month(m);
    assert.deepEqual([w.social(answer, free.id), w.own(answer, asks.id)], [[], { ahv: [[120000, -6360]], alv: [[120000, -1320]] }], m);
  }
});

test('US-Q04.54: a year that will pass the limit pays from its first month, or once it has passed it', (t) => {
  const w = book(t);
  const at = (rule, startsOn) => {
    w.setting('payroll.small_wage_rule', rule);
    return w.hire({ startsOn, amountMinor: 90000, birthDate: ADULT });
  };
  // 3 x 900 is 2'700. The settings hold for the run, so each rule has its own months.
  const p = at('agreed_year', '2027-10-01');
  assert.deepEqual(w.own(w.month('2027-10'), p.id), { ahv: [[90000, -4770]], alv: [[90000, -990]] });
  const w2 = book(t);
  w2.setting('payroll.small_wage_rule', 'when_crossed');
  const q = w2.hire({ startsOn: '2027-10-01', amountMinor: 90000, birthDate: ADULT });
  const months = ['2027-10', '2027-11', '2027-12'].map((m) => w2.month(m));
  assert.deepEqual(months.slice(0, 2).map((m) => w2.social(m, q.id)), [[], []]);
  // 2'700 x 5.3 % = 143.10, x 1.1 % = 29.70: one line of the payslip each, kept by the month it is owed for.
  const three = (code, side, amounts) => amounts.map((amount) => [code, side, 90000, amount]);
  assert.deepEqual(w2.social(months[2], q.id).map(([code, side, wage, , amount]) => [code, side, wage, amount]), [
    ...three('ahv', 'deduction', [-4770, -4770, -4770]), ...three('alv', 'deduction', [-990, -990, -990]),
    ...three('ahv', 'employer', [4770, 4770, 4770]), ...three('alv', 'employer', [990, 990, 990]),
  ]);
  assert.deepEqual(months[2].lines.filter((l) => l.code === 'ahv' && l.origin === 'deduction').map((l) => [l.from ?? null, l.to ?? null]), [[null, null], ['2027-10-01', '2027-10-31'], ['2027-11-01', '2027-11-30']]);
  assert.deepEqual(w2.problem(months[2], 'earlier_months_settled', q.id), { code: 'earlier_months_settled', employeeId: q.id, name: w2.problem(months[2], 'earlier_months_settled', q.id).name, months: ['2027-10', '2027-11'], amountMinor: 11520 });
});

test('US-Q04.54: the limit for small wages and the Freibetrag are never applied together (Merkblatt 2.04 Ziff. 2)', (t) => {
  const w = book(t);
  // Reaches 65 on 15.05.2027 with 400.00 a month: 2'000.00 before it, every later month within the 1'400.00.
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 40000, birthDate: '1962-05-15', sex: 'm' });
  const ahv = ['01', '02', '03', '04', '05', '06', '07'].map((m) => w.own(w.month(`2027-${m}`), p.id).ahv.map(([wage]) => wage));
  // What is left after the Freibetrag is 2'000.00, under 2'500.00, and is charged all the same.
  assert.deepEqual(ahv, [[40000], [40000], [40000], [40000], [40000], [], []]);
});

test('US-Q04.54: two employments in one company count together for the limit and the ceiling', (t) => {
  const w = book(t);
  w.setting('payroll.multiple_employments', 'on');
  // A monthly wage and, as the second employment, one by the hour with a payment on it.
  const two = (first) => {
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: first, birthDate: ADULT });
    w.pay({ employeeId: p.id, employment: 2, kind: 'basis', basis: 'hourly', amountMinor: 3000, validFrom: '2027-01-01' });
    return p;
  };
  const [small, high] = [two(12000), two(800000)];
  const second = (p, amountMinor) => w.bonus(p.id, amountMinor, { employment: 2 });
  // 120.00 a month and 1'200.00: 1'440.00 a year agreed and 1'200.00 more pass 2'500.00 only together.
  const jan = w.month('2027-01', { entries: [second(small, 120000), second(high, 600000)] });
  assert.deepEqual([w.own(jan, small.id).ahv, w.own(jan, high.id).alv], [[[132000, -6995]], [[1235000, -13585]]]);
});

test('US-Q04.54: contributions caught up above the wage are a claim, or follow the rule for a negative net', (t) => {
  for (const [setting, code] of [['claim', 'catchup_shortfall'], ['as_negative_net', 'negative_net']]) {
    const w = book(t);
    w.setting('payroll.catchup_shortfall', setting);
    const p = w.hire({ startsOn: '2027-10-01', amountMinor: 124000, birthDate: ADULT });
    const paid = w.hire({ startsOn: '2027-10-01', amountMinor: 700000, birthDate: ADULT });
    w.setting('payroll.small_wage_rule', 'when_crossed');
    w.month('2027-10');
    w.month('2027-11');
    // The wage ends, a last 30.00 passes the limit: 2'510 x 6.4 % = 160.65 against 30.00.
    w.pay({ employeeId: p.id, replaces: w.get(p.id, '2027-11-30').employments[0].personPayId, validTo: '2027-11-30', reason: 'Pensum endet' });
    const dec = w.month('2027-12', { entries: [w.bonus(p.id, 3000)] });
    assert.deepEqual(w.own(dec, p.id), { ahv: [[3000, -161], [124000, -6572], [124000, -6572]], alv: [[3000, -32], [124000, -1364], [124000, -1364]] });
    assert.deepEqual([w.problem(dec, code, p.id)?.amountMinor, w.problem(dec, code, p.id)?.blocksRelease], [13065, undefined], setting);
    // What the others are paid is not less because of it.
    const net = dec.lines.filter((l) => l.employeeId === paid.id && l.origin !== 'employer').reduce((n, l) => n + l.amountMinor, 0);
    assert.deepEqual([dec.sums.netToPayMinor, dec.sums.owedByEmployeesMinor], [net, 13065]);
  }
});

test('US-Q04.54: in a private household and in culture the first franc pays, but for the young at home up to 750', (t) => {
  for (const [key, young, adult] of [['payroll.household_employer', false, true], ['payroll.culture_employer', true, true]]) {
    const w = book(t);
    w.setting(key, 'on');
    const [y, a] = ['2004-02-02', ADULT].map((birthDate) => w.hire({ startsOn: '2027-12-01', amountMinor: 70000, birthDate }));
    const dec = w.month('2027-12');
    assert.deepEqual([w.social(dec, y.id).length > 0, w.social(dec, a.id).length > 0], [young, adult], key);
  }
});

// --- what the year holds ------------------------------------------------------------------------------------------------------------------

test('a month without its earlier ones names them, and sums of a year do not take their place', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 1500000, birthDate: ADULT });
  const march = w.month('2027-03');
  assert.deepEqual([w.problem(march, 'ytd_missing', p.id).months, w.social(march, p.id)], [['2027-01', '2027-02'], []]);
  // The settlement counts by month; a sum cannot be told apart.
  const { importId } = w.ytd('2027-02', 'employee_id;gross;ahv_base;deductions;alv_base;alv_gross', `${p.id};30000.00;30000.00;3000.00;24700.00;30000.00`);
  const again = w.calculate(march.draftId);
  const stop = w.problem(again, 'ytd_needs_months', p.id);
  assert.deepEqual([stop.importId, stop.throughMonth, stop.blocksRelease, w.social(again, p.id)], [importId, '2027-02', true, []]);
});

// --- the release -------------------------------------------------------------------------------------------------------------------------------

test('a person whose contributions are open keeps the run from being released, and can be left out', (t) => {
  const w = book(t, { live: true });
  const known = w.hire({ startsOn: '2027-12-01', amountMinor: 500000, birthDate: ADULT });
  const unknown = w.hire({ startsOn: '2027-12-01', amountMinor: 500000, birthDate: null });
  const dec = w.month('2027-12');
  assert.equal(w.problem(dec, 'birth_date_missing', unknown.id).blocksRelease, true);
  w.review(dec.draftId);
  const refused = w.refusal('payroll_run_release', { draftId: dec.draftId });
  assert.deepEqual([refused.error, refused.open.map((o) => [o.code, o.employeeId])], ['contributions_incomplete', [['birth_date_missing', unknown.id]]]);
  w.calculate(dec.draftId, { leaveOut: [unknown.id] });
  w.review(dec.draftId);
  assert.equal(w.call('payroll_run_release', { draftId: dec.draftId }).ok, true);
  assert.equal(w.own(w.read('payroll_run_get', { draftId: dec.draftId }), known.id).ahv[0][1], -26500);
});

test('a month is released after the earlier ones it counts on, never on a draft', (t) => {
  const w = book(t, { live: true });
  w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT });
  const nov = w.month('2027-11');
  const dec = w.month('2027-12');
  w.review(dec.draftId);
  const refused = w.refusal('payroll_run_release', { draftId: dec.draftId });
  assert.deepEqual([refused.error, refused.months], ['earlier_month_open', ['2027-11']]);
  w.review(nov.draftId);
  w.call('payroll_run_release', { draftId: nov.draftId });
  assert.equal(w.call('payroll_run_release', { draftId: dec.draftId }).ok, true);
});

test('a corrected month settles with its own contributions, computed by the choices it was made with', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT });
  const nov = w.month('2027-11');
  w.review(nov.draftId);
  const { runId } = w.call('payroll_run_release', { draftId: nov.draftId });
  w.setting('payroll.household_employer', 'on');
  w.payOut('2027-11', [{ employeeId: p.id, netMinor: 468000 }], '2027-12-20');
  w.raise(p.id, 520000);
  const fix = w.call('payroll_run_correct', { runId, reason: 'Lohn war falsch' });
  const got = w.read('payroll_run_get', { draftId: fix.draftId });
  const net = (kind) => got.lines.filter((l) => l.origin === 'deduction' && l.code === kind).reduce((n, l) => n + l.amountMinor, 0);
  assert.deepEqual([net('ahv'), net('alv')], [-1060, -220]);
  assert.equal(got.used.contributions.household, false);
});

test('a correction of an earlier month settles the later ones at once and names them', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-10-01', amountMinor: 500000, birthDate: ADULT });
  const months = ['2027-10', '2027-11'].map((m, i) => {
    const run = w.month(m, i === 0 ? {} : { entries: [w.bonus(p.id, 2000000)] });
    w.review(run.draftId);
    return { ...run, ...w.call('payroll_run_release', { draftId: run.draftId }) };
  });
  // 60 days have a ceiling of 24'700.00: November had the 19'700.00 October left.
  assert.deepEqual(w.own(months[1], p.id).alv, [[1970000, -21670]]);
  w.payOut('2027-10', [{ employeeId: p.id, netMinor: 468000 }], '2027-12-20');
  w.raise(p.id, 520000);
  const fix = w.call('payroll_run_correct', { runId: months[0].runId, reason: 'Lohn war falsch' });
  const got = w.read('payroll_run_get', { draftId: fix.draftId });
  // 200.00 more in October: 200.00 more of ALV wage there, 200.00 less in November.
  assert.deepEqual([w.own(got, p.id).alv, w.own(got, p.id).ahv], [[[20000, -220], [-20000, 220]], [[20000, -1060]]]);
  assert.deepEqual(w.problem(got, 'earlier_months_settled', p.id)?.months, ['2027-11']);
});

// --- US-Q04.53: paid later than earned ------------------------------------------------------------------------------------------------

test('US-Q04.53: a payment for earlier work counts for the months it was earned in', (t) => {
  const w = book(t);
  // Turned 17 in 2026, so liable from January 2027: 4 of 12 months of the payment were earned since.
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: null, birthDate: '2009-08-15' });
  for (const m of ['2027-01', '2027-02', '2027-03']) w.month(m, { entries: [w.bonus(p.id, 100000)] });
  const april = w.month('2027-04', { entries: [w.bonus(p.id, 120000, { workFrom: '2026-05', workTo: '2027-04' })] });
  assert.deepEqual(w.own(april, p.id), { ahv: [[40000, -2120]], alv: [[40000, -440]] });
  assert.deepEqual(april.lines.filter((l) => l.origin === 'entry').map((l) => [l.workFrom, l.workTo]), [['2026-05', '2027-04']]);
});

test('US-Q04.53: the Sonderregelung asks for its four facts and then uses the rates of the work year', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2026-01-01', amountMinor: null, birthDate: ADULT });
  const draftId = w.draft('2027-01');
  const facts = { requestedOn: '2027-01-15', beforeInsuredEvent: true, contributionsMinor: 20000, officeReference: 'Verfügung 7' };
  const entry = (workYear, more = {}) => ({ draftId, entries: [w.bonus(p.id, 200000, { workFrom: '2026-10', workTo: '2026-12', workYear, ...more })] });
  const why = (input) => { const r = w.refusal('payroll_run_calculate', input); return [r.error, r.field ?? r.key]; };
  const field = 'entries[0].workYear';
  assert.deepEqual([
    why(entry({ ...facts, beforeInsuredEvent: false })), why(entry({ ...facts, officeReference: ' ' })), why(entry({ ...facts, contributionsMinor: 53000 })),
    why(entry(facts, { workFrom: '2026-10', workTo: '2027-01' })), why(entry({ ...facts, requestedOn: '2028-01-01' })), why(entry(facts, { workFrom: undefined, workTo: undefined })),
  ], [
    ['sonderregelung_not_applicable', field], ['sonderregelung_not_applicable', field], ['sonderregelung_not_applicable', field],
    ['sonderregelung_not_applicable', field], ['invalid_input', `${field}.requestedOn`], ['invalid_input', 'entries[0].workFrom'],
  ]);
  const jan = w.calculate(draftId, { entries: entry(facts).entries });
  assert.deepEqual(w.social(jan, p.id).slice(0, 2), [['ahv:2026', 'deduction', 200000, '5.3', -10600], ['alv:2026', 'deduction', 200000, '1.1', -2200]]);
  // The same payment by somebody who began on 16 December: 15 days have a ceiling of 6'175.00, 1'887.00 may be used up already.
  const short = w.hire({ startsOn: '2026-12-16', amountMinor: null, birthDate: ADULT });
  const paid = (amountMinor) => w.calculate(draftId, { entries: [w.bonus(short.id, amountMinor, { workFrom: '2026-12', workTo: '2026-12', workYear: facts })] });
  assert.deepEqual([w.problem(paid(428200), 'late_pay_ceiling_open', short.id), w.problem(paid(428300), 'late_pay_ceiling_open', short.id)?.blocksRelease], [undefined, true]);
  const jan2 = w.calculate(draftId, { entries: entry(facts).entries });
  assert.equal(jan2.lines.length, jan.lines.length);
  // It is in no sum of 2027: the next month starts at zero.
  assert.deepEqual(w.social(w.month('2027-02', { entries: [w.bonus(p.id, 100000)] }), p.id), []);
});

// --- what stays as it was -------------------------------------------------------------------------------------------------------------------

test('the same month is the same calculation, and a later value or choice changes no calculated run', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-12-01', amountMinor: 500000, birthDate: ADULT });
  const { draftId } = w.month('2027-12');
  const [a, b] = [w.calculate(draftId), w.calculate(draftId)];
  assert.deepEqual(a.lines, b.lines);
  w.call('payroll_statutory_set', { key: 'eo.rate_total_pct', year: 2027, value: '0.7', note: 'Beispielwert' });
  const read = w.read('payroll_run_get', { draftId });
  assert.deepEqual([w.own(read, p.id).ahv, w.codes(read.flags).includes('run_inputs_changed')], [[[500000, -26500]], true]);
  assert.deepEqual(w.own(w.calculate(draftId), p.id).ahv, [[500000, -27000]]);
});

// --- the year is settled in its last month, whoever is paid in it -------------------------------------------------------------------

test('US-Q04.47: somebody without a wage in the last month of the year is settled in it all the same', (t) => {
  const w = book(t, { live: true });
  const other = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const hire = (more) => { const p = w.hire({ startsOn: '2027-01-01', birthDate: ADULT, sex: 'm', ...more }); w.pay({ employeeId: p.id, replaces: w.get(p.id, '2027-02-28').employments[0].personPayId, validTo: '2027-02-28', reason: 'Pensum endet' }); return p; };
  // 10'000.00 in two months and 100'000.00 more in February: 120'000.00 under a ceiling of 148'200.00 for the year.
  const high = hire({ amountMinor: 1000000 });
  // A pensioner: 12'000.00 in two months, 16'800.00 free over the year.
  const pensioner = hire({ amountMinor: 600000, birthDate: '1960-02-02' });
  const wages = { [high.id]: 0, [pensioner.id]: 0 };
  for (let m = 1; m <= 12; m += 1) {
    const answer = w.month(`2027-${String(m).padStart(2, '0')}`, m === 2 ? { entries: [w.bonus(high.id, 10000000)] } : {});
    wages[high.id] += w.own(answer, high.id).alv.reduce((n, [wage]) => n + wage, 0);
    wages[pensioner.id] += w.own(answer, pensioner.id).ahv.reduce((n, [wage]) => n + wage, 0);
    if (m === 11) assert.deepEqual(wages, { [high.id]: 2470000, [pensioner.id]: 920000 });
    if (m === 12) {
      // Left out, their year stays open, and the run says so.
      const out = w.calculate(answer.draftId, { leaveOut: [high.id, other.id] });
      assert.deepEqual(out.flags.filter((f) => f.code === 'year_not_settled').map((f) => f.employeeId), [high.id]);
      w.calculate(answer.draftId, { leaveOut: [] });
    }
    w.review(answer.draftId);
    assert.equal(w.call('payroll_run_release', { draftId: answer.draftId }).ok, true);
  }
  assert.deepEqual(wages, { [high.id]: 12000000, [pensioner.id]: 0 });
});

test('a run calculated before an earlier month changed is not released: the year would not add up', (t) => {
  const w = book(t, { live: true });
  const p = w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT });
  const nov = w.month('2027-11');
  w.review(nov.draftId);
  const { runId } = w.call('payroll_run_release', { draftId: nov.draftId });
  const dec = w.month('2027-12');
  w.review(dec.draftId);
  const again = w.call('payroll_run_create', { month: '2027-11', reopenRunId: runId }).draftId;
  // 35'000.00 in November is over its ceiling of 12'350.00, so December has room for what it had not before.
  w.calculate(again, { entries: [w.bonus(p.id, 3000000)] });
  w.review(again);
  w.call('payroll_run_release', { draftId: again });
  const refused = w.refusal('payroll_run_release', { draftId: dec.draftId });
  assert.deepEqual([refused.error, refused.people.map((x) => x.employeeId)], ['contributions_outdated', [p.id]]);
  w.calculate(dec.draftId);
  w.review(dec.draftId);
  assert.equal(w.call('payroll_run_release', { draftId: dec.draftId }).ok, true);
});

test('work outside the employment is named', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2023-05-01', amountMinor: null, birthDate: ADULT });
  const other = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const late = w.month('2027-01', { entries: [w.bonus(p.id, 100000, { workFrom: '2023-03', workTo: '2023-04' })] });
  assert.deepEqual([w.problem(late, 'late_pay_not_employed', p.id)?.from, w.own(late, other.id).ahv], ['2023-03', [[500000, -26500]]]);
});

// --- a year within the small-wage limit -------------------------------------------------------------------------------------------

{
  test('US-Q04.54: taken on 300.00 a month agreed, and the year ends at 900.00: it goes back', (t) => {
    const w = book(t);
    const other = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 30000, birthDate: ADULT });
    w.month('2027-01');
    w.month('2027-02');
    w.pay({ employeeId: p.id, replaces: w.get(p.id, '2027-03-31').employments[0].personPayId, validTo: '2027-03-31', reason: 'Pensum endet' });
    let last;
    for (let m = 3; m <= 12; m += 1) last = w.month(`2027-${String(m).padStart(2, '0')}`);
    const ahv = w.own(last, p.id).ahv.reduce((n, [, amount]) => n + amount, 0);
    // Three times 15.90 of AHV/IV/EO were taken; a deduction given back is above zero.
    assert.deepEqual([ahv, w.problem(last, 'small_wage_charged', p.id)], [4770, undefined]);
    assert.equal(w.own(last, other.id).ahv[0][0], 500000);
  });
}

// --- the edges and the stops: each of these fails when its rule is taken out ------------------------------------------------------

const charged = (w, answer, id, kind = 'ahv') => w.own(answer, id)[kind].reduce((n, [wage]) => n + wage, 0);

test('a year of exactly 2’500.00 is within the limit, one of 2’500.05 is not', (t) => {
  for (const rule of ['agreed_year', 'when_crossed']) {
    for (const [extra, both] of [[0, 0], [5, 250005]]) {
      const w = book(t);
      w.setting('payroll.small_wage_rule', rule);
      const p = w.hire({ startsOn: '2027-11-01', amountMinor: 125000, birthDate: ADULT });
      const nov = w.month('2027-11');
      const dec = w.month('2027-12', extra === 0 ? {} : { entries: [w.bonus(p.id, extra)] });
      assert.deepEqual([charged(w, nov, p.id), charged(w, dec, p.id)], [0, both], `${rule} ${extra}`);
    }
  }
});

test('small wages caught up at the end of the year: the month over the limit pays for itself, the last one for the rest', (t) => {
  const w = book(t);
  w.setting('payroll.small_wage_rule', 'when_crossed');
  w.setting('payroll.small_wage_catchup', 'year_end');
  const p = w.hire({ startsOn: '2027-06-01', amountMinor: 50000, birthDate: ADULT });
  const months = ['06', '07', '08', '09', '10', '11', '12'].map((m) => charged(w, w.month(`2027-${m}`), p.id));
  assert.deepEqual(months, [0, 0, 0, 0, 0, 50000, 300000]);
});

test('a wage charged since its first month stays charged when less is paid later, until the year is settled', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-10-01', amountMinor: 90000, birthDate: ADULT });
  const oct = charged(w, w.month('2027-10'), p.id);
  w.pay({ employeeId: p.id, kind: 'basis', basis: 'monthly', amountMinor: 10000, validFrom: '2027-11-01' });
  // 1'100.00 in the year, nobody asked: December gives the 1'000.00 of October and November back.
  assert.deepEqual([oct, charged(w, w.month('2027-11'), p.id), charged(w, w.month('2027-12'), p.id)], [90000, 10000, -100000]);
});

test('by month, the ALV is settled in the month of the reference age', (t) => {
  const w = book(t);
  w.setting('payroll.alv_ceiling_method', 'monthly');
  const p = w.hire({ startsOn: '2027-04-01', amountMinor: 500000, birthDate: '1962-05-15', sex: 'm' });
  const april = w.month('2027-04');
  const may = w.month('2027-05', { entries: [w.bonus(p.id, 1500000)] });
  // 25'000.00 in 60 insurance days: 24'700.00 at most, 5'000.00 were charged in April.
  assert.deepEqual([charged(w, april, p.id, 'alv'), charged(w, may, p.id, 'alv')], [500000, 1970000]);
});

test('a later payment for a year the book cannot place stops instead of guessing a Freibetrag or a ceiling', (t) => {
  const w = book(t);
  // Reached 65 in May 2026: the ALV of 2027 has no day for them.
  const p = w.hire({ startsOn: '2020-01-01', amountMinor: 300000, birthDate: '1961-05-05', sex: 'm' });
  const draftId = w.draft('2027-01');
  const stop = (workFrom, workTo) => {
    const answer = w.calculate(draftId, { entries: [w.bonus(p.id, 200000, { workFrom, workTo })] });
    return [w.social(answer, p.id).length, answer.flags.filter((f) => f.employeeId === p.id && f.blocksRelease).map((f) => f.code)];
  };
  assert.deepEqual([stop('2026-03', '2026-04'), stop('2026-07', '2026-08')], [[0, ['late_pay_ceiling_open']], [0, ['late_pay_allowance_open']]]);
});

test('family: board is free until the year of the 20th birthday, the money wage is not', (t) => {
  const w = book(t);
  const [young, grown] = ['2008-03-01', '2006-03-01'].map((birthDate) => {
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 300000, birthDate });
    w.pay({ employeeId: p.id, kind: 'family_member', value: true, validFrom: '2027-01-01' });
    return p;
  });
  const jan = w.month('2027-01', { entries: [young, grown].map((p) => w.bonus(p.id, 50000, { wagetypeNumber: '1510' })) });
  assert.deepEqual([charged(w, jan, young.id), charged(w, jan, grown.id)], [300000, 350000]);
});

test('household: free up to 750.00 until the end of the year of the 25th birthday', (t) => {
  const w = book(t);
  w.setting('payroll.household_employer', 'on');
  const [last, after] = ['2002-12-31', '2001-01-01'].map((birthDate) => w.hire({ startsOn: '2027-12-01', amountMinor: 70000, birthDate }));
  const dec = w.month('2027-12');
  assert.deepEqual([charged(w, dec, last.id), charged(w, dec, after.id)], [0, 70000]);
});

test('a rate under a code is the one of the person’s code, and a rate by sex is named, not guessed', (t) => {
  const w = book(t);
  const [p, q] = [1, 2].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT, sex: 'f' }));
  w.contract('ausgleichskasse', 'Kasse Muster', [{ part: 'admin', employerPct: '3' }]);
  const fund = w.contract('fak', 'FAK Muster', [{ part: 'fak', employerPct: '1.5' }, { part: 'fak', code: 'B', employerPct: '2' }]);
  w.call('payroll_insurer_set', { record: 'link', contractId: fund, employeeId: q.id, code: 'B', validFrom: '2027-01-01' });
  const jan = w.month('2027-01');
  const own = (id) => w.social(jan, id).filter(([code]) => code.startsWith('fak')).map(([, , , pct]) => pct);
  assert.deepEqual([own(p.id), own(q.id)], [['1.5'], ['2']]);
  const other = book(t);
  const r = other.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT, sex: 'f' });
  other.contract('fak', 'FAK Muster', [{ part: 'fak', sex: 'f', employerPct: '1.5' }]);
  assert.equal(other.problem(other.month('2027-01'), 'insurer_rate_not_computed', r.id)?.blocksRelease, true);
});

test('an earlier month without its contributions stops the person', (t) => {
  const w = book(t);
  const late = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: null });
  const jan = w.month('2027-01');
  assert.notEqual(w.problem(jan, 'birth_date_missing', late.id), undefined);
  must(w.fx, 'payroll_profile_set', { employeeId: late.id, profile: { birthDate: ADULT }, idempotencyKey: key() });
  const feb = w.month('2027-02');
  assert.deepEqual([w.problem(feb, 'earlier_month_uncomputed', late.id)?.months, w.problem(feb, 'earlier_month_uncomputed', late.id)?.blocksRelease], [['2027-01'], true]);
});

// --- what goes back is what was taken ------------------------------------------------------------------------------------------------

const until = (w, id, day) => w.pay({ employeeId: id, replaces: w.get(id, day).employments[0].personPayId, validTo: day });
/** The sums of a person's contribution lines over months, by code and side: [wage, amount]. */
const sums = (w, id, from, to, entries = {}) => {
  const out = {};
  for (let m = from; m <= to; m += 1) {
    const answer = w.month(`2027-${String(m).padStart(2, '0')}`, entries[m] === undefined ? {} : { entries: [w.bonus(id, entries[m])] });
    for (const [code, side, wage, , amount] of w.social(answer, id)) out[`${code} ${side}`] = [(out[`${code} ${side}`]?.[0] ?? 0) + wage, (out[`${code} ${side}`]?.[1] ?? 0) + amount];
  }
  return out;
};
/** Fund A to 30.06. at 1.5 %, fund B from 01.07. at 2.5 %, one office with 3 % of the contributions. */
const twoFunds = (w) => {
  const a = w.contract('fak', 'FAK Eins', [{ part: 'fak', employerPct: '1.5' }], { validTo: '2027-06-30' });
  const b = w.contract('fak', 'FAK Zwei', [{ part: 'fak', employerPct: '2.5' }], { validFrom: '2027-07-01' });
  return { a, b, office: w.contract('ausgleichskasse', 'Kasse Muster', [{ part: 'admin', employerPct: '3' }]) };
};

test('a small year gives back what was taken, to the Rappen and from the fund that took it', (t) => {
  // 227.00 a month: the contributions of nine months rounded one by one are not the contributions of their sum.
  for (const [amountMinor, end] of [[30000, '2027-03-31'], [22700, '2027-09-30']]) {
    const w = book(t);
    twoFunds(w);
    w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    const p = w.hire({ startsOn: '2027-01-01', amountMinor, birthDate: ADULT });
    until(w, p.id, end);
    const year = sums(w, p.id, 1, 12);
    assert.equal(Object.keys(year).some((k) => k.startsWith('fak')) && Object.keys(year).some((k) => k.startsWith('alv')), true);
    for (const [code, both] of Object.entries(year)) assert.deepEqual(both, [0, 0], `${amountMinor} ${code}`);
  }
});

test('a pensioner whose year ends under the Freibetrag: the last fund gives back first, never more than it took', (t) => {
  const w = book(t);
  const { a, b } = twoFunds(w);
  w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  // Eight months of 2'200.00 are 17'600.00, 16'800.00 of it free: 800.00 stay charged. 800.00 a month were.
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 220000, birthDate: '1960-02-02', sex: 'm' });
  until(w, p.id, '2027-08-31');
  const year = sums(w, p.id, 1, 12);
  assert.deepEqual([year['ahv deduction'], year[`fak:${a} employer`], year[`fak:${b} employer`]], [[80000, -4240], [80000, 1200], [0, 0]]);
});

test('a pensioner whose whole year is free gets back every Rappen, and the company its share, its fund and its office', (t) => {
  const w = book(t);
  twoFunds(w);
  w.hire({ startsOn: '2027-07-01', amountMinor: 500000, birthDate: ADULT });
  // Twice 827.00 above the 1'400.00: 43.85 and 43.85 taken, 87.65 on the sum.
  const p = w.hire({ startsOn: '2027-07-01', amountMinor: 222700, birthDate: '1960-02-02', sex: 'm' });
  until(w, p.id, '2027-08-31');
  const year = sums(w, p.id, 7, 12);
  assert.equal(Object.keys(year).length, 4);
  for (const [code, both] of Object.entries(year)) assert.deepEqual(both, [0, 0], code);
});

test('who left under the provider before TILL is not settled by TILL', (t) => {
  const w = book(t);
  w.hire({ startsOn: '2027-04-01', amountMinor: 500000, birthDate: ADULT });
  const p = w.hire({ startsOn: '2027-01-01', endsOn: '2027-02-28', amountMinor: 450000, birthDate: '1960-02-02', sex: 'm' });
  w.ytd('2027-03', 'employee_id;gross;ahv_base;deductions;alv_base;ahv_gross;ahv_gross_after;alv_gross', `${p.id};9000;4800;254.40;0;9000;9000;0`);
  const april = w.month('2027-04');
  assert.deepEqual([w.social(april, p.id), april.flags.filter((f) => f.employeeId === p.id)], [[], []]);
});

test('US-Q04.32: a request taken back in the year leaves the months it was in force charged', (t) => {
  {
    const w = book(t);
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 20000, birthDate: ADULT });
    w.pay({ employeeId: p.id, kind: 'small_wage', value: true, declaredOn: '2027-01-02', lastPaidMonth: '2026-12' });
    const first = sums(w, p.id, 1, 8);
    w.pay({ employeeId: p.id, kind: 'small_wage', value: false, declaredOn: '2027-09-01', lastPaidMonth: '2027-08' });
    assert.deepEqual([first['ahv deduction'], first['alv deduction'], sums(w, p.id, 9, 12)], [[160000, -8480], [160000, -1760], {}]);
  }
});

// --- the year adds up, whatever changed in between ---------------------------------------------------------------------------------

test('somebody who left is settled in the next month when the exit was entered late or an earlier month was corrected', (t) => {
  const w = book(t, { live: true });
  w.setting('payroll.alv_ceiling_method', 'monthly');
  w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  const alv = [];
  for (let m = 1; m <= 9; m += 1) {
    // June was released before anybody entered that it was the last month.
    if (m === 7) must(w.fx, 'hr_employee_upsert', { employee: { id: p.id, endsOn: '2027-06-30' }, idempotencyKey: key() });
    const answer = w.month(`2027-0${m}`, m === 2 ? { entries: [w.bonus(p.id, 3000000)] } : {});
    alv.push(charged(w, answer, p.id, 'alv'));
    w.review(answer.draftId);
    assert.equal(w.call('payroll_run_release', { draftId: answer.draftId }).ok, true);
  }
  // 60'000.00 in 180 days, under 74'100.00: all of it, and 22'650.00 of February were above the month's 12'350.00.
  assert.deepEqual(alv, [500000, 1235000, 500000, 500000, 500000, 500000, 2265000, 0, 0]);
});

test('a release after an earlier month changed is refused for whoever came into the year, left it, or was left out', (t) => {
  for (const [name, before, after, leftOut] of [['came', 0, 3000000, false], ['left', 3000000, 0, false], ['left out', 0, 3000000, true]]) {
    const w = book(t, { live: true });
    w.setting('payroll.alv_ceiling_method', 'monthly');
    w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT });
    const p = w.hire({ startsOn: '2027-11-01', amountMinor: null, birthDate: ADULT });
    const entries = (amount) => (amount === 0 ? [] : [w.bonus(p.id, amount)]);
    const nov = w.month('2027-11', { entries: entries(before) });
    w.review(nov.draftId);
    const { runId } = w.call('payroll_run_release', { draftId: nov.draftId });
    const dec = w.month('2027-12', leftOut ? { leaveOut: [p.id] } : {});
    w.review(dec.draftId);
    const again = w.call('payroll_run_create', { month: '2027-11', reopenRunId: runId }).draftId;
    w.calculate(again, { entries: entries(after) });
    w.review(again);
    w.call('payroll_run_release', { draftId: again });
    const refused = w.refusal('payroll_run_release', { draftId: dec.draftId });
    assert.deepEqual([refused.error, refused.people.map((x) => x.employeeId)], ['contributions_outdated', [p.id]], name);
    w.calculate(dec.draftId);
    w.review(dec.draftId);
    assert.equal(w.call('payroll_run_release', { draftId: dec.draftId }).ok, true, name);
  }
});

test('a start date moved past months that were paid stops the person: how much of the year counts is not guessed', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 50000, birthDate: ADULT });
  w.month('2027-01');
  w.month('2027-02');
  must(w.fx, 'hr_employee_upsert', { employee: { id: p.id, startsOn: '2027-03-01' }, idempotencyKey: key() });
  const stop = w.problem(w.month('2027-03'), 'earlier_employment', p.id);
  assert.deepEqual([stop?.known, stop?.waiting, stop?.blocksRelease], [[{ startsOn: '2027-01-01', endsOn: null }], [{ startsOn: '2027-03-01', endsOn: null }], true]);
  // «The first date stood wrong»: then two months hold a wage before the first day of work, and that is the same question.
  must(w.fx, 'hr_employments_set', { employeeId: p.id, employments: [{ startsOn: '2027-03-01', endsOn: null }], changes: ['2027-01-01'], entriesSeen: 2, idempotencyKey: key() });
  assert.deepEqual(w.problem(w.calculate(w.read('list_payroll_runs', { month: '2027-03' }).runs[0].draftId), 'earlier_employment', p.id)?.months, ['2027-01', '2027-02']);
});

test('US-Q04.53: payments of one work year share its ceiling, which ends with the employment and the reference age', (t) => {
  const w = book(t);
  const draftId = w.draft('2027-01');
  const pay = (p, ...list) => w.calculate(draftId, { entries: list.map(([amountMinor, contributionsMinor, month = '2026-12']) => w.bonus(p.id, amountMinor, { workFrom: month, workTo: month, workYear: { requestedOn: '2027-01-15', beforeInsuredEvent: true, contributionsMinor, officeReference: 'Verfügung 7' } })) });
  const open = (p, ...list) => w.problem(pay(p, ...list), 'late_pay_ceiling_open', p.id) !== undefined;
  // Since 16.12.2026: 15 days, 6'175.00, less 5.66 (0.60 of contributions may be lost in rounding), so 6'169.34.
  const short = w.hire({ startsOn: '2026-12-16', amountMinor: null, birthDate: ADULT });
  assert.deepEqual([open(short, [300000, 0], [316900, 0]), open(short, [300000, 0], [317000, 0])], [false, true]);
  // The higher statement counts, whichever comes first: 200.00 leave 4'282.54.
  assert.deepEqual([open(short, [300000, 0], [130000, 20000]), open(short, [300000, 20000], [130000, 0])], [true, true]);
  // Reached 65 in January 2026: 30 days, 12'350.00 less 5.66.
  const pensioner = w.hire({ startsOn: '2020-01-01', amountMinor: null, birthDate: '1961-01-05', sex: 'm' });
  assert.deepEqual([open(pensioner, [1234000, 0, '2026-01']), open(pensioner, [1235000, 0, '2026-01'])], [false, true]);
});
