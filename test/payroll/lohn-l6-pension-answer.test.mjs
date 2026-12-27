// @ts-nocheck
// Lohn L6, US-Q04.51: the answer that somebody needs no pension fund, how far it reaches, and contributions of released months that a run
// gives back. The cases are those of docs/planning/lane-rulings/lohn-l6/pension-answer.md. The threshold of 2027 is 23'040.00.
// SYNTHETIC BY CONSTRUCTION: every person, birth date, wage, fund and plan is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import { shadowPathOf } from '../../dist/core/payroll/inhouse/shadowStore.js';
import { threeMonthsOver } from '../../dist/core/payroll/inhouse/pensionDay.js';
import { key, rest } from './lohn-l4-run-support.mjs';
import { book, RATES, upTo } from './lohn-l6-pension-support.mjs';

const NOTIFIED = { employeeYearMinor: 240000, employerYearMinor: 264000 };
const stop = (w, answer, id) => w.flag(answer, 'bvg_plan_missing', id);
const check = (w, answer, id) => w.flag(answer, 'bvg_plan_check', id);
const range = (from, to) => ({ from: `2027-${from}`, to: `2027-${to}` });
const back = (answer) => answer.flags.filter((f) => f.code === 'bvg_given_back').map((f) => [f.employeeId, f.months.map((m) => m.slice(5)).join(' '), f.amountMinor, f.employerMinor]);
/** A run calculated and reviewed, not released: its draft, its answer and the version somebody read. */
const reviewed = (w, m, more = {}, create = {}) => {
  const draftId = w.draft(`2027-${m}`, create);
  w.calculate(draftId, more);
  const { version, flags } = w.review(draftId);
  return { draftId, version, flags };
};

// --- A. the answer -----------------------------------------------------------------------------------------------------

test('an answer ends the stop and the question to the end of the year, whatever the wage does; New Year asks again', (t) => {
  const w = book(t);
  w.contract();
  const [second, raised, open] = [w.person(600000), w.person(600000), w.person(600000)];
  assert.deepEqual(stop(w, w.month('2027-01'), second).days, [range('01-01', '01-31')]);
  w.discard?.();
  w.call('payroll_run_discard', { draftId: w.read('list_payroll_runs', {}).runs[0].draftId });
  for (const id of [second, raised]) w.answer(id, 'exempt');
  const said = w.year(upTo(6), undefined, { leaveOut: [open] });
  w.basis(raised, 900000, '2027-04-01');
  Object.assign(said, w.year(upTo(12, 7), undefined, { leaveOut: [open] }));
  for (const m of upTo(12)) for (const id of [second, raised]) assert.deepEqual(w.bvg(said[m], id), [], m);
  // Whoever has no answer is asked about beside them.
  assert.deepEqual(check(w, said['12'], open).days, [range('01-01', '12-31')]);
  assert.deepEqual([w.reaches(second), w.reaches(second, '2028-01-15')], [[['2027-01-01', '2027-12-31']], []]);
});

test('three months at most: the answer ends with them, thirty days to the month, engagements before counted over a short break', (t) => {
  const w = book(t);
  w.contract();
  const [stays, back2, long] = [w.person(600000, { startsOn: '2027-03-01' }), w.person(600000, { startsOn: '2027-03-01', endsOn: '2027-04-30' }), w.person(600000, { startsOn: '2027-01-01', endsOn: '2027-02-28' })];
  w.dates(back2, { startsOn: '2027-06-01', endsOn: null, employmentChange: 'new' });
  w.dates(long, { startsOn: '2027-07-01', endsOn: null, employmentChange: 'new' });
  for (const [id, from] of [[stays, '2027-03-01'], [back2, '2027-03-01'], [back2, '2027-06-01'], [long, '2027-01-01'], [long, '2027-07-01']]) w.answer(id, 'fixed_term', from);
  // 60 days in March and April and 30 in June; a break of four months starts the count anew.
  assert.deepEqual([stays, back2, long].map((id) => w.reaches(id)), [[['2027-03-01', '2027-05-31']], [['2027-03-01', '2027-04-30'], ['2027-06-01', '2027-06-30']], [['2027-01-01', '2027-02-28'], ['2027-07-01', '2027-09-30']]]);
  const said = w.year(upTo(5));
  for (const m of upTo(5)) assert.deepEqual([stays, back2, long].map((id) => w.bvg(said[m], id)), [[], [], []], m);
  const june = w.month('2027-06');
  assert.deepEqual([stop(w, june, stays).from, stop(w, june, stays).days, stop(w, june, back2)], ['2027-06-01', [range('06-01', '06-30')], undefined]);
  // Once the three months are over that ground says nothing any more; the other one does.
  w.answer(stays, 'fixed_term', '2027-06-01');
  assert.deepEqual(w.reaches(stays)[1], ['2027-06-01', null]);
  w.answer(stays, 'exempt', '2027-06-01');
  assert.equal(stop(w, w.calculate(june.draftId), stays), undefined);
});

test('the count of three months, by hand', () => {
  const over = (...list) => threeMonthsOver(list.map(([startsOn, endsOn = null]) => ({ startsOn, endsOn })));
  assert.deepEqual([
    over(['2027-03-01']), over(['2027-01-16']), over(['2026-12-01']), over(['2027-01-31']),
    // First days at the end of a month: a month without the day gives the first of the next one.
    over(['2027-03-31']), over(['2027-03-30']), over(['2026-11-30']), over(['2026-11-28']), over(['2027-02-28']), over(['2028-02-28']), over(['2028-02-29']), over(['2027-05-31']),
    // A break of exactly three months counts on, one day more does not.
    over(['2027-03-01', '2027-04-30'], ['2027-08-01']), over(['2027-03-01', '2027-04-30'], ['2027-08-02']),
    // Three engagements, the middle one joins the others; four months already worked leave nothing.
    over(['2026-11-01', '2026-11-30'], ['2027-01-01', '2027-01-31'], ['2027-03-01']), over(['2026-10-01', '2027-01-31'], ['2027-03-01']),
    // January and February are sixty days; a break from 30.11. to 28.2. is three months.
    over(['2027-01-01', '2027-02-28'], ['2027-03-10']), over(['2026-10-30', '2026-11-29'], ['2027-03-01']), over(['2026-10-30', '2026-11-29'], ['2027-03-02']),
  ], ['2027-06-01', '2027-04-16', '2027-03-01', '2027-05-01',
    '2027-07-01', '2027-06-30', '2027-03-01', '2027-02-28', '2027-05-28', '2028-05-28', '2028-05-29', '2027-08-31',
    '2027-09-01', '2027-11-02', '2027-04-01', '2027-03-01', '2027-04-10', '2027-05-01', '2027-06-02']);
});

test('a term from the last day of a month to the last day of the third month after it is answered whole, and the runs go out', (t) => {
  const w = book(t);
  w.contract();
  w.person(130000);
  const p = w.person(600000, { startsOn: '2027-03-31', endsOn: '2027-06-30' });
  const winter = w.person(600000, { startsOn: '2026-11-30', endsOn: '2027-02-28' });
  w.answer(p, 'fixed_term', '2027-03-31');
  w.answer(winter, 'fixed_term');
  assert.deepEqual([w.reaches(p), w.reaches(winter)], [[['2027-03-31', '2027-06-30']], [['2027-01-01', '2027-02-28']]]);
  const said = w.year(upTo(7));
  for (const m of upTo(7)) assert.deepEqual([w.bvg(said[m], p), w.bvg(said[m], winter)], [[], []], m);
});

test('an answer is taken while the employments are an open question, and does not say how far it reaches', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(600000, { endsOn: '2027-04-30' });
  w.dates(p, { startsOn: '2027-06-01', endsOn: null });
  w.answer(p, 'exempt', '2020-06-01');
  // Nobody can say yet how far.
  assert.deepEqual(w.reaches(p, '2020-06-15'), [['2020-06-01', undefined]]);
});

test('an answer from before a fund says nothing about the days after it, and never touches the fund', (t) => {
  const amounts = [true, false].map((answers) => {
    const w = book(t);
    const c = w.contract();
    const p = w.person(600000);
    if (answers) w.answer(p, 'exempt');
    else w.stated(p);
    w.plan(p, c, { validFrom: '2027-03-01', validTo: '2027-06-30' });
    const said = w.year(upTo(6));
    if (answers) {
      assert.deepEqual([upTo(6).map((m) => check(w, said[m], p)), w.reaches(p)], [Array(6).fill(undefined), [['2027-01-01', '2027-02-28']]]);
      const july = w.month('2027-07');
      assert.deepEqual([stop(w, july, p).from, stop(w, july, p).annualMinor], ['2027-07-01', 7200000]);
      w.answer(p, 'exempt', '2027-07-01');
      assert.deepEqual([w.bvg(w.calculate(july.draftId), p), w.own(w.calculate(july.draftId), p)], [[], 0]);
    }
    return upTo(6).map((m) => w.own(said[m], p));
  });
  assert.deepEqual([amounts[0].slice(0, 3).map((n) => n > 0), amounts[0]], [[false, false, true], amounts[1]]);
});

test('days under a fund that does not insure them can be answered, and the fund stays as it is', (t) => {
  const w = book(t);
  const c = w.contract();
  const p = w.person(150000);
  w.plan(p, c);
  w.basis(p, 600000, '2027-04-01');
  w.basis(p, 150000, '2027-07-01');
  const said = w.year(upTo(7));
  // 9'000.00 of commission in August: the open days are January to March and July on, 39'600.00 on a year.
  const august = w.month('2027-08', { entries: [{ employeeId: p, wagetypeNumber: '2200', amountMinor: 900000 }] });
  assert.deepEqual([check(w, august, p).annualMinor, check(w, august, p).days], [3960000, [range('01-01', '03-31'), range('07-01', '08-31')]]);
  w.answer(p, 'exempt', '2027-07-01');
  const again = w.calculate(august.draftId);
  // January to March alone are 18'000.00.
  assert.deepEqual([check(w, again, p), w.flag(again, 'earlier_months_settled', p), upTo(6, 4).map((m) => w.own(said[m], p) > 0)], [undefined, undefined, [true, true, true]]);
});

test('pay that comes after an answered end counts whole on the days nobody answered; after a fund it is the fund\'s', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const [answered, fund, all] = [w.person(150000, { endsOn: '2027-06-30' }), w.person(150000, { endsOn: '2027-06-30' }), w.person(150000, { endsOn: '2027-06-30' })];
  w.answer(answered, 'exempt', '2027-04-01');
  w.answer(all, 'exempt');
  w.plan(fund, c, { validFrom: '2027-04-01', ...NOTIFIED });
  const said = w.year(upTo(8), (m) => (m === '08' ? [answered, fund, all].map((id) => [id, 2000000]) : []));
  // January to March: 4'500.00 and 20'000.00 in ninety days.
  assert.deepEqual([check(w, said['08'], answered).annualMinor, check(w, said['08'], answered).days], [9800000, [range('01-01', '03-31')]]);
  assert.deepEqual([fund, all].map((id) => check(w, said['08'], id)), [undefined, undefined]);
});

test('an answer on a day a fund insures reaches nothing, and none goes past the month of the reference age', (t) => {
  const w = book(t);
  const c = w.contract();
  const [under, old] = [w.person(600000), w.person(600000, { birthDate: '1962-04-11', sex: 'm' })];
  w.plan(under, c, { validFrom: '2027-02-01', validTo: '2027-03-31' });
  w.answer(under, 'exempt', '2027-02-01');
  w.answer(old, 'exempt');
  w.answer(old, 'exempt', '2027-05-01');
  assert.deepEqual([w.reaches(under), w.reaches(old)], [[['2027-02-01', null]], [['2027-01-01', '2027-04-30'], ['2027-05-01', null]]]);
});

test('a return asks again, an entry moved makes an answer empty, and an exit cuts it', (t) => {
  const w = book(t);
  w.contract();
  const [returns, moved] = [w.person(600000, { endsOn: '2027-04-30' }), w.person(600000)];
  for (const id of [returns, moved]) w.answer(id, 'exempt');
  assert.deepEqual(w.reaches(returns), [['2027-01-01', '2027-04-30']]);
  w.dates(returns, { startsOn: '2027-09-01', endsOn: null, employmentChange: 'new' });
  assert.deepEqual(w.reaches(returns), [['2027-01-01', '2027-04-30']]);
  w.dates(moved, { startsOn: '2027-01-15', employmentChange: 'corrected' });
  assert.deepEqual(w.reaches(moved), [['2027-01-01', null]]);
  assert.deepEqual(stop(w, w.month('2027-01'), moved).days, [range('01-15', '01-31')]);
  w.answer(moved, 'exempt', '2027-01-15');
  assert.deepEqual(w.reaches(moved)[1], ['2027-01-15', '2027-12-31']);
});

test('the setting ask: the question stays and says that it was answered; the stop is lifted all the same', (t) => {
  const w = book(t);
  w.contract();
  w.setting('payroll.bvg_duty', 'ask');
  const [p, other] = [w.person(600000), w.person(180000)];
  w.answer(p, 'exempt');
  w.answer(other, 'exempt', '2027-02-01');
  const said = w.year(upTo(4), (m) => [[other, 100000]]);
  assert.deepEqual([stop(w, said['04'], p), check(w, said['04'], p).answered, check(w, said['04'], p).days, check(w, said['04'], other).answered], [undefined, true, [range('01-01', '04-30')], true]);
  w.setting('payroll.bvg_duty', 'decide');
  const may = w.year(['05'], () => [[other, 100000]])['05'];
  // January of the other one was never answered: 1'800.00 and 1'000.00 are 33'600.00 on a year; due by the days that are open.
  assert.deepEqual([check(w, may, p), check(w, may, other)], [undefined, undefined]);
  const december = w.year(upTo(12, 6), () => [[other, 100000]])['12'];
  assert.deepEqual([check(w, december, other).annualMinor, check(w, december, other).days], [3360000, [range('01-01', '01-31')]]);
});

test('a book without a pension contract: an answer ends the flag for the person in every month', (t) => {
  const w = book(t);
  const [p, q] = [w.person(600000), w.person(600000)];
  w.answer(p, 'exempt');
  const said = w.year(upTo(4));
  const people = (m) => said[m].flags.filter((f) => f.code === 'insurer_missing' && f.kind === 'bvg').flatMap((f) => f.people.map((x) => x.employeeId));
  assert.deepEqual(upTo(4).map(people), Array(4).fill([q]));
});

test('one stop for a person, with its days joined over the months', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(150000);
  w.person(130000);
  w.year(upTo(6));
  w.basis(p, 600000, '2027-02-01');
  const july = w.month('2027-07');
  const stops = july.flags.filter((f) => f.code === 'bvg_plan_missing');
  assert.equal(stops.length, 1);
  assert.deepEqual([stops[0].months, stops[0].days, stops[0].from], [upTo(7, 2).map((m) => `2027-${m}`), [range('02-01', '07-31')], '2027-02-01']);
});

test('what an answer takes: a ground, a day of employment; several stand side by side; a correction and a withdrawal', (t) => {
  const w = book(t);
  w.contract();
  const p = w.person(600000, { startsOn: '2027-02-01' });
  const no = (more) => { const e = w.refusal('payroll_person_pay_set', { employeeId: p, kind: 'bvg_not_insured', ground: 'exempt', validFrom: '2027-02-01', ...more }); return [e.error, e.field]; };
  assert.deepEqual([no({ ground: undefined }), no({ ground: 'disabled' }), no({ ground: 5 }), no({ validFrom: '2027-01-31' }), no({ validTo: '2027-01-01' }), no({ plan: '0' })], [['invalid_input', 'ground'], ['invalid_input', 'ground'], ['invalid_input', 'ground'], ['invalid_input', 'validFrom'], ['invalid_input', 'validTo'], ['invalid_input', 'plan']]);
  const first = w.answer(p, 'fixed_term', '2027-02-01');
  w.answer(p, 'exempt', '2027-02-01', { validTo: '2027-02-10' });
  w.answer(p, 'exempt', '2027-06-01');
  assert.deepEqual(w.reaches(p), [['2027-02-01', '2027-04-30'], ['2027-02-01', '2027-02-10'], ['2027-06-01', '2027-12-31']]);
  const ended = w.pay({ employeeId: p, replaces: first.personPayId, validTo: '2027-03-31' });
  assert.deepEqual(w.reaches(p).find(([, to]) => to === '2027-03-31'), ['2027-02-01', '2027-03-31']);
  w.pay({ employeeId: p, replaces: ended.personPayId, withdraw: true });
  assert.equal(w.reaches(p).length, 2);
  // plan_missing of the read follows the same reading.
  const missing = (asOf) => (w.read('payroll_person_pay_get', { employeeId: p, asOf }).warnings ?? []).some((x) => x.code === 'plan_missing');
  assert.deepEqual([missing('2027-02-05'), missing('2027-03-05'), missing('2027-06-05')], [false, true, false]);
});

// --- B. contributions of a released month that come back ----------------------------------------------------------------

const insured = (t, more = {}) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const p = w.person(600000, more);
  const row = w.plan(p, c, NOTIFIED).personPayId;
  return { w, c, p, row };
};

test('a run that gives back what released months took is released only by who confirms the list they read', (t) => {
  const { w, c, p } = insured(t);
  w.year(upTo(6));
  w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', contractId: c, validFrom: '2027-01-02' });
  w.pay({ employeeId: p, kind: 'bvg_plan', plan: '0', validFrom: '2027-01-02' });
  const july = reviewed(w, '07');
  // 200.00 from the person and 220.00 from the company a month.
  const list = [[p, '01 02 03 04 05 06', 120000, 132000]];
  assert.deepEqual(back(july), list);
  assert.equal(july.flags.some((f) => f.code === 'run_inputs_changed'), false);
  const no = (more) => { const e = w.refusal('payroll_run_release', { draftId: july.draftId, ...more }); return [e.error, e.field ?? e.needs]; };
  assert.deepEqual([no({}), no({ preview: true }), no({ expectedVersion: july.version }), no({ givenBackConfirmed: true }), no({ givenBackConfirmed: 'ja', expectedVersion: july.version })], [
    ['bvg_given_back_unconfirmed', ['givenBackConfirmed']], ['bvg_given_back_unconfirmed', ['givenBackConfirmed']], ['bvg_given_back_unconfirmed', ['givenBackConfirmed']], ['invalid_input', 'expectedVersion'], ['invalid_input', 'givenBackConfirmed']]);
  // Calculated again since: the version somebody read is another one.
  w.calculate(july.draftId, { entries: [{ employeeId: p, wagetypeNumber: '2000', amountMinor: 10000 }] });
  const { version } = w.review(july.draftId);
  assert.deepEqual(no({ givenBackConfirmed: true, expectedVersion: july.version })[0], 'run_changed');
  w.call('payroll_run_release', { draftId: july.draftId, givenBackConfirmed: true, expectedVersion: version });
  const closed = w.read('payroll_run_get', { draftId: july.draftId, recalculate: true });
  assert.deepEqual([back(closed), closed.recalculated.identical, closed.history.at(-1).reason, w.own(closed, p)], [list, true, 'givenBackConfirmed', -120000]);
  // Said once: August has nothing left to give back.
  assert.deepEqual(back(w.year(['08'])['08']), []);
});

test('lohn-11: contributions lowered to almost nothing are given back only by who confirms it; from which part is a setting', (t) => {
  const lowered = (employeeYearMinor, employerYearMinor, percent) => {
    const { w, c, p, row } = insured(t);
    if (percent !== undefined) w.setting('payroll.bvg_given_back_percent', percent);
    w.year(upTo(3));
    w.pay({ employeeId: p, kind: 'bvg_plan', replaces: row, withdraw: true });
    w.plan(p, c, { employeeYearMinor, employerYearMinor });
    const april = reviewed(w, '04');
    const flag = april.flags.find((f) => f.code === 'bvg_given_back');
    return { w, april, said: flag === undefined ? null : [flag.months.length, flag.amountMinor, flag.employerMinor, flag.leftMinor, flag.employerLeftMinor] };
  };
  // 200.00 and 220.00 a month were taken for January to March; now 1 Rappen each.
  const { w, april, said } = lowered(12, 12);
  assert.deepEqual(said, [3, 59997, 65997, 3, 3]);
  assert.equal(w.refusal('payroll_run_release', { draftId: april.draftId, expectedVersion: april.version }).error, 'bvg_given_back_unconfirmed');
  w.setting('payroll.bvg_given_back', 'reason');
  const yes = { draftId: april.draftId, givenBackConfirmed: true, expectedVersion: april.version };
  assert.deepEqual(w.refusal('payroll_run_release', yes).needs, ['givenBackConfirmed', 'reason']);
  w.call('payroll_run_release', { ...yes, reason: 'Die Kasse hat neu gemeldet' });
  // Half is named, a Rappen a month less is not: 100.00 and 110.00 stay, then 100.01 and 110.01.
  assert.deepEqual(lowered(120000, 132000).said, [3, 30000, 33000, 30000, 33000]);
  const less = lowered(120012, 132012);
  assert.equal(less.said, null);
  less.w.call('payroll_run_release', { draftId: less.april.draftId });
  // The company takes it all over: the sum stays, the person gets everything back.
  assert.deepEqual(lowered(0, 504000).said, [3, 60000, -60000, 0, 126000]);
  // 100: only when nothing is left; 10: a tenth is enough.
  assert.equal(lowered(12, 12, 100).said, null);
  assert.deepEqual(lowered(216000, 264000, 10).said, [3, 6000, 0, 54000, 66000]);
  // More is never named.
  assert.equal(lowered(480000, 528000, 1).said, null);
});

test('lohn-11: a month taken back and released again asks what it would have asked in one step, and once more after a yes', (t) => {
  const { w, c, p, row } = insured(t);
  w.year(upTo(3));
  let last = row;
  const april = (employeeYearMinor, reopenRunId) => {
    w.pay({ employeeId: p, kind: 'bvg_plan', replaces: last, withdraw: true });
    last = w.plan(p, c, { employeeYearMinor, employerYearMinor: employeeYearMinor * 1.1 }).personPayId;
    return reviewed(w, '04', {}, reopenRunId === undefined ? {} : { reopenRunId });
  };
  const first = april(130000);
  assert.deepEqual(back(first), [], '46 percent');
  const { runId } = w.call('payroll_run_release', { draftId: first.draftId });
  const second = april(80000, runId);
  assert.deepEqual(back(second), [[p, '01 02 03', 40000, 44000]]);
  assert.equal(w.refusal('payroll_run_release', { draftId: second.draftId }).error, 'bvg_given_back_unconfirmed');
  const yes = w.call('payroll_run_release', { draftId: second.draftId, givenBackConfirmed: true, expectedVersion: second.version });
  assert.deepEqual(back(reviewed(w, '04', {}, { reopenRunId: yes.runId })), [[p, '01 02 03', 40000, 44000]]);
});

test('the setting: with a reason, or shown only', (t) => {
  const { w, p, row } = insured(t);
  w.year(upTo(2));
  w.pay({ employeeId: p, kind: 'bvg_plan', replaces: row, withdraw: true });
  w.answer(p, 'exempt');
  const march = reviewed(w, '03');
  w.setting('payroll.bvg_given_back', 'reason');
  const asked = w.refusal('payroll_run_release', { draftId: march.draftId, givenBackConfirmed: true, expectedVersion: march.version });
  assert.deepEqual([asked.error, asked.needs, asked.givenBack.map((b) => b.months)], ['bvg_given_back_unconfirmed', ['givenBackConfirmed', 'reason'], [['2027-01', '2027-02']]]);
  const audit = () => w.fx.db.prepare("SELECT entity_kind, action FROM audit_log WHERE entity_kind = 'payroll_run'").all();
  w.call('payroll_run_release', { draftId: march.draftId, givenBackConfirmed: true, expectedVersion: march.version, reason: 'Falsche Person angemeldet' });
  assert.equal(w.read('payroll_run_get', { draftId: march.draftId }).history.at(-1).reason, 'Falsche Person angemeldet');
  // The trail says what it always says.
  assert.deepEqual([...new Set(audit().map((a) => a.action))], ['released']);

  const other = insured(t);
  other.w.year(upTo(2));
  other.w.pay({ employeeId: other.p, kind: 'bvg_plan', replaces: other.row, withdraw: true });
  other.w.answer(other.p, 'exempt');
  other.w.setting('payroll.bvg_given_back', 'show');
  assert.equal(back(other.w.year(['03'])['03']).length, 1);
});

test('somebody left out of a month taken back is named too, with every month that one had taken', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const p = w.person(600000);
  const zero = w.stated(p).personPayId;
  w.year(upTo(3));
  w.pay({ employeeId: p, kind: 'bvg_plan', replaces: zero, withdraw: true });
  w.plan(p, c, NOTIFIED);
  const april = w.release('2027-04');
  const run = reviewed(w, '04', { leaveOut: [p] }, { reopenRunId: april.runId });
  assert.deepEqual(back(run), [[p, '01 02 03 04', 80000, 88000]]);
  assert.equal(w.refusal('payroll_run_release', { draftId: run.draftId }).error, 'bvg_given_back_unconfirmed');
  // Taken back with the same people it is even.
  w.calculate(run.draftId, { leaveOut: [] });
  assert.deepEqual(back(w.review(run.draftId)), []);
});

test('less than nothing left counts as nothing: a later run had given part of it back', (t) => {
  const w = book(t);
  w.setting('payroll.bvg_given_back_percent', 100); // May's part, 53 percent, is not the question here
  const c = w.contract();
  w.person(130000);
  const p = w.person(600000);
  const zero = w.stated(p).personPayId;
  w.year(upTo(3));
  w.pay({ employeeId: p, kind: 'bvg_plan', replaces: zero, withdraw: true });
  w.plan(p, c);
  const april = w.release('2027-04');
  w.raise(p, 400000);
  const may = w.year(['05'])['05'];
  assert.deepEqual([w.flag(may, 'earlier_months_settled', p).months.length, back(may)], [4, []]);
  const run = reviewed(w, '04', { leaveOut: [p] }, { reopenRunId: april.runId });
  // What stood of the four months before, and not what May had given back once more.
  assert.deepEqual(back(run), [[p, '01 02 03 04', 42240, 45760]]);
  assert.equal(w.flag(run, 'bvg_given_back', p).leftMinor, undefined);
});

test('a fund where both sides pay the same is no nothing; a fund changed late names the old one alone; a lower wage names none', (t) => {
  const w = book(t);
  const c = w.contract([{ part: 'saving', employeePct: '5', employerPct: '5' }]);
  const second = w.contract(RATES, { name: 'Zweite Muster' });
  w.person(130000);
  const [even, moves, less] = [w.person(600000), w.person(600000), w.person(600000)];
  const rows = Object.fromEntries([even, moves, less].map((id) => [id, w.plan(id, c).personPayId]));
  w.year(upTo(4));
  w.pay({ employeeId: even, kind: 'bvg_plan', replaces: rows[even], withdraw: true });
  w.answer(even, 'exempt');
  w.pay({ employeeId: moves, kind: 'bvg_plan', replaces: rows[moves], validTo: '2027-02-28' });
  w.plan(moves, second, { validFrom: '2027-03-01' });
  w.raise(less, 500000);
  const may = reviewed(w, '05');
  assert.deepEqual(may.flags.filter((f) => f.code === 'bvg_given_back').map((f) => [f.employeeId, f.contractId, f.contract, f.months.length]).sort(), [[even, c, 'Kasse Muster', 4], [moves, c, 'Kasse Muster', 2]].sort());
  assert.ok(may.flags.some((f) => f.code === 'earlier_months_settled' && f.employeeId === less));
});

test('a fund the company alone pays is named too, a buy-in taken out of a month is not', (t) => {
  const w = book(t);
  const c = w.contract([{ part: 'total', employerPct: '10' }]);
  w.person(130000);
  const [p, buys] = [w.person(600000), w.person(150000)];
  const row = w.plan(p, c).personPayId;
  w.year(['01']);
  const february = w.release('2027-02', { buyIns: [{ employeeId: buys, contractId: c, amountMinor: 50000 }] });
  assert.ok(w.rows('run_lines').some((l) => l.employee_id === buys && l.source_id?.startsWith('bvg_buyin:')));
  const again = reviewed(w, '02', { buyIns: [] }, { reopenRunId: february.runId });
  assert.deepEqual(back(again), []);
  w.pay({ employeeId: p, kind: 'bvg_plan', replaces: row, withdraw: true });
  w.answer(p, 'exempt');
  w.calculate(again.draftId, { buyIns: [] });
  assert.deepEqual(back(w.review(again.draftId)).map(([id, months, own, company]) => [id, months, own, company > 0]), [[p, '01 02', 0, true]]);
});

test('by the effect, whatever the cause: a wage below the threshold, the end of a contract, an exit before the month, a birth date', (t) => {
  const causes = {
    wage: ({ w, p }) => w.raise(p, 150000),
    contract: ({ w, c, p }) => {
      const id = w.fx.db.prepare("SELECT id FROM payroll_insurers WHERE record = 'contract' AND contract_id = ? ORDER BY rowid DESC").get(c).id;
      w.call('payroll_insurer_set', { record: 'contract', replaces: id, validTo: '2027-01-31' });
      w.contract(RATES, { name: 'Zweite Muster', validFrom: '2027-02-01' });
      w.pay({ employeeId: p, kind: 'bvg_plan', replaces: w.rows('person_pay').find((r) => r.employee_id === p && r.kind === 'bvg_plan').id, contractId: null });
    },
    exit: ({ w, p }) => w.dates(p, { endsOn: '2027-01-31' }),
    birth: ({ w, p }) => rest(w.fx, 'payroll_profile_set', { employeeId: p, profile: { birthDate: '2010-04-11' }, idempotencyKey: key() }),
  };
  for (const [cause, change] of Object.entries(causes)) {
    const w = book(t);
    const c = w.contract();
    w.person(130000);
    const p = w.person(600000);
    w.plan(p, c);
    w.year(upTo(3));
    change({ w, c, p });
    const april = w.month('2027-04');
    assert.deepEqual(back(april).map(([id, months]) => [id, months]), [[p, cause === 'contract' || cause === 'exit' ? '02 03' : '01 02 03']], cause);
  }
});

test('a draft reviewed by a build that kept no list of what goes back is calculated again first', (t) => {
  const { w, p, row } = insured(t);
  w.year(upTo(2));
  w.pay({ employeeId: p, kind: 'bvg_plan', replaces: row, withdraw: true });
  w.answer(p, 'exempt');
  const march = reviewed(w, '03');
  w.fx.db.exec('DROP TRIGGER payroll_run_drafts_no_update');
  for (const s of w.fx.db.prepare('SELECT id, record_json FROM payroll_run_drafts WHERE draft_id = ? AND record_json IS NOT NULL').all(march.draftId)) {
    const { givenBack, ...record } = JSON.parse(s.record_json);
    w.fx.db.prepare('UPDATE payroll_run_drafts SET record_json = ? WHERE id = ?').run(JSON.stringify(record), s.id);
  }
  const no = w.refusal('payroll_run_release', { draftId: march.draftId, givenBackConfirmed: true, expectedVersion: march.version });
  assert.deepEqual([no.error, no.people.map((x) => x.employeeId)], ['contributions_outdated', [p]]);
  w.calculate(march.draftId);
  assert.equal(w.call('payroll_run_release', { draftId: march.draftId, givenBackConfirmed: true, expectedVersion: w.review(march.draftId).version }).ok, true);
});

test('what a run gives back changed since it was calculated: it is calculated again first', (t) => {
  const { w, p, row } = insured(t);
  w.year(upTo(2));
  const april = reviewed(w, '03');
  w.pay({ employeeId: p, kind: 'bvg_plan', replaces: row, withdraw: true });
  w.answer(p, 'exempt');
  assert.equal(w.refusal('payroll_run_release', { draftId: april.draftId, givenBackConfirmed: true, expectedVersion: april.version }).error, 'contributions_outdated');
});

// --- Rights and older files ---------------------------------------------------------------------------------------------

test('without hr.sensitive an answer can be entered, and nothing says a wage, a fund, how far it reaches, or the ground of an answer', (t) => {
  const w = book(t);
  const c = w.contract();
  w.person(130000);
  const [high, low, insuredOne] = [w.person(612300), w.person(150000), w.person(612300)];
  w.plan(insuredOne, c, { validFrom: '2027-05-01', ...NOTIFIED });
  w.answer(high, 'exempt', '2027-02-01', { reason: 'Vertraulich 71' });
  w.withoutSensitive();
  const people = [high, low, insuredOne];
  const alike = (what, f) => {
    const said = people.map((id) => JSON.stringify(f(id)).replaceAll(id, 'P').replaceAll(/psh_pay_\d+/g, 'R'));
    assert.deepEqual(new Set(said).size, 1, `${what}: ${said.join(' | ')}`);
  };
  const set = (input) => w.raw('payroll_person_pay_set', { kind: 'bvg_not_insured', ...input }).body;
  alike('preview', (employeeId) => set({ employeeId, ground: 'exempt', validFrom: '2027-01-01', preview: true }));
  alike('entry', (employeeId) => set({ employeeId, ground: 'fixed_term', validFrom: '2027-01-01', reason: 'Vertraulich 72' }));
  alike('refusal of the ground', (employeeId) => set({ employeeId, ground: 'x', validFrom: '2027-01-01' }));
  alike('refusal of the day', (employeeId) => set({ employeeId, ground: 'exempt', validFrom: '2026-12-31' }));
  for (const id of people) {
    const got = w.read('payroll_person_pay_get', { employeeId: id, asOf: '2027-06-15', history: true });
    const text = JSON.stringify(got);
    for (const word of ['Vertraulich', 'reachesTo', 'fixed_term', 'exempt', '612300', 'plan_missing']) assert.equal(text.includes(word), false, `${word}: ${text}`);
    assert.ok(got.bvgNotInsured.every((a) => a.ground === null && a.reason === null));
  }
  const trail = JSON.stringify(w.fx.db.prepare('SELECT * FROM audit_log').all());
  for (const word of ['Vertraulich', 'fixed_term', 'exempt', 'given_back']) assert.equal(trail.includes(word), false, word);
  assert.equal(w.refusal('payroll_run_calculate', { draftId: 'x' }).error, 'permission_denied');
});

/** The table as a build before the answer made it: without the kind in its CHECK and without `ground`. */
function older(db, name) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const columns = db.pragma(`table_info(${name})`).map((c) => c.name).filter((c) => c !== 'ground').join(', ');
  const old = sql.replace("'bvg_not_insured',", '').replace(/\n\s*ground TEXT[^\n]*/, '');
  assert.equal(old.includes('ground') || old.includes('bvg_not_insured'), false);
  db.exec(`CREATE TABLE kept AS SELECT rowid AS at, ${columns} FROM ${name}; DROP TABLE ${name}; ${old}; INSERT INTO ${name} (rowid, ${columns}) SELECT at, ${columns} FROM kept; DROP TABLE kept;`);
  for (const what of ['update', 'delete']) db.exec(`CREATE TRIGGER ${name}_no_${what} BEFORE ${what.toUpperCase()} ON ${name} BEGIN SELECT RAISE(ABORT, '${name} is append-only'); END;`);
}
const stored = (db, name) => db.prepare(`SELECT rowid AS at, * FROM ${name} ORDER BY rowid`).all().map(({ ground, ...r }) => { assert.equal(ground ?? null, null); return r; });

test('a live book from before the answer: a read leaves it alone, the first entry renews the table with every row', (t) => {
  const { w, p } = insured(t);
  w.raise(p, 610000);
  w.year(['01']);
  const name = 'payroll_person_pay';
  older(w.fx.db, name);
  const before = stored(w.fx.db, name);
  assert.equal(before.length, 4);
  const shape = () => w.fx.db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name).sql;
  const oldShape = shape();
  assert.deepEqual([w.reaches(p), w.read('payroll_person_pay_get', { employeeId: p, asOf: '2027-06-15' }).bvgPlan.plan, shape() === oldShape], [[], 'K1', true]);
  // A refused entry and a preview leave it as it was.
  assert.equal(w.refusal('payroll_person_pay_set', { employeeId: p, kind: 'bvg_not_insured', ground: 'x', validFrom: '2027-01-01' }).error, 'invalid_input');
  w.call('payroll_person_pay_set', { employeeId: p, kind: 'bvg_not_insured', ground: 'exempt', validFrom: '2027-01-01', preview: true });
  assert.deepEqual([stored(w.fx.db, name), shape() === oldShape], [before, true]);
  const q = w.person(600000);
  w.answer(q, 'exempt');
  const now = w.fx.db.prepare(`SELECT rowid AS at, * FROM ${name} ORDER BY rowid`).all();
  assert.deepEqual(now.slice(0, before.length).map(({ ground, ...r }) => r), before);
  assert.equal(now.at(-1).ground, 'exempt');
  assert.throws(() => w.fx.db.prepare(`DELETE FROM ${name}`).run(), /append-only/);
  assert.throws(() => w.fx.db.prepare(`UPDATE ${name} SET reason = 'x'`).run(), /append-only/);
  assert.equal(w.own(w.year(['02'])['02'], p), 20000);
});

test('a trial payroll from before the answer: generation 4 becomes 5 and keeps every row', (t) => {
  const w = book(t, { live: false, file: true });
  w.contract();
  const p = w.person(600000);
  w.stated(p);
  const file = shadowPathOf(w.path, w.fx.workspaceId);
  const open = (f) => { const db = new Database(file); try { return f(db); } finally { db.close(); } };
  const name = 'payroll_shadow_person_pay';
  open((db) => { older(db, name); db.pragma('user_version = 4'); });
  const before = open((db) => stored(db, name));
  w.answer(p, 'fixed_term');
  assert.deepEqual([w.reaches(p), open((db) => db.pragma('user_version', { simple: true }))], [[['2027-01-01', '2027-03-31']], 5]);
  const now = open((db) => db.prepare(`SELECT rowid AS at, * FROM ${name} ORDER BY rowid`).all());
  assert.deepEqual([now.slice(0, before.length).map(({ ground, ...r }) => r), now.at(-1).ground], [before, 'fixed_term']);
  assert.throws(() => open((db) => db.prepare(`DELETE FROM ${name}`).run()), /append-only/);
});
