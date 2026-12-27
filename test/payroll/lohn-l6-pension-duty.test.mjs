// @ts-nocheck
// Lohn L6, US-Q04.51: who belongs in a pension fund (BVG Art. 2, 7, 10; BVV 2 Art. 1j, 1k, 3), through the REST door, and
// against an oracle of its own for random people. The threshold of 2027 is 23'040.00. The rules: docs/planning/lane-rulings/lohn-l6/pension-duty.md.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, fund and plan is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';

import { expectedWage, paidIn, pensionQuestions } from '../../dist/core/payroll/inhouse/pensionDuty.js';
import { key, must, rest } from './lohn-l4-run-support.mjs';
import { BOARD, book, COMMISSION, RATES, upTo } from './lohn-l6-pension-support.mjs';


test('BVG Art. 2 Abs. 2: a part of a year counts as a whole one, for commission, hours and a 13th salary', (t) => {
  for (const contract of [true, false]) {
    const w = book(t);
    if (contract) w.contract();
    const late = { startsOn: '2027-09-01' };
    const [mixed, sells, hours, thirteenth, little] = [w.person(80000, late), w.person(null, late), w.person(3000, { ...late, basis: 'hourly' }), w.person(180000, late), w.person(170000, late)];
    const said = w.year(upTo(12, 9), (m) => [[mixed, 300000], [sells, 500000], [hours, 500000], ...(m === '12' ? [[thirteenth, 60000], [little, 56667]] : [])]);
    if (!contract) {
      assert.deepEqual(upTo(12, 9).map((m) => said[m].flags.some((f) => f.code === 'insurer_missing' && f.kind === 'bvg')), [false, false, true, true]);
      continue;
    }
    // Asked once 90 days are reached, or in December: 45'600.00, 60'000.00, 60'000.00, and 7'800.00 in four months is 23'400.00.
    assert.deepEqual([mixed, sells, hours, thirteenth, little].map((id) => w.said(said, 'bvg_plan_check', id)), [['11', '12'], ['11', '12'], ['11', '12'], ['12'], []]);
    assert.deepEqual([mixed, sells, hours, thirteenth].map((id) => w.flag(said['12'], 'bvg_plan_check', id).annualMinor), [4560000, 6000000, 6000000, 2340000]);
    assert.equal(w.flag(said['12'], 'bvg_plan_check', mixed).blocksRelease, undefined);
  }
});

test('the threshold itself is not above it; a bonus early in the year is no case; an expense is no wage', (t) => {
  const w = book(t);
  w.contract();
  // 1'900.00 a month is 22'800.00.
  const [at, over, bonus, spends] = [w.person(190000), w.person(190000), w.person(170000), w.person(190000)];
  // 1'920.00 fixed is the threshold itself: no stop without a plan, and nothing to show.
  const exact = w.person(192000);
  const said = w.year(upTo(12), (m) => [...(m === '01' ? [[bonus, 50000]] : []), ...(m === '12' ? [[at, 24000], [over, 24001], [spends, 300000, '3610']] : [])]);
  assert.deepEqual([at, over, bonus, spends, exact].map((id) => w.said(said, 'bvg_plan_check', id)), [[], ['12'], [], [], []]);
});

test('BVG Art. 7 Abs. 2: the wage is that of the AHV, also board that no fund insures', (t) => {
  const w = book(t);
  const c = w.contract();
  const [none, fund] = [w.person(150000), w.person(150000)];
  w.plan(fund, c);
  for (const employeeId of [none, fund]) w.pay({ employeeId, kind: 'recurring', direction: 'addition', label: 'Kost und Logis', amountMinor: 99000, wagetypeNumber: BOARD, validFrom: '2027-01-01' });
  const said = w.year(upTo(3));
  assert.deepEqual([none, fund].map((id) => [w.bvg(said['01'], id), w.bvg(said['03'], id), w.flag(said['03'], 'bvg_plan_check', id).annualMinor]), [[['bvg_plan_check'], ['bvg_plan_check'], 2988000], [['bvg_plan_check'], ['bvg_plan_check'], 2988000]]);
});

test('with a plan the wage of the year is asked for where the fixed pay stays below the threshold', (t) => {
  const w = book(t);
  const c = w.contract();
  const [sells, small, told] = [w.person(80000), w.person(80000), w.person(80000)];
  for (const id of [sells, small]) w.plan(id, c);
  w.plan(told, c, { insuredYearMinor: 1872000 });
  const said = w.year(upTo(3), () => [[sells, 300000], [told, 300000]]);
  assert.deepEqual([sells, small, told].map((id) => w.bvg(said['03'], id)), [['bvg_plan_check'], ['bvg_below_threshold'], []]);
  // A fund holds: «not insured» is no answer on offer.
  assert.equal(w.flag(said['03'], 'bvg_plan_check', sells).answerFrom, undefined);
  // 18'720.00 a year, 6 %: 93.60 a month.
  assert.deepEqual([sells, told].map((id) => w.own(said['03'], id)), [0, 9360]);
});

test('whoever leaves is asked about in the month of the exit, and for commission paid after it', (t) => {
  const w = book(t);
  w.contract();
  const [quick, after] = [w.person(80000, { endsOn: '2027-02-28' }), w.person(null, { endsOn: '2027-02-28' })];
  w.person(100000);
  const said = w.year(upTo(4), (m) => [...(m <= '02' ? [[quick, 300000]] : []), ...(m === '04' ? [[after, 3000000]] : [])]);
  assert.deepEqual([w.said(said, 'bvg_plan_check', quick)[0], w.said(said, 'bvg_plan_check', after)], ['02', ['04']]);
  // 30'000.00 for 60 days.
  assert.equal(w.flag(said['04'], 'bvg_plan_check', after).annualMinor, 18000000);
});

test('«not insured» silences nothing: every run shows the wage, the days and that it was stated', (t) => {
  const w = book(t);
  const c = w.contract();
  const [above, below, early] = [w.person(600000, { startsOn: '2027-02-10' }), w.person(100000, { startsOn: '2027-02-10' }), w.person(600000, { startsOn: '2027-03-01' })];
  for (const id of [above, below]) w.stated(id, '2027-02-10');
  // Said before the first day: it counts from the first day.
  w.stated(early);
  const said = w.year(upTo(6, 2));
  assert.deepEqual([above, below, early].map((id) => w.said(said, 'bvg_plan_check', id)), [upTo(6, 2), [], upTo(6, 3)]);
  const { name, employeeId, ...flag } = w.flag(said['06'], 'bvg_plan_check', above);
  assert.deepEqual(flag, { code: 'bvg_plan_check', annualMinor: 7200000, thresholdMinor: 2304000, days: [{ from: '2027-02-10', to: '2027-06-30' }], from: '2027-02-10', stated: true });
  // Said again, it is still shown; a fund from the first day ends it.
  w.stated(above, '2027-05-01');
  const { draftId } = w.month('2027-07');
  assert.equal(w.flag(w.calculate(draftId), 'bvg_plan_check', above).stated, true);
  w.plan(above, c, { validFrom: '2027-05-01' });
  const july = w.calculate(draftId);
  assert.deepEqual([w.flag(july, 'bvg_plan_check', above).days, w.flag(july, 'bvg_plan_check', above).annualMinor], [[{ from: '2027-02-10', to: '2027-04-30' }], 7200000]);
});

test('BVG Art. 10 Abs. 2 and 8 Abs. 3: who falls below the threshold is no longer insured, and the run asks whether for a time', (t) => {
  for (const choice of ['from_change', 'next_january']) {
    const w = book(t);
    w.setting('payroll.bvg_wage_change', choice);
    const c = w.contract();
    const p = w.person(200000);
    w.plan(p, c);
    w.basis(p, 160000, '2027-02-01');
    const said = w.year(upTo(2));
    // 24'000.00 less 26'880.00: the smallest insured wage, 3'840.00; 6 % a twelfth, each line to 5 Rappen.
    assert.deepEqual([w.own(said['01'], p), w.own(said['02'], p), w.bvg(said['02'], p)], [1920, 0, ['bvg_cover_ended']]);
  }
});

test('whether somebody is insured never waits for January: who passes the threshold in April is insured on the wage of April', (t) => {
  for (const [choice, may] of [['next_january', 22560], ['from_change', 28560]]) {
    const w = book(t);
    w.setting('payroll.bvg_wage_change', choice);
    const c = w.contract();
    const [p, none] = [w.person(190000), w.person(190000)];
    w.plan(p, c);
    for (const id of [p, none]) { w.basis(id, 600000, '2027-04-01'); w.basis(id, 700000, '2027-05-01'); }
    const first = w.year(upTo(3));
    assert.deepEqual([w.own(first['03'], p), w.bvg(first['03'], p)], [0, ['bvg_below_threshold']]);
    const april = w.month('2027-04');
    assert.deepEqual([w.own(april, p), w.flag(april, 'bvg_plan_missing', none).blocksRelease], [22560, true]);
    w.stated(none);
    w.call('payroll_run_discard', { draftId: april.draftId, reason: 'Neu' });
    const later = w.year(['04', '05']);
    assert.equal(w.own(later['05'], p), may, choice);
  }
});

test('a raise within the month counts on its day, also after the 15th', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(190000);
  w.basis(p, 600000, '2027-01-20');
  const january = w.month('2027-01');
  assert.equal(w.flag(january, 'bvg_plan_missing', p).blocksRelease, true);
  // The stop says it: no question beside it.
  assert.deepEqual(w.bvg(january, p), ['bvg_plan_missing']);
});

test('a wage above the threshold of which the fund counts too little stops the run until the insured wage is told', (t) => {
  const w = book(t);
  const [a, b] = [w.contract(), w.contract(RATES, { name: 'Kader Muster' })];
  w.call('payroll_wagetype_set', { number: COMMISSION, bvg: [b], reason: 'Nur eine Kasse' });
  const p = w.person(190000);
  w.plan(p, a);
  w.pay({ employeeId: p, kind: 'recurring', direction: 'addition', label: 'Zulage', amountMinor: 20000, wagetypeNumber: COMMISSION, validFrom: '2027-01-01' });
  const jan = w.month('2027-01');
  assert.equal(w.flag(jan, 'bvg_wage_missing', p).blocksRelease, true);
});

test('the credits of the law never stand in for a year nobody entered; a part the year before had is named', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_own_credits', 'on');
  const old = w.contract([{ part: 'risk', employeePct: '1', employerPct: '1.5' }, { part: 'coordination', basis: 'none' }], { name: 'Alte Muster', validFrom: '2025-01-01' }, 2026);
  // Two years ago does not count.
  w.call('payroll_insurer_set', { record: 'rates', contractId: old, year: 2025, rates: [{ part: 'admin', employeePct: '1', employerPct: '1' }] });
  const fresh = w.contract(null);
  const [p, q] = [w.person(600000), w.person(600000)];
  w.plan(p, old);
  w.plan(q, fresh);
  const jan = w.month('2027-01');
  assert.deepEqual([w.flag(jan, 'insurer_rates_missing', p)?.blocksRelease, w.own(jan, p), w.own(jan, q)], [true, 0, 18800]);
  w.call('payroll_insurer_set', { record: 'rates', contractId: old, year: 2027, rates: [{ part: 'risk', employeePct: '1', employerPct: '1.5' }] });
  const again = w.calculate(jan.draftId);
  // 45'120.00: 1 % and half of 10 %, a twelfth.
  assert.deepEqual([w.flag(again, 'bvg_rates_check', p).parts, w.own(again, p)], [['coordination'], 3760 + 18800]);
});

test('two buy-ins of one amount given and one standing: one is not taken', (t) => {
  const w = book(t);
  const c = w.contract();
  const [p, q] = [w.person(600000), w.person(600000)];
  for (const id of [p, q]) w.plan(id, c, { insuredYearMinor: 4800000 });
  const line = { employeeId: p, contractId: c, amountMinor: 500000 };
  const { runId } = w.release('2027-01', { buyIns: [line] });
  w.payOut('2027-01', [p, q].map((employeeId) => ({ employeeId, netMinor: 100000 })), '2027-12-20');
  w.raise(q, 610000);
  const { draftId } = w.call('payroll_run_correct', { runId, reason: 'Lohn', leaveOut: [p], buyIns: [line, line] });
  assert.equal(w.read('payroll_run_get', { draftId }).flags.filter((f) => f.code === 'bvg_buyin_not_taken').length, 1);
});

test('the months of another program count with their AHV wage', (t) => {
  const w = book(t);
  w.contract();
  const [p, q] = [w.person(190000), w.person(190000)];
  const rows = [[p, '2600.00'], [q, '1900.00']].flatMap(([id, wage]) => upTo(3).map((m) => `${id};2027-${m};${wage};0.00;${wage};${wage};${wage};${wage}`));
  w.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-03', employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(['employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base', ...rows].join('\n')).toString('base64') });
  // Three times 2'600.00 and 1'900.00 in four months: 29'100.00.
  const april = w.month('2027-04');
  assert.deepEqual([w.flag(april, 'bvg_plan_check', p).annualMinor, w.bvg(april, q)], [2910000, []]);
});

test('a return in the year: the present employment counts alone too', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(3000, { basis: 'hourly' });
  w.person(100000);
  const dates = (more) => must(w.fx, 'hr_employee_upsert', { employee: { id: p, ...more }, idempotencyKey: key() });
  dates({ endsOn: '2027-03-31' });
  dates({ startsOn: '2027-10-01', endsOn: null, employmentChange: 'new' });
  const said = w.year(upTo(12), (m) => (m <= '03' ? [[p, 30000]] : m >= '10' ? [[p, 300000]] : []));
  // 9'900.00 in 180 days would be 19'800.00; the new employment is 36'000.00.
  assert.deepEqual([w.said(said, 'bvg_plan_check', p), w.flag(said['12'], 'bvg_plan_check', p).annualMinor], [['10', '11', '12'], 3600000]);
});

test('in the month of the reference age it is asked, also before 90 days', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(80000, { birthDate: '1962-02-10', sex: 'm' });
  assert.deepEqual(w.said(w.year(upTo(4), () => [[p, 300000]]), 'bvg_plan_check', p), ['02', '03', '04']);
});

test('pay after the month of the reference age says nothing about the time before it', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(80000, { birthDate: '1962-02-10', sex: 'm' });
  assert.deepEqual(w.said(w.year(upTo(4), (m) => (m < '03' ? [] : [[p, 300000]])), 'bvg_plan_check', p), []);
});

test('the wage to expect: fixed pay with what comes and goes, the average, over the year and over each employment', () => {
  const months = (from, to, ahvMinor, varyingMinor) => upTo(to, from).map((m) => ({ month: `2027-${m}`, ahvMinor, varyingMinor }));
  const OPEN = { startsOn: '2026-01-01', endsOn: null };
  const of = (paid, now, fixedMonth, employments = [OPEN], stretch = employments[employments.length - 1]) => expectedWage({ stretches: [], thresholdMinor: 2304000, paid, through: now.month, until: null, contract: true }, { ranges: [stretch], openFixedMinor: 0, fixedYearMinor: 12 * fixedMonth, due: true }, now, employments);
  const [now] = months(9, 9, 220000, 30000);
  // 1'000.00 to June, then 1'900.00 with 300.00 of commission: 22'800.00 and 900.00 in 270 days.
  assert.equal(of([...months(1, 6, 100000, 0), ...months(7, 8, 220000, 30000)], now, 190000), 2280000 + 120000);
  // The average is more where pay fell: 3'000.00 for six months, 1'000.00 for three.
  assert.equal(of([...months(1, 6, 300000, 0), ...months(7, 8, 100000, 0)], months(9, 9, 100000, 0)[0], 100000), 2800000);
  // A month that paid nothing does not thin out the average: 9'000.00 in 90 days.
  assert.equal(of([...months(1, 2, 300000, 300000), ...months(3, 8, 0, 0)], months(9, 9, 300000, 300000)[0], 0), 3600000);
  // Well paid to March, back in August for little: each by itself, 48'000.00 and 1'200.00; there is no measure over the year.
  const twice = [{ startsOn: '2027-01-01', endsOn: '2027-03-31' }, { startsOn: '2027-08-01', endsOn: null }];
  const paid = [...months(1, 3, 400000, 400000), ...months(8, 8, 10000, 0)];
  assert.deepEqual(twice.map((s) => of(paid, months(9, 9, 10000, 0)[0], s === twice[0] ? 0 : 10000, twice, s)), [4800000, 120000]);
  // Paid in June for the first one: 15'000.00 in its 90 days, and nothing of it in the second, 1'200.00.
  assert.deepEqual(twice.map((s) => of([...paid, ...months(6, 6, 300000, 300000)], months(9, 9, 10000, 0)[0], 0, twice, s)), [6000000, 120000]);
  // Late pay belongs to the one just before it, not to an earlier one: 3'000.00 in September over 60 days of July and August.
  const three = [{ startsOn: '2027-01-01', endsOn: '2027-01-31' }, { startsOn: '2027-07-01', endsOn: '2027-08-31' }];
  assert.deepEqual(three.map((s) => of(months(1, 1, 10000, 10000), months(9, 9, 300000, 300000)[0], 0, three, s)), [120000, 1800000]);
  // Two in one month: 3'000.00 of March over ten days and twenty.
  const inMarch = [{ startsOn: '2027-01-01', endsOn: '2027-03-10' }, { startsOn: '2027-03-11', endsOn: null }].map((s, i) => (i === 0 ? { ...s, endsOn: '2027-03-09' } : s));
  assert.equal(of([], months(3, 3, 290000, 290000)[0], 0, inMarch, inMarch[0]), 90000 * 360 / 9);
});

test('an exit entered after the last paid run is asked about in every run until a fund insures the days', (t) => {
  for (const contract of [true, false]) {
    const w = book(t);
    const c = contract ? w.contract() : null;
    w.person(100000);
    const people = [w.person(3000, { basis: 'hourly' }), w.person(null), w.person(80000), w.person(130000)];
    const [hours, sells, mixed] = people;
    const said = w.year(upTo(2), () => [[hours, 500000], [sells, 500000], [mixed, 300000]]);
    assert.ok(Object.values(said).every((a) => people.every((id) => w.bvg(a, id).length === 0) && !w.none(a)));
    for (const id of people) w.dates(id, { endsOn: '2027-02-28' });
    const draft = w.month('2027-03');
    w.call('payroll_run_discard', { draftId: draft.draftId, reason: 'Neu' });
    const march = w.year(['03'])['03'];
    if (!contract) {
      assert.deepEqual([w.none(draft), w.none(march)], [true, true]);
      // One flag for the book, with everybody it is about; «not insured» is shown and ends nothing.
      w.stated(hours);
      const missing = w.month('2027-04').flags.find((f) => f.code === 'insurer_missing' && f.kind === 'bvg');
      assert.deepEqual(missing.people.map((x) => [x.employeeId, x.annualMinor, x.stated, x.days]), [[hours, 6000000, true], [sells, 6000000, false], [mixed, 4560000, false]].map((x) => [...x, [{ from: '2027-01-01', to: '2027-02-28' }]]));
      continue;
    }
    assert.deepEqual(people.map((id) => w.flag(march, 'bvg_plan_check', id)?.annualMinor), [6000000, 6000000, 4560000, undefined]);
    // In no line and under no other flag; the released run says what the draft said.
    for (const id of people) {
      assert.deepEqual(march.lines.filter((l) => l.employeeId === id), []);
      assert.deepEqual(march.flags.filter((f) => f.employeeId === id), draft.flags.filter((f) => f.employeeId === id));
      assert.ok(march.flags.filter((f) => f.employeeId === id).every((f) => f.code === 'bvg_plan_check' && f.blocksRelease === undefined));
    }
    // The fund notifies the insured wage for those days: answered. «Not insured» is shown and ends nothing.
    w.plan(hours, c, { insuredYearMinor: 3312000 });
    w.stated(sells);
    const april = w.month('2027-04');
    assert.deepEqual(people.map((id) => w.flag(april, 'bvg_plan_check', id)?.stated), [undefined, true, false, undefined]);
  }
});

test('nobody left with pay: the refusal names whom the question stands for', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(null);
  w.year(upTo(2), () => [[p, 500000]]);
  w.dates(p, { endsOn: '2027-02-28' });
  const answer = JSON.stringify(rest(w.fx, 'payroll_run_calculate', { draftId: w.draft('2027-03'), idempotencyKey: key() }));
  assert.match(answer, /no_rows/);
  assert.match(answer, /pensionToAsk.*bvg_plan_check/);
});

test('paid in October and November and not in December: December asks', (t) => {
  const w = book(t);
  w.contract();
  const stays = w.person(500000, { startsOn: '2027-10-01' });
  w.stated(stays, '2027-10-01');
  const p = w.person(null, { startsOn: '2027-10-15' });
  const said = w.year(upTo(12, 10), (m) => (m < '12' ? [[p, 400000]] : []));
  assert.deepEqual([w.said(said, 'bvg_plan_check', p), w.said(said, 'person_pay_missing', p)], [['12'], ['10', '11', '12']]);
});

test('exit and return entered at once: the time that is over is asked about by itself', (t) => {
  const w = book(t);
  const c = w.contract();
  const [low, funded] = [w.person(null), w.person(null)];
  w.stated(w.person(500000));
  w.year(upTo(2), () => [[low, 500000], [funded, 500000]]);
  w.year(upTo(7, 3));
  for (const id of [low, funded]) {
    w.dates(id, { endsOn: '2027-02-28' });
    w.dates(id, { startsOn: '2027-08-01', endsOn: null, employmentChange: 'new' });
  }
  w.basis(low, 10000, '2027-08-01');
  w.basis(funded, 600000, '2027-08-01');
  w.plan(funded, c, { validFrom: '2027-08-01' });
  const said = w.year(upTo(12, 8));
  for (const id of [low, funded]) assert.deepEqual([w.said(said, 'bvg_plan_check', id), w.flag(said['12'], 'bvg_plan_check', id).annualMinor], [upTo(12, 8), 6000000]);
});

test('a break within a month makes nobody a case whose wage is the same all year', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(190000);
  w.year(['01', '02']);
  w.dates(p, { endsOn: '2027-03-10' });
  w.dates(p, { startsOn: '2027-03-12', endsOn: null, employmentChange: 'new' });
  assert.deepEqual(w.said(w.year(upTo(12, 3)), 'bvg_plan_check', p), []);
});

test('a return: each employment of the year is named with its own days', (t) => {
  const w = book(t);
  w.contract();
  w.person(100000);
  const [near, far] = Array.from({ length: 2 }, () => w.person(600000, { endsOn: '2027-02-28' }));
  for (const id of [near, far]) w.stated(id);
  const first = w.year(upTo(3));
  w.dates(near, { startsOn: '2027-04-01', endsOn: '2027-06-30', employmentChange: 'new' });
  w.dates(far, { startsOn: '2027-06-02', endsOn: null, employmentChange: 'new' });
  w.stated(far, '2027-06-02');
  const said = { ...first, ...w.year(upTo(7, 4)) };
  assert.deepEqual([near, far].map((id) => w.said(said, 'bvg_plan_check', id)), [upTo(7), ['01', '02', '03', '06', '07']]);
  // Between an exit and a return already entered nobody is «left»: those runs do not name the person (rule 4 point 4), the next ones do.
  assert.deepEqual([near, far].map((id) => w.flag(said['07'], 'bvg_plan_check', id).days), [[{ from: '2027-01-01', to: '2027-02-28' }, { from: '2027-04-01', to: '2027-06-30' }], [{ from: '2027-01-01', to: '2027-02-28' }, { from: '2027-06-02', to: '2027-07-31' }]]);
});

test('«not insured» said for a low wage: shown from the month in which the fixed pay passes the threshold', (t) => {
  const w = book(t);
  w.contract();
  const [p, same, high] = [w.person(150000), w.person(150000), w.person(300000)];
  for (const id of [p, same, high]) w.stated(id);
  w.basis(p, 600000, '2027-05-15');
  w.basis(same, 180000, '2027-05-01');
  w.stated(high, '2027-04-01');
  w.basis(high, 600000, '2027-05-01');
  const said = w.year(upTo(7));
  assert.deepEqual([p, same, high].map((id) => w.said(said, 'bvg_plan_check', id)), [['05', '06', '07'], [], upTo(7)]);
  assert.deepEqual([w.flag(said['07'], 'bvg_plan_check', p).from, w.flag(said['07'], 'bvg_plan_check', high).annualMinor], ['2027-05-15', 7200000]);
});

test('without a contract a raise of earlier months entered late is named with the person, the wage and the days', (t) => {
  const w = book(t);
  const p = w.person(190000);
  assert.ok(Object.values(w.year(upTo(3))).every((a) => !w.none(a)));
  w.basis(p, 600000, '2027-02-01');
  w.basis(p, 190000, '2027-04-01');
  const said = w.year(['04', '05']);
  assert.deepEqual(Object.values(said).map(w.none), [true, true]);
  const { people } = said['05'].flags.find((f) => f.code === 'insurer_missing' && f.kind === 'bvg');
  assert.deepEqual(people.map(({ name, ...x }) => x), [{ employeeId: p, annualMinor: 7200000, days: [{ from: '2027-02-01', to: '2027-03-31' }], from: '2027-02-01', stated: false }]);
  w.stated(p);
  assert.equal(w.none(w.month('2027-06')), true);
});

test('the day whose wage counts under next_january: not one paid by the hour, not one before the entry', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_wage_change', 'next_january');
  const c = w.contract();
  const p = w.person(3000, { basis: 'hourly' });
  // Agreed in January, begun in February for more.
  const later = w.person(400000, { startsOn: '2027-02-01' });
  w.pay({ employeeId: later, kind: 'basis', basis: 'monthly', amountMinor: 300000, validFrom: '2027-01-01', validTo: '2027-01-31' });
  w.plan(later, c);
  w.pay({ employeeId: p, kind: 'recurring', direction: 'addition', label: 'Zulage', amountMinor: 250000, wagetypeNumber: COMMISSION, validFrom: '2027-01-01', validTo: '2027-01-31' });
  w.plan(p, c, { insuredYearMinor: 1000000 });
  w.plan(p, c, { validFrom: '2027-02-01' });
  w.basis(p, 400000, '2027-02-01');
  // 48'000.00 less 26'880.00: 21'120.00, 6 % a twelfth.
  const said = w.year(['01', '02'])['02'];
  assert.deepEqual([p, later].map((id) => w.own(said, id)), [10560, 10560]);
});

test('who was insured before: with a notified wage too, not in the years before the insurance begins', (t) => {
  const w = book(t);
  const c = w.contract(RATES, { validFrom: '2026-01-01' });
  const [told, young, child] = [w.person(100000), w.person(300000, { startsOn: '2026-08-01', birthDate: '2009-05-05' }), w.person(null, { birthDate: '2010-05-05' })];
  w.plan(told, c, { insuredYearMinor: 1000000 });
  w.plan(told, c, { validFrom: '2027-02-01' });
  w.plan(young, c, { validFrom: '2026-08-01' });
  w.basis(young, 100000, '2027-01-01');
  const said = w.year(upTo(3), () => [[child, 500000]]);
  assert.deepEqual([w.bvg(said['02'], told), w.bvg(said['01'], young), w.bvg(said['03'], child)], [['bvg_cover_ended'], ['bvg_below_threshold'], []]);
});

test('«not insured»: every January, at the raise itself, and not for one bonus early in the year', (t) => {
  const w = book(t);
  w.contract(RATES, { validFrom: '2026-01-01' });
  const old = { startsOn: '2026-03-01' };
  const [january, raised, bonus] = [w.person(600000, old), w.person(150000), w.person(80000, old)];
  // Three months were over when these two were said.
  w.stated(january, '2026-07-01');
  w.stated(bonus, '2026-07-01');
  w.stated(raised, '2027-01-01');
  const first = w.year(upTo(3), () => [[bonus, 300000]]);
  assert.deepEqual([january, bonus].map((id) => w.said(first, 'bvg_plan_check', id)), [['01', '02', '03'], ['03']]);
  w.stated(raised, '2027-04-01');
  w.basis(raised, 600000, '2027-06-01');
  assert.deepEqual(w.said(w.year(upTo(7, 4)), 'bvg_plan_check', raised), ['06', '07']);
});

test('each employment is measured by itself: what came and went before a return is not added to it', (t) => {
  const w = book(t);
  w.contract();
  w.person(100000);
  const p = w.person(null, { endsOn: '2027-03-31' });
  const first = w.year(upTo(7), (m) => (m <= '03' ? [[p, 100000]] : []));
  w.dates(p, { startsOn: '2027-08-01', endsOn: null, employmentChange: 'new' });
  w.basis(p, 180000, '2027-08-01');
  // A return that is still to come is no part of it.
  w.dates(p, { endsOn: '2027-08-31' });
  w.dates(p, { startsOn: '2027-11-01', endsOn: null, employmentChange: 'new' });
  // 12'000.00 a year to March, 21'600.00 from August: neither is above, and the two are not added up.
  const said = { ...first, ...w.year(['08']) };
  assert.deepEqual(w.said(said, 'bvg_plan_check', p), []);
});

test('whoever fell below the threshold is told so; pay that comes and goes on those days is asked about beside it, also after the exit', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(100000);
  const [p, stays, plain, ended] = [w.person(200000), w.person(200000), w.person(600000), w.person(600000)];
  for (const id of [p, stays, plain, ended]) {
    w.plan(id, c, id === ended ? { validTo: '2027-01-31' } : {});
    w.basis(id, 100000, '2027-02-01');
  }
  // 1'000.00 and 3'000.00 of commission in the one month since: 48'000.00 a year on those days.
  const february = w.year(upTo(2), (m) => (m === '02' ? [[p, 300000]] : []))['02'];
  // One month is too early to ask: one bonus would make everybody a case.
  assert.deepEqual([p, plain].map((id) => w.bvg(february, id)), [['bvg_cover_ended'], ['bvg_cover_ended']]);
  w.dates(p, { endsOn: '2027-02-28' });
  const said = w.year(upTo(6, 3), (m) => (m === '03' ? [[stays, 600000]] : []));
  assert.deepEqual([p, stays].map((id) => [w.bvg(said['03'], id), w.flag(said['03'], 'bvg_plan_check', id).annualMinor]), [[['bvg_plan_check'], 4800000], [['bvg_cover_ended', 'bvg_plan_check'], 4800000]]);
  // The months in the fund are no measure for the days after it: 6'000.00 in January and 1'000.00 since is 18'333.33 over the year, and nobody is asked.
  assert.deepEqual([w.bvg(said['06'], plain), w.said(said, 'bvg_plan_check', plain)], [['bvg_cover_ended'], []]);
  // The same where the plan itself ended with January.
  assert.deepEqual([3, 4, 5, 6].map((m) => w.bvg(said[`0${m}`], ended)), [[], [], [], []]);
});

test('of several employments the greatest wage speaks, with the days of all that are above', () => {
  const stretch = (startsOn, endsOn, fixedYearMinor, more = {}) => ({ ranges: [{ startsOn, endsOn }], openFixedMinor: 0, fixedYearMinor, due: true, ...more });
  const ask = (...stretches) => pensionQuestions('2027-12', { pay: [], social: { employments: stretches.flatMap((x) => x.ranges), months: [{ month: '2027-12', pension: { covers: [], duty: { stretches, thresholdMinor: 2304000, paid: [], through: '2027-12', until: null, contract: true } } }] } }, []).map((q) => [q.code, q.annualMinor, q.from, q.days.length, q.stated]);
  const [a, b, low] = [stretch('2027-01-01', '2027-02-28', 2400000), stretch('2027-06-01', '2027-07-31', 3000000, { stated: { fixed: false, any: true } }), stretch('2027-09-01', '2027-09-30', 1200000)];
  assert.deepEqual([ask(a, b, low), ask(b, a), ask(a, low)], [[['bvg_plan_check', 3000000, '2027-01-01', 2, true]], [['bvg_plan_check', 3000000, '2027-01-01', 2, true]], [['bvg_plan_check', 2400000, '2027-01-01', 1, false]]]);
  // A fixed wage above the threshold: its days alone are named, the first of them all.
  const [first, second] = [{ ...a, openFixedMinor: 2400000, fixedRanges: [{ startsOn: '2027-01-10', endsOn: '2027-02-28' }], stated: { fixed: true, any: true } }, { ...b, openFixedMinor: 3000000, fixedRanges: b.ranges }];
  assert.deepEqual([ask(first, second), ask(second, first), ask(a, second)], [[['bvg_plan_check', 3000000, '2027-01-10', 2, true]], [['bvg_plan_check', 3000000, '2027-01-10', 2, true]], [['bvg_plan_check', 3000000, '2027-06-01', 1, false]]]);
});
test('an open day above the threshold stays asked about when a fund holds since and the pay fell below it', (t) => {
  const w = book(t);
  const c = w.contract(RATES, { validFrom: '2026-01-01' });
  const other = w.person(130000);
  // Said «not insured» last year at 6'000.00; a fund from March, 1'900.00 from 12 April: January and February are nobody's.
  const said0 = w.person(600000, { startsOn: '2026-11-16' });
  w.stated(said0, '2026-11-16');
  // 6'000.00 in the two months of an earlier program without a plan, a fund from March, 1'000.00 from June.
  const imported = w.person(600000);
  w.plan(imported, c, { validFrom: '2027-03-01' });
  w.basis(imported, 100000, '2027-06-01');
  // «Not insured», a fund from April, left at the end of June; 6'000.00 for March and April is entered in July.
  const left = w.person(180000, { startsOn: '2026-03-01', endsOn: '2027-06-30' });
  w.stated(left);
  w.plan(left, c, { validFrom: '2027-04-01' });
  const rows = [[other, '1300.00'], [said0, '6000.00'], [imported, '6000.00'], [left, '1800.00']].flatMap(([id, wage]) => upTo(2).map((m) => `${id};2027-${m};9999.00;0.00;${wage};${wage};${wage};${wage}`));
  w.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-02', employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(['employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base', ...rows].join('\n')).toString('base64') });
  w.plan(said0, c, { validFrom: '2027-03-01' });
  const spring = w.year(upTo(3, 3));
  w.basis(said0, 190000, '2027-04-12');
  const summer = w.year(upTo(6, 4));
  w.basis(left, 600000, '2027-03-01');
  w.basis(left, 180000, '2027-05-01');
  const said = { ...spring, ...summer, ...w.year(['07', '08']) };
  assert.deepEqual([said0, imported, left].map((id) => w.said(said, 'bvg_plan_check', id)), [upTo(8, 3), upTo(8, 3), ['07', '08']]);
  assert.deepEqual([said0, imported, left].map((id) => [w.flag(said['08'], 'bvg_plan_check', id).annualMinor, w.flag(said['08'], 'bvg_plan_check', id).from]), [[7200000, '2027-01-01'], [7200000, '2027-01-01'], [7200000, '2027-03-01']]);
  // The lower wage is said beside it, never in its place.
  assert.deepEqual([said0, imported].map((id) => w.bvg(said['08'], id).filter((x) => x !== 'bvg_wage_calculated')), [['bvg_cover_ended', 'bvg_plan_check'], ['bvg_cover_ended', 'bvg_plan_check']]);
});

test('a raise for last year entered after its December, in a book without a pension contract: the new year says so', (t) => {
  const w = book(t);
  w.person(100000, { startsOn: '2026-12-01' });
  const p = w.person(100000, { startsOn: '2026-12-01' });
  w.release('2026-12');
  const { draftId: january } = w.month('2027-01');
  assert.equal(w.flag(w.calculate(january), 'last_year_not_settled'), undefined);
  w.basis(p, 600000, '2026-12-10');
  w.basis(p, 100000, '2027-01-01');
  assert.deepEqual(w.flag(w.calculate(january), 'last_year_not_settled').people.map((x) => x.employeeId), [p]);
});

test('what a month paid: AHV wage without payments for an earlier year; hours and one-off lines vary', () => {
  const pay = (origin, basis, ahv = 1, more = {}) => ({ origin, basis, wagetype: { flags: { ahv } }, ...more });
  const lines = [100, 20, 3000, 400000, 50000].map((amountMinor) => ({ amountMinor }));
  assert.deepEqual(paidIn('2027-04', [pay('basis', 'monthly'), pay('basis', 'hourly'), pay('entry', null), pay('entry', null, 1, { workYear: 2025 }), pay('entry', null, 0)], lines), { month: '2027-04', ahvMinor: 3120, varyingMinor: 3020 });
});

test('who left and is settled in the run is asked about once', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const p = w.person(null);
  w.year(upTo(2), () => [[p, 500000]]);
  w.dates(p, { endsOn: '2027-02-28' });
  // Told in March for January alone: that month is settled, and February is still open.
  w.plan(p, c, { insuredYearMinor: 1000000, validTo: '2027-01-31' });
  const march = w.year(['03'])['03'];
  assert.ok(march.lines.some((l) => l.employeeId === p));
  assert.deepEqual(w.bvg(march, p), ['bvg_plan_check']);
});

test('a correction asks with the whole year behind it, as the newest run of the year did', (t) => {
  const w = book(t);
  w.contract();
  const [q, sells, back] = [w.person(130000), w.person(null), w.person(null, { endsOn: '2027-01-31' })];
  const pay = (m) => [[sells, 300000], ...(m === '01' ? [[back, 30000]] : []), ...(m >= '03' ? [[back, 250000]] : [])];
  const year = (months) => months.map((m) => w.release(`2027-${m}`, { entries: pay(m).map(([employeeId, amountMinor]) => ({ employeeId, wagetypeNumber: COMMISSION, amountMinor })) }).runId);
  const [january] = year(['01', '02']);
  w.dates(back, { startsOn: '2027-03-01', endsOn: null, employmentChange: 'new' });
  year(['03', '04']);
  w.payOut('2027-01', [{ employeeId: q, netMinor: 100000 }], '2027-12-20');
  const { draftId } = w.call('payroll_run_correct', { runId: january, reason: 'Lohn', entries: [[sells, 310000], [back, 30000]].map(([employeeId, amountMinor]) => ({ employeeId, wagetypeNumber: COMMISSION, amountMinor })) });
  const answer = w.read('payroll_run_get', { draftId });
  assert.deepEqual([sells, back].map((id) => w.bvg(answer, id)), [['bvg_plan_check'], ['bvg_plan_check']]);
});

test('a wage above the threshold on some days of the month stops the run, after the month of the reference age it does not', (t) => {
  const w = book(t);
  w.contract();
  const [days, old] = [w.person(190000), w.person(190000, { birthDate: '1962-01-10', sex: 'm' })];
  w.basis(days, 600000, '2027-02-10');
  w.basis(days, 190000, '2027-02-20');
  w.basis(old, 600000, '2027-02-01');
  w.year(['01']);
  const february = w.month('2027-02');
  assert.deepEqual([days, old].map((id) => w.flag(february, 'bvg_plan_missing', id)?.blocksRelease), [true, undefined]);
});

test('«not insured», and a raise that is over again: shown with the wage of those days', (t) => {
  const w = book(t);
  const c = w.contract();
  const [late, low, days, covered] = [100000, 100000, 150000, 100000].map((n) => w.person(n));
  for (const id of [late, low, days, covered]) w.stated(id);
  const first = w.year(upTo(4));
  // Entered in May for March and April, and in time for some days of August.
  for (const [id, amount] of [[late, 600000], [low, 300000], [covered, 600000]]) { w.basis(id, amount, '2027-03-01'); w.basis(id, 100000, '2027-05-01'); }
  w.basis(days, 600000, '2027-08-05');
  w.basis(days, 150000, '2027-08-26');
  // Those two months in the fund: said, nothing open.
  w.plan(covered, c, { validFrom: '2027-03-01', validTo: '2027-04-30', insuredYearMinor: 4512000 });
  const said = { ...first, ...w.year(upTo(9, 5)) };
  assert.deepEqual([late, low, days, covered].map((id) => w.said(said, 'bvg_plan_check', id)), [upTo(9, 5), upTo(9, 5), ['08', '09'], []]);
  assert.deepEqual([late, low, days].map((id) => w.flag(said['09'], 'bvg_plan_check', id).annualMinor), [7200000, 3600000, 7200000]);
  assert.deepEqual([late, days].map((id) => w.flag(said['09'], 'bvg_plan_check', id).from), ['2027-03-01', '2027-08-05']);
  assert.deepEqual([w.flag(said['09'], 'bvg_plan_check', late).days, w.flag(said['09'], 'bvg_plan_check', late).stated], [[{ from: '2027-03-01', to: '2027-04-30' }], true]);
  // Said again for those days, it is still shown.
  w.stated(late, '2027-03-01');
  assert.deepEqual(w.bvg(w.year(['10'])['10'], late), ['bvg_plan_check']);
});

test('fixed pay above the threshold in the months of an earlier program alone is asked about', (t) => {
  for (const contract of [true, false]) {
    const w = book(t);
    if (contract) w.contract();
    const [stays, left, fell, answered, partly] = [w.person(130000), w.person(600000, { endsOn: '2027-02-28' }), w.person(600000), w.person(600000), w.person(600000)];
    w.basis(fell, 130000, '2027-03-01');
    w.stated(answered);
    // From March it says nothing about January and February.
    if (contract) w.stated(partly, '2027-03-01'); else w.stated(partly);
    if (!contract) for (const id of [fell]) w.stated(id);
    const rows = [[stays, '1300.00'], [left, '6000.00'], [fell, '6000.00'], [answered, '6000.00'], [partly, '6000.00']].flatMap(([id, wage]) => upTo(2).map((m) => `${id};2027-${m};9999.00;0.00;${wage};${wage};${wage};${wage}`));
    w.call('payroll_ytd_import', { year: 2027, throughMonth: '2027-02', employmentsConfirmed: true, confirm: true, contentBase64: Buffer.from(['employee_id;month;gross;deductions;ahv_gross;ahv_base;alv_gross;alv_base', ...rows].join('\n')).toString('base64') });
    const march = w.month('2027-03');
    if (!contract) { assert.equal(w.none(march), true); continue; }
    assert.deepEqual([stays, left, fell, answered, partly].map((id) => w.flag(march, 'bvg_plan_check', id)?.annualMinor), [undefined, 7200000, 7200000, 7200000, 7200000]);
  }
});

test('left out of the run, somebody is still asked about; an employment that ended last year is not', (t) => {
  const w = book(t);
  w.contract(RATES, { validFrom: '2026-01-01' });
  w.person(130000);
  const [out, gone] = [w.person(null), w.person(600000, { startsOn: '2026-01-01', endsOn: '2026-12-31' })];
  w.year(upTo(2), () => [[out, 500000]]);
  w.dates(out, { endsOn: '2027-02-28' });
  const march = w.month('2027-03', { leaveOut: [out], entries: [{ employeeId: gone, wagetypeNumber: COMMISSION, amountMinor: 3000000 }] });
  assert.deepEqual([out, gone].map((id) => w.bvg(march, id)), [['bvg_plan_check'], []]);
});

test('who is insured with a fund on the fixed pay is asked nothing', (t) => {
  const w = book(t);
  const c = w.contract();
  const p = w.person(600000);
  w.plan(p, c);
  assert.deepEqual(w.bvg(w.year(upTo(4))['04'], p), ['bvg_wage_calculated']);
});

test('«not insured», then a fund: the days before the fund are asked about when a raise is entered for them', (t) => {
  const w = book(t);
  const c = w.contract();
  const [late, left] = [w.person(180000), w.person(180000)];
  for (const id of [late, left]) w.stated(id);
  const first = w.year(upTo(3));
  for (const id of [late, left]) { w.basis(id, 400000, '2027-04-01'); w.plan(id, c, { validFrom: '2027-04-01' }); }
  const then = w.year(upTo(6, 4));
  w.dates(left, { endsOn: '2027-06-30' });
  // The raise began on 1 March.
  for (const id of [late, left]) w.basis(id, 400000, '2027-03-01');
  const said = { ...first, ...then, ...w.year(['07', '08']) };
  for (const id of [late, left]) assert.deepEqual([w.said(said, 'bvg_plan_check', id), w.flag(said['08'], 'bvg_plan_check', id).annualMinor, w.flag(said['08'], 'bvg_plan_check', id).from], [['07', '08'], 4800000, '2027-03-01']);
  // The fund from March: March is insured and settled.
  w.plan(late, c, { validFrom: '2027-03-01' });
  const september = w.year(['09'])['09'];
  assert.deepEqual([w.bvg(september, late).includes('bvg_plan_check'), september.lines.some((l) => l.employeeId === late && l.code?.startsWith('bvg:') && l.from?.startsWith('2027-03'))], [false, true]);
});

test('pay that comes and goes stays asked about after «not insured» or a fund begins later', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const [zero, fund, low] = [w.person(3000, { basis: 'hourly' }), w.person(3000, { basis: 'hourly' }), w.person(180000)];
  const first = w.year(upTo(6), () => [[zero, 500000], [fund, 500000]]);
  w.stated(zero, '2027-07-01');
  w.plan(fund, c, { validFrom: '2027-07-01', insuredYearMinor: 3312000 });
  // 1'800.00 to June without a plan, then 4'000.00 with the fund: nothing was above.
  w.basis(low, 400000, '2027-07-01');
  w.plan(low, c, { validFrom: '2027-07-01' });
  const said = { ...first, ...w.year(['07', '08'], () => [[zero, 500000], [fund, 500000]]) };
  assert.deepEqual([zero, fund, low].map((id) => w.said(said, 'bvg_plan_check', id)), [upTo(8, 3), upTo(8, 3), []]);
  assert.deepEqual([zero, fund].map((id) => w.flag(said['08'], 'bvg_plan_check', id).annualMinor), [6000000, 6000000]);
  assert.deepEqual([zero, fund].map((id) => [w.flag(said['08'], 'bvg_plan_check', id).days, w.flag(said['08'], 'bvg_plan_check', id).stated]), [[[{ from: '2027-01-01', to: '2027-08-31' }], true], [[{ from: '2027-01-01', to: '2027-06-30' }], false]]);
  // «Not insured» for the whole year is shown on; the fund from January ends it.
  w.stated(zero, '2027-01-01');
  w.plan(fund, c, { validFrom: '2027-01-01', insuredYearMinor: 3312000 });
  const september = w.year(['09'], () => [[zero, 500000], [fund, 500000]])['09'];
  assert.deepEqual([zero, fund].map((id) => w.bvg(september, id).includes('bvg_plan_check')), [true, false]);
});

test('a raise for last year entered after its December: the runs of the new year say so until that December is corrected', (t) => {
  const w = book(t);
  w.contract(RATES, { validFrom: '2026-01-01' });
  const [p, same] = [w.person(100000, { startsOn: '2026-12-01' }), w.person(100000, { startsOn: '2026-12-01' })];
  for (const id of [p, same]) w.stated(id, '2026-12-01');
  // Left in November: in no line of December, and asked about there all the same.
  const gone = w.person(100000, { startsOn: '2026-11-01', endsOn: '2026-11-30' });
  w.stated(gone, '2026-11-01');
  w.release('2026-11');
  const december = w.release('2026-12');
  const { draftId: january } = w.month('2027-01');
  assert.equal(w.flag(w.calculate(january), 'last_year_not_settled'), undefined);
  w.basis(p, 600000, '2026-12-10');
  w.basis(p, 100000, '2027-01-01');
  assert.deepEqual(w.flag(w.calculate(january), 'last_year_not_settled').people.map((x) => x.employeeId), [p]);
  w.basis(gone, 600000, '2026-11-10');
  w.basis(gone, 100000, '2026-11-21');
  assert.deepEqual(w.flag(w.calculate(january), 'last_year_not_settled').people.map((x) => x.employeeId), [p, gone]);
  w.payOut('2026-12', [{ employeeId: same, netMinor: 50000 }], '2027-12-20');
  const { draftId } = w.call('payroll_run_correct', { runId: december.runId, reason: 'Lohn' });
  const corrected = w.read('payroll_run_get', { draftId });
  assert.deepEqual([w.flag(corrected, 'bvg_plan_check', p).annualMinor, w.flag(corrected, 'bvg_plan_check', p).from], [7200000, '2026-12-10']);
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  assert.equal(w.flag(w.calculate(january), 'last_year_not_settled'), undefined);
});

test('board counts in the wage that is asked about, not in what «not insured» knew; the fixed pay of the last open day counts for the wage to expect', (t) => {
  const w = book(t);
  w.contract();
  const [board, grows] = [w.person(150000), w.person(80000)];
  // 1'500.00 and board of 990.00 that no fund insures: 29'880.00 of AHV wage, 18'000.00 for a fund.
  w.pay({ employeeId: board, kind: 'recurring', direction: 'addition', label: 'Kost und Logis', amountMinor: 99000, wagetypeNumber: BOARD, validFrom: '2027-01-01' });
  w.stated(board);
  w.basis(board, 600000, '2027-02-01');
  // 800.00, then 1'800.00 from April, and 200.00 of commission a month: 21'600.00 and 2'400.00.
  w.basis(grows, 180000, '2027-04-01');
  const said = w.year(upTo(4), () => [[grows, 20000]]);
  assert.deepEqual([w.flag(said['02'], 'bvg_plan_check', board).annualMinor, w.said(said, 'bvg_plan_check', grows), w.flag(said['04'], 'bvg_plan_check', grows).annualMinor], [8388000, ['04'], 2400000]);
});

test('an old «not insured» under a fund that ends later is not silent: the days before and after the fund are named', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const p = w.person(600000);
  w.stated(p);
  w.plan(p, c, { validFrom: '2027-03-01', validTo: '2027-06-30' });
  const said = w.year(upTo(8));
  assert.deepEqual(w.said(said, 'bvg_plan_check', p), upTo(8));
  const { days, annualMinor, stated } = w.flag(said['08'], 'bvg_plan_check', p);
  assert.deepEqual([days, annualMinor, stated], [[{ from: '2027-01-01', to: '2027-02-28' }, { from: '2027-07-01', to: '2027-08-31' }], 7200000, true]);
  // The months in the fund were insured, the others not: nothing is given back.
  assert.deepEqual(upTo(8).map((m) => w.own(said[m], p) > 0), [false, false, true, true, true, true, false, false]);
});

test('an entry over months a released run insured is taken, and the next run settles them in the open', (t) => {
  // Nobody asks at the entry; the release of the run that gives the money back does (lohn-l6-pension-answer.test.mjs).
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const p = w.person(600000);
  w.plan(p, c);
  const said = w.year(upTo(6));
  const month = w.own(said['06'], p);
  assert.ok(month > 0);
  // «Not insured» naming the contract from February, then a plain one from January, as the paper check measured; the reason stays on the row.
  const first = w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', contractId: c, validFrom: '2027-02-01', reason: 'Irrtum der Kasse' });
  assert.equal(first.warnings, undefined);
  const rows = JSON.stringify(w.read('payroll_person_pay_get', { employeeId: p, asOf: '2027-03-15', history: true }));
  assert.ok(rows.includes(`"personPayId":"${first.personPayId}"`) && rows.includes('Irrtum der Kasse'));
  w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', validFrom: '2027-01-01' });
  const july = w.year(['07'], undefined, { giveBack: true })['07'];
  // July gives January to June back, names the months, and shows the days with the wage as stated: nothing insures July either.
  assert.deepEqual([w.own(july, p), w.flag(july, 'earlier_months_settled', p).months], [-6 * month, upTo(6).map((m) => `2027-${m}`)]);
  assert.deepEqual([w.flag(july, 'bvg_plan_check', p).stated, w.flag(july, 'bvg_plan_check', p).days, w.flag(july, 'bvg_plan_check', p).annualMinor], [true, [{ from: '2027-01-01', to: '2027-07-31' }], 7200000]);
});

test('«not insured» naming the contract ends the fund row that names none; a row whose fund nobody can tell stops the run', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const [hourly, open, twice] = [w.person(3000, { basis: 'hourly' }), w.person(600000), w.person(600000)];
  const notified = { employeeYearMinor: 240000, employerYearMinor: 240000 };
  w.pay({ employeeId: hourly, kind: 'bvg_plan', plan: 'K1', validFrom: '2027-01-01', ...notified });
  const row = w.pay({ employeeId: open, kind: 'bvg_plan', plan: 'K1', validFrom: '2027-01-01', ...notified }).personPayId;
  // Two rows of one day for one fund: the one entered later holds.
  w.pay({ employeeId: twice, kind: 'bvg_plan', plan: 'K1', validFrom: '2027-01-01', ...notified });
  w.plan(twice, c, { employeeYearMinor: 120000, employerYearMinor: 120000 });
  const march = w.year(upTo(3))['03'];
  assert.deepEqual([hourly, open, twice].map((id) => w.own(march, id)), [20000, 20000, 10000]);
  w.pay({ employeeId: hourly, kind: 'bvg_plan', plan: '0', contractId: c, validFrom: '2027-02-01' });
  const april = w.year(['04'], undefined, { giveBack: true })['04'];
  assert.deepEqual([w.own(april, hourly), w.flag(april, 'earlier_months_settled', hourly).months], [-40000, ['2027-02', '2027-03']]);
  // A second fund over the same time: the row that names none could mean either, so the run stops and takes nothing in silence.
  w.contract(RATES, { name: 'Zweite Muster' });
  const draftId = w.draft('2027-05');
  assert.equal(w.flag(w.calculate(draftId), 'insurer_unclear', open)?.blocksRelease, true);
  w.pay({ employeeId: open, kind: 'bvg_plan', replaces: row, contractId: c });
  const named = w.calculate(draftId);
  assert.deepEqual([w.own(named, open), w.flag(named, 'insurer_unclear', open), w.flag(named, 'earlier_months_settled', open)], [20000, undefined, undefined]);
});

test('without a pension contract the flag of the book names each person with the greatest wage and the days, also in a month of TILL', (t) => {
  const w = book(t);
  const p = w.person(600000);
  w.basis(p, 300000, '2027-04-01');
  const said = w.year(upTo(4));
  const people = (m) => said[m].flags.find((f) => f.code === 'insurer_missing' && f.kind === 'bvg').people.map(({ name, ...x }) => x);
  assert.deepEqual(people('04'), [{ employeeId: p, annualMinor: 7200000, days: [{ from: '2027-01-01', to: '2027-04-30' }], from: '2027-01-01', stated: false }]);
});

test('after the reference age only rows agreed for the time after it count', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  // A man born on 10.3.1962 reaches the reference age in March 2027; the other one is the control.
  const [old, young, two] = [w.person(600000, { birthDate: '1962-03-10', sex: 'm' }), w.person(600000), w.person(600000)];
  // Of two rows for one fund (one names it, one names none) the later one holds, whichever was entered first.
  w.pay({ employeeId: two, kind: 'bvg_plan', plan: 'K1', employeeYearMinor: 120000, employerYearMinor: 120000, validFrom: '2027-04-01' });
  w.plan(two, c, { employeeYearMinor: 240000, employerYearMinor: 240000 });
  const notified = { employeeYearMinor: 240000, employerYearMinor: 240000 };
  const rows = Object.fromEntries([old, young].map((id) => { w.plan(id, c, notified); return [id, w.plan(id, c, { ...notified, validFrom: '2027-04-01' })]; }));
  const said = w.year(upTo(6));
  assert.deepEqual([old, young, two].map((id) => w.own(said['06'], id)), [20000, 20000, 10000]);
  // For him the row from April is the only one that counts from April: taken back, April to June lose their fund and July gives them back.
  w.pay({ employeeId: old, kind: 'bvg_plan', replaces: rows[old].personPayId, withdraw: true });
  // For the other the row before it holds on with the same figures: nothing changes.
  assert.equal(w.pay({ employeeId: young, kind: 'bvg_plan', replaces: rows[young].personPayId, withdraw: true }).warnings, undefined);
  const july = w.year(['07'], undefined, { giveBack: true })['07'];
  assert.deepEqual([old, young].map((id) => [w.own(july, id), w.flag(july, 'earlier_months_settled', id)?.months]), [[-60000, ['2027-04', '2027-05', '2027-06']], [20000, undefined]]);
});

test('a row that names no contract goes with the fund in force on the day', (t) => {
  const w = book(t);
  const first = w.contract();
  const row = w.fx.db.prepare("SELECT id FROM payroll_insurers WHERE record = 'contract' AND contract_id = ? ORDER BY rowid DESC").get(first).id;
  w.call('payroll_insurer_set', { record: 'contract', replaces: row, validTo: '2027-04-15' });
  const second = w.contract(RATES, { name: 'Zweite Muster', validFrom: '2027-04-16' });
  w.person(130000);
  const p = w.person(600000);
  const notified = { employeeYearMinor: 240000, employerYearMinor: 240000 };
  // One row, no contract named: the first fund to 15 April, the second from the 16th, a turn inside a month.
  w.pay({ employeeId: p, kind: 'bvg_plan', plan: 'K1', validFrom: '2027-01-01', ...notified });
  const said = w.year(upTo(6));
  assert.equal(w.own(said['06'], p), 20000);
  // A contract of another kind, entered late for these months, is no pension fund and makes no row unclear.
  const daily = w.call('payroll_insurer_set', { record: 'contract', kind: 'ktg', name: 'Taggeld Muster', validFrom: '2027-01-01' }).insurerRowId;
  // The same figures said for the second fund by name change nothing.
  assert.deepEqual((w.pay({ employeeId: p, kind: 'bvg_plan', plan: 'K1', contractId: second, validFrom: '2027-04-16', ...notified }).warnings ?? []).map((x) => x.code), ['bvg_second_contract']);
  // «Not insured» with the second fund while it is not in force yet ends nothing.
  assert.equal(w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', contractId: second, validFrom: '2027-01-02', validTo: '2027-04-15' }).warnings, undefined);
  // It has no rates yet, so the run says that of it, and nothing of the pension fund.
  const draftId = w.draft('2027-07');
  const beside = w.calculate(draftId).flags.filter((f) => f.employeeId === p).map((f) => [f.code, f.kind]);
  assert.deepEqual(beside, [['insurer_rates_missing', 'ktg']]);
  w.call('payroll_insurer_set', { record: 'contract', replaces: daily, withdraw: true });
  w.calculate(draftId);
  const july = w.read('payroll_run_get', { draftId });
  assert.deepEqual([w.own(july, p), july.flags.some((f) => f.code === 'earlier_months_settled' && f.employeeId === p)], [20000, false]);
});

test('a missing plan stops the run only for who is in it: left out, the person is named with the wage and the days', (t) => {
  const w = book(t);
  w.contract();
  w.person(130000);
  const p = w.person(150000);
  const first = w.year(upTo(9));
  // 6'000.00 for March and April, entered in October.
  w.basis(p, 600000, '2027-03-01');
  w.basis(p, 150000, '2027-05-01');
  const stopped = w.month('2027-10');
  assert.ok(stopped.flags.some((f) => f.code === 'bvg_plan_missing' && f.employeeId === p));
  const out = w.calculate(stopped.draftId, { leaveOut: [p] });
  const flag = w.flag(out, 'bvg_plan_check', p);
  assert.deepEqual([flag.annualMinor, flag.days, flag.blocksRelease, w.said(first, 'bvg_plan_check', p)], [7200000, [{ from: '2027-03-01', to: '2027-04-30' }], undefined, []]);
});

test('BVG Art. 2 Abs. 2: back in the year for more, the return is measured by itself', (t) => {
  const w = book(t);
  w.contract();
  w.person(130000);
  const p = w.person(50000, { endsOn: '2027-06-30' });
  const first = w.year(upTo(9));
  w.dates(p, { startsOn: '2027-10-01', endsOn: null, employmentChange: 'new' });
  w.basis(p, 10000, '2027-10-01');
  // 100.00 fixed and 3'900.00 of commission a month from October: 48'000.00 a year; with the first half it would be 16'800.00.
  const said = { ...first, ...w.year(upTo(12, 10), () => [[p, 390000]]) };
  assert.deepEqual([w.said(said, 'bvg_plan_check', p), w.flag(said['12'], 'bvg_plan_check', p).annualMinor, w.flag(said['12'], 'bvg_plan_check', p).days], [['10', '11', '12'], 4800000, [{ from: '2027-10-01', to: '2027-12-31' }]]);
});

/** A small generator: the same people in every run. */
function dice(seed) {
  let x = seed;
  const next = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  return { next, of: (list) => list[Math.floor(next() * list.length)] };
}
/** Days of 30 a month between two days of 2027. */
const days30 = (from, to) => (Number(to.slice(5, 7)) - Number(from.slice(5, 7))) * 30 + Math.min(30, to.endsWith('02-28') ? 30 : Number(to.slice(8))) - Number(from.slice(8)) + 1;

test('whoever earns more than the threshold is stopped or asked about by the exit or December; nobody without such a wage is stopped', async (t) => {
  let late = 0;
  for (const seed of [11, 12]) {
    const w = book(t);
    w.contract();
    const r = dice(seed);
    const people = Array.from({ length: 28 }, () => {
      const startsOn = `2027-${r.of(['01', '01', '02', '04', '06', '09', '10', '12'])}-01`;
      const exit = r.next() < 0.5 ? r.of(['02-28', '05-31', '08-31', '11-30'].filter((d) => `2027-${d}` > startsOn).concat('12-31')) : '12-31';
      const endsOn = exit === '12-31' ? undefined : `2027-${exit}`;
      const fixed = r.of([null, 50000, 120000, 160000, 185000, 192000, 192001, 250000]);
      // Half of the exits are entered only after the run of their month.
      const late = endsOn !== undefined && endsOn < '2027-11-30' && r.next() < 0.7;
      const id = w.person(fixed, { startsOn, ...(endsOn === undefined || late ? {} : { endsOn }) });
      const raise = fixed !== null && r.next() < 0.3 ? { from: `2027-${r.of(['03', '07', '11'])}-01`, to: r.of([90000, 190000, 230000]) } : undefined;
      if (raise !== undefined && raise.from > startsOn) w.basis(id, raise.to, raise.from);
      return { id, late, startsOn, endsOn: endsOn ?? '2027-12-31', fixed, raise: raise !== undefined && raise.from > startsOn ? raise : undefined, often: r.of([0, 0, 0.3, 1]), sells: r.of([10000, 60000, 180000, 300000]), thirteenth: r.next() < 0.4, paid: 0, asked: false, stopped: false, top: 0 };
    });
    const inMonth = (p, m) => p.startsOn.slice(5, 7) <= m && m <= p.endsOn.slice(5, 7);
    const fixedIn = (p, m) => (p.raise !== undefined && p.raise.from.slice(5, 7) <= m ? p.raise.to : (p.fixed ?? 0));
    for (const m of upTo(12)) {
      for (const p of people.filter((x) => x.late && Number(x.endsOn.slice(5, 7)) + 1 === Number(m))) w.dates(p.id, { endsOn: p.endsOn });
      const entries = [];
      for (const p of people.filter((x) => !x.stopped && inMonth(x, m))) {
        const more = (p.often > 0 && r.next() < p.often ? p.sells : 0) + (p.thirteenth && m === p.endsOn.slice(5, 7) ? Math.round((p.fixed ?? 0) * days30(p.startsOn, p.endsOn) / 360) : 0);
        if (more > 0) entries.push({ employeeId: p.id, wagetypeNumber: COMMISSION, amountMinor: more });
        p.top = Math.max(p.top, 12 * fixedIn(p, m));
        p.paid += fixedIn(p, m) + more;
      }
      const run = w.month(`2027-${m}`, { entries, leaveOut: people.filter((p) => p.stopped).map((p) => p.id) });
      for (const p of people.filter((x) => !x.stopped && inMonth(x, m))) {
        p.stopped = w.flag(run, 'bvg_plan_missing', p.id) !== undefined;
        p.asked ||= w.flag(run, 'bvg_plan_check', p.id) !== undefined;
        assert.equal(p.stopped, p.top > 2304000, `${seed} ${m} ${JSON.stringify(p)}`);
      }
      for (const p of people) p.asked ||= w.flag(run, 'bvg_plan_check', p.id) !== undefined;
      w.calculate(run.draftId, { entries: entries.filter((e) => !people.find((p) => p.id === e.employeeId).stopped), leaveOut: people.filter((p) => p.stopped).map((p) => p.id) });
      w.review(run.draftId);
      w.call('payroll_run_release', { draftId: run.draftId });
      // As between two calls of a server: SQLite's memory for a call's statements comes back only when the event loop turns.
      await turn();
    }
    const must = people.filter((p) => !p.stopped && (p.paid * 360) / days30(p.startsOn, p.endsOn) > 2304000);
    assert.ok(must.length >= 3, `${must.length} such people`);
    late += must.filter((p) => p.late).length;
    assert.deepEqual(must.filter((p) => !p.asked), []);
    assert.ok(people.some((p) => !p.stopped && !p.asked && p.paid > 0), 'not everybody is asked about');
  }
  assert.ok(late > 0, 'one of them left before their exit was entered');
});
