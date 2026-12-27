// @ts-nocheck
// Lohn L5, paper 5 slice C through the REST door: whatever reads a first or a last day reads every employment of the person,
// and what the book does not hold stops the person with a name. The francs are worked out here by hand (AHV/IV/EO 10.6 %,
// ALV 2.2 % to 148'200 a year), never by the code under test. SYNTHETIC BY CONSTRUCTION: people, dates and wages are invented.

import test from 'node:test';
import assert from 'node:assert/strict';

import { payrollDeriveAnswer } from '../../dist/core/payroll/checklistDerive.js';
import { claimKindOf } from '../../dist/core/payroll/netClaims.js';
import { key, must, runBook } from './lohn-l4-run-support.mjs';

const ADULT = '1990-04-11';
const book = (t, opts = {}) => {
  const w = runBook(t, { day: '2027-12-20', ...opts });
  const month = (m, more = {}) => { const draftId = w.draft(m); return { draftId, ...w.calculate(draftId, more) }; };
  const release = (m, more = {}) => { const run = month(m, more); w.review(run.draftId); return { ...run, ...w.call('payroll_run_release', { draftId: run.draftId }) }; };
  /** The AHV and ALV a person pays: [wage, amount] of each row, the run's own month first. */
  const own = (answer, id) => Object.fromEntries(['ahv', 'alv'].map((k) => [k, answer.lines.filter((l) => l.employeeId === id && l.origin === 'deduction' && l.code === k).map((l) => [l.baseMinor, l.amountMinor])]));
  const fund = (answer, id) => answer.lines.filter((l) => l.employeeId === id && String(l.code).startsWith('fak')).map((l) => [l.pct, l.baseMinor, l.amountMinor]);
  const problem = (answer, code, id) => answer.flags.find((f) => f.code === code && (id === undefined || f.employeeId === id));
  const dates = (id, employee) => must(w.fx, 'hr_employee_upsert', { employee: { id, ...employee }, idempotencyKey: key() });
  /** Left on `last` and came back on `back`. */
  const returned = (p, last, back) => { dates(p.id, { endsOn: last }); dates(p.id, { startsOn: back, endsOn: null, employmentChange: 'new' }); };
  const bonus = (employeeId, amountMinor, more = {}) => ({ employeeId, employment: 1, wagetypeNumber: '2000', amountMinor, ...more });
  const contract = (kind, name, rates, more = {}) => {
    const { contractId } = w.call('payroll_insurer_set', { record: 'contract', kind, name, validFrom: '2027-01-01', ...more });
    w.call('payroll_insurer_set', { record: 'rates', contractId, year: 2027, rates });
    return contractId;
  };
  return { ...w, month, release, own, fund, problem, dates, returned, bonus, contract };
};

test('left on the 5th and back on the 20th: one month with two parts, 16 of 30 days', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-03-01', amountMinor: 300000, birthDate: ADULT });
  w.returned(p, '2027-03-05', '2027-03-20');
  const march = w.month('2027-03');
  // 5/30 and 11/30 of 3'000.00: 500.00 and 1'100.00.
  assert.deepEqual([w.of(march, p.id).slice(0, 2), w.own(march, p.id)], [[50000, 110000], { ahv: [[160000, -8480]], alv: [[160000, -1760]] }]);
});

test('the days of both employments count for the ALV ceiling, and the first exit is no end of the year', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 1500000, birthDate: ADULT });
  w.returned(p, '2027-01-31', '2027-03-01');
  w.month('2027-01');
  const february = w.month('2027-02', { entries: [w.bonus(w.hire({ startsOn: '2027-02-01', birthDate: ADULT }).id, 1)] });
  const march = w.month('2027-03');
  // 12'350.00 for each 30 days: February has none, March brings its own.
  assert.deepEqual([w.own(february, p.id).alv, w.own(march, p.id).alv, w.problem(march, 'ytd_missing', p.id)], [[], [[1235000, -13585]], undefined]);
});

test('what a changed date means is asked by the run, and only for whoever it is about', (t) => {
  const w = book(t);
  const [p, other] = [1, 2].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
  w.dates(p.id, { startsOn: '2027-01-15' });
  const january = w.month('2027-01');
  const stop = w.problem(january, 'earlier_employment', p.id);
  assert.deepEqual([stop.known, stop.waiting, stop.blocksRelease, w.own(january, other.id).ahv], [[{ startsOn: '2027-01-01', endsOn: null }], [{ startsOn: '2027-01-15', endsOn: null }], true, [[500000, -26500]]]);
});

test('a wage in a month without employment is charged and named; in a year without a day of it the work year is asked', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', endsOn: '2027-01-31', amountMinor: 500000, birthDate: ADULT });
  const gone = w.hire({ startsOn: '2026-01-01', endsOn: '2026-11-30', amountMinor: 500000, birthDate: ADULT });
  w.month('2027-01');
  const february = w.month('2027-02', { entries: [w.bonus(p.id, 100000), w.bonus(gone.id, 100000)] });
  assert.deepEqual([w.own(february, p.id).ahv, w.problem(february, 'paid_without_employment', p.id).months], [[[100000, -5300]], ['2027-02']]);
  assert.deepEqual([w.own(february, gone.id).ahv, w.problem(february, 'late_pay_work_year_missing', gone.id).months, w.problem(february, 'late_pay_work_year_missing', gone.id).blocksRelease], [[], ['2027-02'], true]);
});

test('somebody archived without a last day stops the runs of a year that holds a wage of theirs, until the exit is entered', (t) => {
  const w = book(t);
  const [p, other] = [1, 2].map(() => w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT }));
  w.month('2027-01');
  must(w.fx, 'hr_employee_archive', { employeeId: p.id, idempotencyKey: key() });
  const february = w.month('2027-02');
  assert.deepEqual([w.problem(february, 'archived_without_exit', p.id)?.blocksRelease, w.own(february, other.id).ahv], [true, [[500000, -26500]]]);
});

test('a fund that changes within a month is asked about, or follows the choice of the year', (t) => {
  for (const [choice, fund] of [['ask', []], ['last_day', [['2.5', 500000, 12500]]], ['first_day', [['1.5', 500000, 7500]]]]) {
    const w = book(t);
    w.setting('payroll.fund_change_in_month', choice);
    w.contract('fak', 'FAK Eins', [{ part: 'fak', employerPct: '1.5' }], { validTo: '2027-01-14' });
    w.contract('fak', 'FAK Zwei', [{ part: 'fak', employerPct: '2.5' }], { validFrom: '2027-01-15' });
    const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
    const january = w.month('2027-01');
    assert.deepEqual([w.fund(january, p.id), w.problem(january, 'fund_changed_in_month', p.id)?.days], [fund, choice === 'ask' ? ['2027-01-01', '2027-01-15'] : undefined], choice);
  }
});

test('days without the contract the book otherwise has are a question, and no month is charged without its fund in silence', (t) => {
  const w = book(t);
  w.contract('fak', 'FAK Eins', [{ part: 'fak', employerPct: '1.5' }], { validTo: '2027-01-31' });
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  w.month('2027-01');
  assert.deepEqual([w.problem(w.month('2027-02'), 'insurer_unclear', p.id)?.kind, w.problem(w.read('payroll_run_get', { draftId: w.read('list_payroll_runs', { month: '2027-01' }).runs[0].draftId }), 'insurer_unclear', p.id)], ['fak', undefined]);
});

test('after December the year is named while it does not add up, and a correction of that December settles it', (t) => {
  const w = book(t, { live: true, day: '2028-01-20' });
  const p = w.hire({ startsOn: '2027-11-01', amountMinor: 2000000, birthDate: ADULT });
  w.hire({ startsOn: '2027-11-01', amountMinor: 500000, birthDate: ADULT });
  w.release('2027-11');
  const december = w.release('2027-12');
  const january = w.month('2028-01');
  assert.equal(w.problem(january, 'last_year_not_settled'), undefined);
  // The last day was the 15 December: 45 days have a ceiling of 18'525.00, not 24'700.00.
  w.dates(p.id, { endsOn: '2027-12-15' });
  const again = w.calculate(january.draftId);
  assert.deepEqual([w.problem(again, 'last_year_not_settled').year, w.problem(again, 'last_year_not_settled').runId, w.problem(again, 'last_year_not_settled').people.map((x) => x.employeeId)], ['2027', december.runId, [p.id]]);
  w.payOut('2027-12', [{ employeeId: p.id, netMinor: 1870000 }], '2028-01-20');
  const { draftId } = w.call('payroll_run_correct', { runId: december.runId, reason: 'Austritt nachgetragen' });
  assert.equal(w.own(w.read('payroll_run_get', { draftId }), p.id).alv.reduce((n, [wage]) => n + wage, 0), -617500);
  w.review(draftId);
  w.call('payroll_run_release', { draftId });
  assert.equal(w.problem(w.calculate(january.draftId), 'last_year_not_settled'), undefined);
});

test('beside the wage run: headcount, holidays, the checklists and a claim read every employment', (t) => {
  const w = book(t);
  const count = () => w.read('payroll_year', { year: 2027 }).months.map((m) => m.headcount);
  const before = count();
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  w.returned(p, '2027-03-31', '2027-10-01');
  assert.deepEqual(count().map((n, i) => n - before[i]), [1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1]);
  // 90 and 92 of 365 days, four weeks of five days a year: 9.97.
  assert.equal(w.read('holiday_balance', { year: 2027, employeeId: p.id }).balances[0].entitlementDays, 9.97);
  for (const step of ['register', 'exit_docs']) w.setting(`payroll.checklist_${step}`, 'on');
  const said = (m, last) => ['payroll_new_person', 'payroll_exit'].map((k) => payrollDeriveAnswer(w.ctx(), k, { periodStart: `2027-${m}-01`, periodEnd: `2027-${m}-${last}` }));
  assert.deepEqual([said('01', 31), said('03', 31), said('05', 31), said('10', 31)], [['yes', 'no'], ['no', 'yes'], ['no', 'no'], ['yes', 'no']]);
  // March was the last pay of that employment, whatever began in October.
  assert.deepEqual(['2027-02', '2027-03', '2027-10'].map((m) => claimKindOf(w.ctx(), { employee_id: p.id, claim_month: m })), ['carry_forward', 'exit_claim', 'carry_forward']);
});

test('two employments without a free day between them are one: nobody joined or left', (t) => {
  const w = book(t);
  const p = w.hire({ startsOn: '2027-01-01', amountMinor: 500000, birthDate: ADULT });
  w.returned(p, '2027-05-31', '2027-06-01');
  for (const step of ['register', 'exit_docs']) w.setting(`payroll.checklist_${step}`, 'on');
  assert.deepEqual([['05', '31'], ['06', '30']].map(([m, d]) => ['payroll_new_person', 'payroll_exit'].map((k) => payrollDeriveAnswer(w.ctx(), k, { periodStart: `2027-${m}-01`, periodEnd: `2027-${m}-${d}` }))), [['no', 'no'], ['no', 'no']]);
});
