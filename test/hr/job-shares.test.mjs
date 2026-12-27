// lohn-4 (E02 US-E02.16, Q04 US-Q04.18, Q05 US-Q05.4): a job share counts from a day, and the time before stays as it was.
// The random careers are compared with a calculation that walks every single day. Every person and date is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getEmployee, listEmployees, recordAbsence, upsertEmployee } from '../../dist/core/hr/index.js';
import { jobSharesOf, sharesFrom, shareOn } from '../../dist/core/hr/jobShares.js';
import { getPayrollProfile, holidayBalance, setPayrollProfile, weekdayHours } from '../../dist/core/payroll/profile.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { payrollHandoffExport } from '../../dist/core/payroll/handoff.js';
import { payrollYear } from '../../dist/core/payroll/reports.js';
import { weeklyHoursOn } from '../../dist/core/payroll/inhouse/bookFacts.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, secondWorkspace } from './support.mjs';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const on = (t, day, more = {}) => ({ ...t.ctx, clock: { now: () => `${day}T09:00:00.000Z` }, ...more });
let n = 0;
const key = () => `js-${(n += 1)}`;
const person = (t, day, employmentPct = 100, more = {}) => must(upsertEmployee(on(t, day), { employee: { firstName: 'Rilka', lastName: 'Oststern', employmentPct, startsOn: '2020-01-01', ...more }, idempotencyKey: key() })).employeeId;
const share = (t, day, id, employmentPct, from) => upsertEmployee(on(t, day), { employee: { id, employmentPct, ...(from === undefined ? {} : { employmentPctFrom: from }) }, idempotencyKey: key() });
const text = (list) => list.map((s) => `${s.from ?? 'start'} ${s.pct}`).join(', ');
const shares = (t, id) => text(must(getEmployee(t.ctx, { employeeId: id })).jobShares);
const balance = (t, day, id, year = 2027) => must(holidayBalance(on(t, day), { year, employeeId: id })).balances[0];
const months = (t, day) => must(payrollYear(on(t, day), { year: 2027 })).months.map((m) => m.employmentPctSum);
const setting = (t, k, value) => must(settingsSet(t.ctx, { key: k, value, idempotencyKey: key() }));
const away = (t, id, from, to, more = {}) => must(recordAbsence(t.ctx, { employeeId: id, kind: 'vacation', fromDate: from, toDate: to, idempotencyKey: key(), ...more }));

test('error 4 of the benchmark: 100 per cent until June, 50 from July; the months before stay', () => {
  const t = setup();
  const id = person(t, '2027-01-04');
  assert.equal(balance(t, '2027-12-31', id).entitlementDays, 20);
  const r = must(share(t, '2027-07-01', id, 50));
  assert.deepEqual([r.jobShare, text(r.jobShares), r.employee.employmentPct], [{ from: '2027-07-01', pct: 50, before: 100 }, 'start 100, 2027-07-01 50', 50]);
  const b = balance(t, '2027-12-31', id);
  // 181 days at five days a week, 184 at two and a half: 20 * 181/365 + 10 * 184/365
  assert.deepEqual([b.entitlementDays, b.employmentPct, b.daysAWeek], [14.96, 50, 2.5]);
  assert.deepEqual(months(t, '2027-12-31'), [100, 100, 100, 100, 100, 100, 50, 50, 50, 50, 50, 50]);
  // a week away before and one after: five days and two and a half
  away(t, id, '2027-05-10', '2027-05-14');
  away(t, id, '2027-09-06', '2027-09-10');
  assert.deepEqual([balance(t, '2027-12-31', id).takenDays, balance(t, '2027-12-31', id).balanceDays], [7.5, 7.46]);
  setting(t, 'hr.holiday_day_count', 'full_days');
  assert.deepEqual([balance(t, '2027-12-31', id).entitlementDays, balance(t, '2027-12-31', id).takenDays], [20, 10], 'in days of a full job the share does not matter');
});

test('which day a change counts from: named, today, corrected the same day, asked for, or the whole time', () => {
  const t = setup();
  const id = person(t, '2027-01-04', 80);
  must(share(t, '2027-01-04', id, 60));
  assert.equal(shares(t, id), 'start 60', 'repaired on the day it was entered: never 80');
  must(share(t, '2027-03-01', id, 50, '2027-07-01'));
  assert.equal(must(getEmployee(on(t, '2027-06-30'), { employeeId: id })).employee.employmentPct, 60, 'a day ahead changes nothing yet');
  assert.equal(must(listEmployees(on(t, '2027-07-01'), {})).employees[0].employmentPct, 50, 'and counts by itself when it comes');
  assert.equal(t.store.db.prepare('SELECT employment_pct AS p FROM employee WHERE id = ?').get(id).p, 60);
  must(share(t, '2027-03-01', id, 70));
  assert.equal(shares(t, id), 'start 60, 2027-03-01 70, 2027-07-01 50', 'the entry of today is for July: this one is another change');
  must(share(t, '2027-03-01', id, 75));
  assert.equal(shares(t, id), 'start 60, 2027-03-01 75, 2027-07-01 50', 'corrected the same day');
  must(share(t, '2027-08-01', id, 55, '2027-07-01'));
  assert.equal(shares(t, id), 'start 60, 2027-03-01 75, 2027-07-01 55', 'the same day again: the later word');
  must(share(t, '2027-08-01', id, 90, 'start'));
  assert.equal(shares(t, id), 'start 90');

  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM employee_job_share').get().n;
  for (const [pct, from] of [[90, undefined], [90, 'start']]) assert.equal(must(share(t, '2027-09-01', id, pct, from)).jobShare, undefined);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM employee_job_share').get().n, before, 'the same share makes no row');

  setting(t, 'hr.job_share_change', 'ask');
  const asked = share(t, '2027-09-01', id, 40);
  assert.deepEqual([asked.error, asked.setting], ['job_share_day_missing', 'hr.job_share_change']);
  must(share(t, '2027-09-01', id, 40, '2027-09-01'));
  setting(t, 'hr.job_share_change', 'whole');
  must(share(t, '2027-10-01', id, 30));
  assert.equal(shares(t, id), 'start 30');

  const no = (employee) => { const r = upsertEmployee(on(t, '2027-10-01'), { employee, idempotencyKey: key() }); return [r.error, r.field]; };
  assert.deepEqual(no({ id, employmentPctFrom: '2027-01-01' }), ['invalid_input', 'employmentPctFrom']);
  assert.deepEqual(no({ id, employmentPct: 20, employmentPctFrom: '2027-02-30' }), ['invalid_input', 'employmentPctFrom']);
  assert.deepEqual(no({ firstName: 'A', lastName: 'B', startsOn: '2027-01-01', employmentPct: 20, employmentPctFrom: '2027-01-01' }), ['invalid_input', 'employmentPctFrom']);
  assert.deepEqual(no({ id, employmentPct: 0 }), ['invalid_pct', 'employmentPct']);
});

test('a page that sends the whole record on every save changes no share, also with a change ahead', () => {
  const t = setup();
  const id = person(t, '2027-01-04');
  must(share(t, '2027-02-01', id, 50, '2027-07-01'));
  const { employee } = must(getEmployee(on(t, '2027-05-03'), { employeeId: id }));
  must(upsertEmployee(on(t, '2027-05-03'), { employee: { id, firstName: 'Rilka', lastName: 'Neu', startsOn: employee.startsOn, employmentPct: employee.employmentPct }, idempotencyKey: key() }));
  assert.equal(shares(t, id), 'start 100, 2027-07-01 50');
});

test('hours follow the share of their day; own working days and hours count for the time with the share of today', () => {
  const t = setup();
  const id = person(t, '2027-01-04');
  must(share(t, '2027-07-01', id, 50));
  assert.deepEqual([weeklyHoursOn(on(t, '2027-08-02'), id, '2027-06-30'), weeklyHoursOn(on(t, '2027-08-02'), id, '2027-07-01')], [42, 21]);
  assert.equal(weekdayHours(on(t, '2027-08-02'), id, must(getEmployee(t.ctx, { employeeId: id })).jobShares, '2027-07-31')(1), 21 / 2.5 * 0.5);
  must(setPayrollProfile(on(t, '2027-08-02'), { employeeId: id, profile: { workDays: 'mon,tue,wed-am' }, idempotencyKey: key() }));
  away(t, id, '2027-03-01', '2027-03-01'); // a Monday at 100 per cent
  away(t, id, '2027-07-05', '2027-07-05'); // a Monday at 50, before the working days were entered
  assert.equal(balance(t, '2027-12-31', id).takenDays, 2, 'one whole day each');
  away(t, id, '2027-07-08', '2027-07-08'); // a Thursday nobody works
  away(t, id, '2027-03-04', '2027-03-04'); // a Thursday at 100 per cent
  assert.equal(balance(t, '2027-12-31', id).takenDays, 3);
});

test('the yearly table reads the last day worked in the month', () => {
  const t = setup();
  const id = person(t, '2027-01-04', 100, { endsOn: '2027-04-10' });
  must(share(t, '2027-01-04', id, 40, '2027-02-15'));
  must(share(t, '2027-01-04', id, 10, '2027-04-11'));
  assert.deepEqual(months(t, '2027-12-31').slice(0, 5), [100, 40, 40, 0, 0], 'month_end is the default basis');
  setting(t, 'payroll.headcount_basis', 'any_day');
  assert.equal(months(t, '2027-12-31')[3], 40, 'left on the 10th: the share of the 10th');
});

test('random careers: holidays and table against a walk over every single day', () => {
  let walked = 0;
  let seed = 7;
  const rnd = (k) => ((seed = (seed * 48271) % 2147483647) % k);
  const day = (i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10);
  for (let c = 0; c < 25; c += 1) {
    const t = setup();
    const id = person(t, '2026-12-01', 100, { startsOn: '2026-06-01', ...(rnd(3) === 0 ? { endsOn: day(200 + rnd(160)) } : {}) });
    const said = [{ from: null, pct: 100 }];
    for (let k = rnd(5); k > 0; k -= 1) {
      const pct = 10 + rnd(90);
      const from = rnd(6) === 0 ? 'start' : day(rnd(365));
      const entered = ['2026-12-15', '2027-06-30'][rnd(2)];
      must(share(t, entered, id, pct, from));
      if (from === 'start') said.splice(0, said.length, ...said.filter((s) => s.from !== null && s.from > entered)); // what lies ahead stays
      said.push({ from: from === 'start' ? null : from, pct });
    }
    const pctOn = (d) => said.reduce((best, s) => (s.from !== null && s.from > d ? best : best === null || (s.from ?? '') >= (best.from ?? '') ? s : best), null).pct;
    for (let k = 0; k < 4; k += 1) { const a = rnd(350); recordAbsence(t.ctx, { employeeId: id, kind: 'vacation', fromDate: day(a), toDate: day(a + rnd(12)), idempotencyKey: key() }); }
    const gone = t.store.db.prepare('SELECT ends_on AS e FROM employee WHERE id = ?').get(id).e;
    const free = new Set(['2027-01-01', '2027-05-06', '2027-08-01', '2027-12-25']);
    const absences = t.store.db.prepare("SELECT from_date AS f, to_date AS u FROM absence WHERE employee_id = ? AND status = 'recorded'").all(id);
    walked += absences.length;
    let right = 0;
    let taken = 0;
    const month = Array(12).fill(0);
    for (let i = 0; i < 365; i += 1) {
      const d = day(i);
      const p = pctOn(d) / 100;
      const weekday = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (gone === null || d <= gone) right += (4 * 5 * p) / 365;
      if (weekday % 6 !== 0 && !free.has(d) && absences.some((a) => a.f <= d && a.u >= d)) taken += p;
      if (d.slice(0, 7) !== day(i + 1).slice(0, 7) && (gone === null || d <= gone)) month[Number(d.slice(5, 7)) - 1] = pctOn(d);
    }
    const b = balance(t, '2027-12-31', id);
    assert.ok(Math.abs(b.entitlementDays - right) < 0.0051 && Math.abs(b.takenDays - taken) < 0.0051, JSON.stringify({ c, said, b, right, taken }));
    assert.deepEqual(months(t, '2027-12-31'), month);
  }
  assert.ok(walked > 50, `holidays were compared: ${walked}`);
});

test('look 1: a change without a day never rewrites a repair of the past, nor takes back a change ahead', () => {
  const t = setup();
  const id = person(t, '2027-01-04');
  must(share(t, '2027-07-01', id, 50));
  assert.equal(must(share(t, '2027-08-05', id, 80, '2027-05-01')).jobShare.before, 100, 'the share of that day until now');
  assert.equal(t.store.db.prepare('SELECT employment_pct AS p FROM employee WHERE id = ?').get(id).p, 50, 'the record keeps the share of today');
  assert.deepEqual(must(share(t, '2027-08-05', id, 60)).jobShare, { from: '2027-08-05', pct: 60, before: 50 });
  assert.equal(shares(t, id), 'start 100, 2027-05-01 80, 2027-07-01 50, 2027-08-05 60');

  const fresh = person(t, '2027-03-01', 80);
  must(share(t, '2027-03-01', fresh, 50, '2027-07-01'));
  must(share(t, '2027-03-01', fresh, 60));
  assert.equal(shares(t, fresh), 'start 60, 2027-07-01 50', 'the typing error is gone, the change ahead stays');
  must(share(t, '2027-04-01', fresh, 90, 'start'));
  setting(t, 'hr.job_share_change', 'whole');
  must(share(t, '2027-04-02', fresh, 70));
  assert.equal(shares(t, fresh), 'start 70, 2027-07-01 50');
  must(share(t, '2027-04-02', fresh, 70, '2027-07-01'));
  assert.equal(balance(t, '2027-12-31', fresh).entitlementDays, 14, 'taken back with the share before it');
  setting(t, 'hr.job_share_change', 'ask');
  assert.equal(share(t, '2027-04-02', fresh, 65).error, 'job_share_day_missing', 'also on the day of another entry');
});

test('look 1: the order in which two changes ahead are said does not matter', () => {
  const t = setup();
  const [a, b] = [person(t, '2027-01-04'), person(t, '2027-01-04')];
  must(share(t, '2027-06-01', a, 50, '2027-07-01'));
  must(share(t, '2027-06-01', a, 100, '2027-10-01'));
  must(share(t, '2027-06-01', b, 100, '2027-10-01'));
  assert.equal(must(share(t, '2027-06-01', b, 100, '2027-10-01')).jobShare, undefined, 'said twice');
  must(share(t, '2027-06-01', b, 50, '2027-07-01'));
  assert.equal(shares(t, b), shares(t, a));
  assert.deepEqual([balance(t, '2027-12-31', a).entitlementDays, balance(t, '2027-12-31', b).entitlementDays], [17.48, 17.48]);
});

test('look 1: working days and hours entered for the new share say nothing about the time before it', () => {
  const t = setup();
  const profile = (day, id, data) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, idempotencyKey: key() }));
  const list = (id) => must(getEmployee(t.ctx, { employeeId: id })).jobShares;
  // entered after the change: the hours of June are those of June, for the hand-off and for the accident code
  const id = person(t, '2027-01-04');
  must(share(t, '2027-07-01', id, 15));
  profile('2027-07-02', id, { weeklyHours: 6.3 });
  assert.deepEqual(['2027-06-30', '2027-07-01', '2027-07-02'].map((d) => weeklyHoursOn(on(t, '2027-08-02'), id, d)), [42, 6.3, 6.3]);
  assert.equal(weekdayHours(t.ctx, id, list(id), '2027-06-30')(1), 8.4);

  // prepared ahead: the share first, then its days; entered in the other order, what was true for that day is said again
  setting(t, 'hr.dated_changes', 'on');
  for (const [first, day] of [['share'], ['profile', '2027-06-15'], ['a day before', '2027-06-14']]) {
    const p = person(t, '2027-01-04');
    if (day !== undefined) profile(day, p, { workDays: 'mon,tue,wed-am' });
    must(share(t, '2027-06-15', p, 50, '2027-07-01'));
    if (day !== undefined) {
      profile('2027-06-15', p, { residenceMunicipality: 'Thun' }); // a save between copies the days along: no new word
      must(setPayrollProfile(on(t, '2027-06-15'), { employeeId: p, profile: { workDays: null }, ...(day === '2027-06-15' ? {} : { validFrom: day }), idempotencyKey: key() }));
    }
    const r = must(setPayrollProfile(on(t, '2027-06-15'), { employeeId: p, profile: { workDays: 'mon,tue,wed-am' }, forJobShare: 50, idempotencyKey: key() }));
    assert.equal(r.forJobShare, 50, first);
    away(t, p, '2027-05-17', '2027-05-21');
    for (const today of ['2027-06-20', '2027-07-02', '2027-12-31']) assert.deepEqual([balance(t, today, p).entitlementDays, balance(t, today, p).takenDays], [14.96, 5], `${first} ${today}`);
  }
  // hours that fit the share of their own day stay where they are
  const q = person(t, '2027-01-04');
  must(share(t, '2027-06-01', q, 50, '2027-07-01'));
  profile('2027-06-01', q, { workDays: 'mon,tue,wed,thu' });
  assert.equal(balance(t, '2027-06-20', q).entitlementDays, 16, 'four days, and they stand until others are entered');
  // next year, asked before it begins
  const r = person(t, '2027-01-04');
  must(share(t, '2027-12-01', r, 50, '2028-01-01'));
  const next = balance(t, '2027-12-15', r, 2028);
  assert.deepEqual([next.employmentPct, next.daysAWeek, next.entitlementDays], [50, 2.5, 10]);
});

test('look 2: a plan put off, two plans at once, a named day, and a year that is over', () => {
  const t = setup();
  const profile = (day, id, data, validFrom) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...(validFrom === undefined ? {} : { validFrom }), idempotencyKey: key() }));
  const figures = (day, id, year = 2027) => { const b = balance(t, day, id, year); return [b.entitlementDays, b.takenDays]; };
  const may = (id) => away(t, id, '2027-05-17', '2027-05-21');

  const off = person(t, '2027-01-04');
  may(off);
  must(share(t, '2027-06-15', off, 15, '2027-07-01'));
  profile('2027-06-15', off, { weeklyHours: 6.3 });
  must(share(t, '2027-06-21', off, 100, '2027-07-01'));
  must(share(t, '2027-06-21', off, 15, '2027-09-01'));
  assert.deepEqual(['2027-03-31', '2027-07-31', '2027-09-01'].map((d) => weeklyHoursOn(on(t, '2027-10-01'), off, d)), [42, 42, 6.3], 'put off: the hours wait with it');
  assert.deepEqual(figures('2027-12-31', off), [Math.round((20 * 243 + 3 * 122) / 365 * 100) / 100, 5]);
  must(share(t, '2027-06-22', off, 100, '2027-09-01'));
  assert.deepEqual([weeklyHoursOn(on(t, '2027-10-01'), off, '2027-09-30'), ...figures('2027-12-31', off)], [42, 20, 5], 'called off: they count nowhere');

  const two = person(t, '2027-01-04');
  may(two);
  must(share(t, '2027-06-15', two, 50, '2027-07-01'));
  must(share(t, '2027-06-15', two, 80, '2027-10-01'));
  profile('2027-06-15', two, { workDays: 'mon,tue,wed-am' });
  profile('2027-06-16', two, { workDays: 'mon,tue,wed,thu' });
  for (const today of ['2027-06-17', '2027-08-01', '2027-12-31']) assert.deepEqual(figures(today, two), [Math.round((20 * 181 + 10 * 92 + 16 * 92) / 365 * 100) / 100, 5], today);

  const back = person(t, '2027-01-04');
  must(share(t, '2027-07-01', back, 50));
  must(share(t, '2028-01-01', back, 100));
  profile('2028-02-01', back, { workDays: 'mon,tue,wed,thu' });
  assert.equal(figures('2028-02-02', back)[0], 14.96, 'a first profile of the year after changes no year that is over');

  setting(t, 'hr.dated_changes', 'on');
  const named = person(t, '2027-01-04');
  must(share(t, '2027-02-01', named, 50, '2027-07-01'));
  profile('2027-02-01', named, { weeklyHours: 25 }, '2027-03-01');
  assert.equal(weeklyHoursOn(on(t, '2027-08-01'), named, '2027-03-31'), 25, 'the day somebody named holds');
});

test('look 3: working days keep the share they were agreed for, whatever happens to the plan', () => {
  const t = setup();
  const save = (day, id, data, more = {}) => setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...more, idempotencyKey: key() });
  const plan = (pct = 50, data = { workDays: 'mon,tue,wed-am' }, baseline) => {
    const id = person(t, '2027-01-04');
    if (baseline !== undefined) must(save('2027-01-04', id, baseline));
    away(t, id, '2027-05-17', '2027-05-21');
    must(share(t, '2027-06-15', id, pct, '2027-07-01'));
    assert.equal(must(save('2027-06-15', id, data)).forJobShare, pct);
    return id;
  };
  const end = (id, year = 2027, day = '2028-06-01') => { const b = balance(t, day, id, year); return [b.entitlementDays, b.takenDays]; };
  const hours = (id, ...days) => days.map((d) => weeklyHoursOn(t.ctx, id, d));

  // a later share takes nothing from closed months
  const later = plan(55, { workDays: 'mon,tue,wed' });
  const nbu = plan(20, { weeklyHours: 7.5 });
  const was = [end(later, 2027, '2028-02-01'), hours(nbu, '2027-07-31', '2027-12-31')];
  must(share(t, '2028-02-01', later, 60, '2028-03-01'));
  must(share(t, '2028-02-01', nbu, 18, '2028-03-01'));
  assert.deepEqual([end(later, 2027, '2028-02-01'), end(later, 2027, '2028-04-01'), hours(nbu, '2027-07-31', '2027-12-31')], [was[0], was[0], was[1]]);

  // called off, on the same day, a day later or as never been; then another field is saved
  for (const [day, from] of [['2027-06-15', '2027-07-01'], ['2027-06-21', '2027-07-01'], ['2027-07-10', 'start']]) {
    for (const baseline of [undefined, { workDays: 'mon,tue,wed,thu,fri' }]) {
      const id = plan(50, undefined, baseline);
      must(share(t, day, id, 100, from));
      assert.deepEqual(end(id, 2027, '2027-12-31'), [20, 5], `${day} ${from}`);
      must(save('2027-07-25', id, { residenceMunicipality: 'Thun' }));
      assert.deepEqual(end(id, 2027, '2027-12-31'), [20, 5], 'saving something else does not bring the days back');
      assert.equal(must(save('2027-07-26', id, { workDays: 'mon,tue' }, { validFrom: '2027-07-26' })).forJobShare, undefined);
    }
  }

  // put forward before the day the profile was saved
  const forward = plan(15, { weeklyHours: 6.3 }, { weeklyHours: 42 });
  must(share(t, '2027-06-21', forward, 15, '2027-05-01'));
  assert.deepEqual(hours(forward, '2027-04-30', '2027-05-01', '2027-07-01'), [42, 6.3, 6.3]);

  // only the days were entered, the hours of January stand: the days decide
  assert.deepEqual(end(plan(50, undefined, { weeklyHours: 42 })), [14.96, 5]);

  // a named day holds, also when it is today; and the accident flag speaks of the hours that count
  setting(t, 'hr.dated_changes', 'on');
  const named = person(t, '2027-01-04');
  must(share(t, '2027-01-20', named, 50, '2027-07-01'));
  must(save('2027-02-01', named, { weeklyHours: 25 }, { validFrom: '2027-02-01' }));
  assert.deepEqual(hours(named, '2027-02-28'), [25]);
  const seen = plan(15, { weeklyHours: 6.3 });
  const flag = (day) => must(getPayrollProfile(on(t, day), { employeeId: seen })).profile;
  const [june, july] = [flag('2027-06-20'), flag('2027-07-01')];
  assert.deepEqual([june.weeklyHours, june.nbuBelow8Hours, june.forJobShare, june.workingTimeAhead], [42, false, undefined, [{ forJobShare: 15, from: '2027-07-01', weeklyHours: 6.3 }]]);
  assert.deepEqual([july.weeklyHours, july.nbuBelow8Hours, july.forJobShare, july.workingTimeAhead], [6.3, true, 15, undefined]);

  for (const [more, reason] of [[{ forJobShare: 33 }, /lies ahead/], [{ forJobShare: 15, validFrom: '2027-06-16' }, /not both/]]) {
    const r = save('2027-06-16', seen, { weeklyHours: 6 }, more);
    assert.deepEqual([r.error, r.field], ['invalid_input', 'forJobShare']);
    assert.match(r.reason, reason);
  }
  assert.equal(must(save('2027-06-16', seen, { weeklyHours: 6 }, { forJobShare: null })).forJobShare, undefined);
  assert.deepEqual(hours(seen, '2027-06-20'), [6], 'said: from its own day');
});

test('look 4: a plan never mixes with today, and nothing leaves a year that is over', () => {
  const t = setup();
  const save = (day, id, data, more = {}) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...more, idempotencyKey: key() }));
  const end = (id, year = 2027, day = '2027-12-31') => { const b = balance(t, day, id, year); return [b.entitlementDays, b.takenDays]; };
  const hours = (id, ...days) => days.map((d) => weeklyHoursOn(t.ctx, id, d));
  const plan = (pct, data, baseline) => {
    const id = person(t, '2026-01-05');
    if (baseline !== undefined) save('2027-01-04', id, baseline);
    away(t, id, '2027-05-17', '2027-05-21');
    must(share(t, '2027-06-15', id, pct, '2027-07-01'));
    assert.equal(save('2027-06-15', id, data).forJobShare, pct);
    return id;
  };
  const days = { workDays: 'mon,tue,wed-am' };
  const five = { workDays: 'mon,tue,wed,thu,fri', weeklyHours: 42 };

  // one of the two fields said for today while the plan waits
  const a = plan(50, days, five);
  assert.equal(save('2027-06-21', a, { weeklyHours: 41 }).forJobShare, undefined);
  assert.deepEqual([end(a, 2027, '2027-06-22'), end(a)], [[14.96, 5], [14.96, 5]]);
  const b = plan(15, { weeklyHours: 6.3 });
  save('2027-06-21', b, { workDays: 'mon,tue,wed,thu,fri' });
  assert.deepEqual(hours(b, '2027-03-31', '2027-06-30', '2027-07-01'), [42, 42, 6.3]);
  // the plan called off, or over again, then the hours of today
  const c = plan(50, days, five);
  must(share(t, '2027-06-25', c, 100, '2027-07-01'));
  save('2027-08-02', c, { weeklyHours: 41 });
  assert.deepEqual(end(c), [20, 5]);
  const d = plan(50, days, five);
  must(share(t, '2027-06-25', d, 100, '2027-10-01'));
  save('2027-07-20', d, { residenceMunicipality: 'Thun' });
  save('2027-08-02', d, { weeklyHours: 20 }); // for the 50 that hold in August
  assert.deepEqual(hours(d, '2027-06-30', '2027-07-31', '2027-08-02', '2027-10-01'), [42, 21, 20, 42]);
  save('2027-11-02', d, { weeklyHours: 41 });
  assert.deepEqual(end(d), [17.48, 5]);
  // two plans do not share their hours, and a plan that changes in height takes the same days when they are said again
  const e = plan(50, { weeklyHours: 21 });
  must(share(t, '2027-06-16', e, 80, '2027-10-01'));
  save('2027-06-16', e, { workDays: 'mon,tue,wed,thu' });
  assert.deepEqual(hours(e, '2027-07-01', '2027-10-01'), [21, 33.6]);
  const f = plan(20, { weeklyHours: 7.9 });
  must(share(t, '2027-06-16', f, 21, '2027-07-01'));
  assert.equal(save('2027-06-16', f, { weeklyHours: 7.9 }).forJobShare, 21);
  assert.deepEqual(hours(f, '2027-06-30', '2027-07-01'), [42, 7.9]);

  // the same days for the new share too: the old ones stay where they were true
  const g = person(t, '2026-01-05', 50);
  save('2026-01-05', g, { workDays: 'mon,tue,wed,thu,fri', weeklyHours: 7.5 });
  const closed = end(g, 2026, '2027-01-10');
  must(share(t, '2027-06-15', g, 80, '2027-07-01'));
  save('2027-06-15', g, { workDays: 'mon,tue,wed,thu,fri', weeklyHours: 7.5 }, { forJobShare: 80 });
  assert.deepEqual([end(g, 2026, '2027-08-01'), hours(g, '2026-06-30', '2027-08-01')], [closed, [7.5, 7.5]]);
});

test('look 4: the hand-off says what counts on its day, and names the plan as a change when its day has come', () => {
  const t = setup();
  setting(t, 'payroll.export_missing_ahv', 'allow');
  const exported = (day) => {
    const r = must(payrollHandoffExport(on(t, day), { format: 'json', month: day.slice(0, 7), idempotencyKey: key() }));
    return JSON.parse(Buffer.from(must(getFileContent(t.ctx, { fileId: r.artifactDocumentId })).contentBase64, 'base64').toString('utf8'));
  };
  const seen = ({ employees: [e], mutations }) => [e.employmentPct, e.payroll.weeklyHours, (mutations ?? []).flatMap((m) => m.changes ?? []).map((c) => [c.field, c.old, c.new])];
  const id = person(t, '2027-01-04');
  must(setPayrollProfile(on(t, '2027-01-04'), { employeeId: id, profile: { weeklyHours: 42 }, idempotencyKey: key() }));
  exported('2027-05-20');
  must(share(t, '2027-06-15', id, 15, '2027-07-01'));
  must(setPayrollProfile(on(t, '2027-06-15'), { employeeId: id, profile: { weeklyHours: 6.3 }, idempotencyKey: key() }));
  assert.deepEqual(seen(exported('2027-06-20')), [100, 42, []]);
  assert.deepEqual(seen(exported('2027-07-20')), [15, 6.3, [['employmentPct', 100, 15], ['weeklyHours', 42, 6.3]]]);
  must(share(t, '2027-08-01', id, 100));
  assert.deepEqual(seen(exported('2027-08-20')), [100, 42, [['employmentPct', 15, 100], ['weeklyHours', 6.3, 42]]]);
});

test('look 5: the plan put forward past a word for today, a named day, a first word that comes late, the same share twice', () => {
  const t = setup();
  const save = (day, id, data, more = {}) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...more, idempotencyKey: key() }));
  const right = (id) => balance(t, '2027-12-31', id).entitlementDays;
  const hours = (id, ...days) => days.map((d) => weeklyHoursOn(t.ctx, id, d));
  const ground = (from = '2027-07-01') => {
    const id = person(t, '2027-01-04');
    save('2027-01-04', id, { workDays: 'mon,tue,wed,thu,fri', weeklyHours: 42 });
    must(share(t, '2027-06-15', id, 50, from));
    save('2027-06-15', id, { workDays: 'mon,tue,wed-am', weeklyHours: 21 });
    return id;
  };

  // 41 hours said for 100 per cent; the plan is put forward to that very day, and to a day before it
  const a = ground();
  save('2027-06-21', a, { weeklyHours: 41 });
  must(share(t, '2027-06-21', a, 50, '2027-06-21'));
  assert.deepEqual(hours(a, '2027-06-20', '2027-06-21', '2027-12-31'), [42, 21, 21]);
  assert.equal(right(a), 14.68); // 171 days at five a week, 194 at two and a half
  const b = ground('2027-08-01');
  save('2027-07-01', b, { weeklyHours: 41 });
  must(share(t, '2027-07-12', b, 50, '2027-07-01'));
  assert.deepEqual([hours(b, '2027-06-30', '2027-07-31'), right(b)], [[42, 21], 14.96]);
  const c = ground();
  must(share(t, '2027-07-10', c, 50, 'start'));
  assert.deepEqual([hours(c, '2027-07-10', '2027-12-31'), right(c)], [[21, 21], 10]);

  // only the days are said, for a day or for no share: the hours of the plan do not stay behind
  for (const more of [{ validFrom: '2027-07-20' }, { forJobShare: null }]) {
    const id = ground();
    save('2027-07-20', id, { workDays: 'thu,fri,wed-pm' }, more);
    assert.deepEqual(hours(id, '2027-07-31'), [21]);
    must(share(t, '2027-09-20', id, 100, '2027-10-01'));
    assert.deepEqual(hours(id, '2027-06-30', '2027-10-31'), [42, 42]);
  }
  setting(t, 'hr.dated_changes', 'on');
  const d = ground();
  save('2027-06-16', d, { workDays: 'mon,tue,wed-pm' }, { validFrom: '2027-08-01' });
  must(share(t, '2027-06-20', d, 100, '2027-07-01'));
  assert.deepEqual(hours(d, '2027-07-31', '2027-08-31'), [42, 42]);

  // the first word about hours comes after a version that said nothing: the months before stay, and the view says the same
  const e = person(t, '2027-01-04');
  must(share(t, '2027-03-01', e, 20));
  save('2027-04-05', e, { residenceMunicipality: 'Thun' });
  save('2027-09-01', e, { weeklyHours: 7.5 });
  assert.deepEqual(hours(e, '2027-04-30', '2027-05-31', '2027-09-01'), [8.4, 8.4, 7.5]);
  assert.equal(must(getPayrollProfile(on(t, '2027-09-01'), { employeeId: e, asOf: '2027-05-31' })).profile.weeklyHours, 8.4);

  // 50 per cent a second time, only its days said: the last hours said for 50 come along, not the first
  const f = person(t, '2027-01-04');
  must(share(t, '2027-01-10', f, 50, '2027-02-01'));
  save('2027-01-10', f, { weeklyHours: 19 });
  save('2027-03-01', f, { weeklyHours: 21.5 });
  must(share(t, '2027-05-20', f, 100, '2027-06-01'));
  must(share(t, '2027-07-01', f, 50, '2027-10-01'));
  assert.equal(save('2027-07-02', f, { workDays: 'mon,tue,wed-am' }).forJobShare, 50);
  assert.deepEqual(hours(f, '2027-02-28', '2027-03-31', '2027-07-31', '2027-10-31'), [19, 21.5, 42, 21.5]);
});

test('look 5: another field named ahead announces no days or hours of the plan', () => {
  for (const off of [false, true]) {
    const t = setup();
    setting(t, 'payroll.export_missing_ahv', 'allow');
    setting(t, 'hr.dated_changes', 'on');
    const id = person(t, '2027-01-04');
    const save = (day, data, more = {}) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...more, idempotencyKey: key() }));
    save('2027-01-04', { weeklyHours: 42 });
    must(payrollHandoffExport(on(t, '2027-05-20'), { format: 'json', month: '2027-05', idempotencyKey: key() }));
    must(share(t, '2027-06-15', id, 50, '2027-07-01'));
    save('2027-06-15', { weeklyHours: 21, workDays: 'mon,tue,wed-am' });
    save('2027-06-16', { residenceMunicipality: 'Thun' }, { validFrom: '2027-08-01' });
    if (off) must(share(t, '2027-06-17', id, 100, '2027-07-01'));
    const r = must(payrollHandoffExport(on(t, '2027-06-20'), { format: 'json', month: '2027-06', idempotencyKey: key() }));
    const file = JSON.parse(Buffer.from(must(getFileContent(t.ctx, { fileId: r.artifactDocumentId })).contentBase64, 'base64').toString('utf8'));
    const own = file.mutations.filter((m) => m.id === id).flatMap((m) => m.changes ?? []);
    assert.deepEqual(own.map((c) => [c.field, c.new, c.validFrom]), [['residenceMunicipality', 'Thun', '2027-08-01']]);
  }
});

test('looks 6 and 7: an early entry is put right by saying what was true, and no year before moves', () => {
  const t = setup();
  const save = (day, id, data, more = {}) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...more, idempotencyKey: key() }));
  const hours = (id, ...days) => days.map((d) => weeklyHoursOn(t.ctx, id, d));
  for (const dated of [false, true]) {
    if (dated) setting(t, 'hr.dated_changes', 'on');
    const right = dated ? { validFrom: '2027-06-14' } : {};
    // five short days at 50 per cent, true since the year before; the new hours typed a day before the share was planned
    const a = person(t, '2026-01-05', 50);
    save('2026-01-05', a, { workDays: 'mon,tue,wed,thu,fri' });
    away(t, a, '2027-05-10', '2027-05-14');
    const closed = must(holidayBalance(on(t, '2027-01-10'), { year: 2026, employeeId: a })).balances[0];
    save('2027-06-14', a, { weeklyHours: 33.6 });
    must(share(t, '2027-06-15', a, 80, '2027-07-01'));
    save('2027-06-15', a, { weeklyHours: 33.6 }, { forJobShare: 80 });
    save('2027-06-15', a, { weeklyHours: null }, right);
    assert.deepEqual(balance(t, '2027-08-01', a, 2026), closed);
    assert.equal(balance(t, '2027-06-20', a).takenDays, 5);
    assert.deepEqual(hours(a, '2027-06-13', '2027-06-14', '2027-06-15', '2027-07-01'), [21, dated ? 21 : 33.6, 21, 33.6]);
    // the other field: 7.5 hours at 20 per cent, only the days typed early
    const b = person(t, '2026-01-05', 20);
    save('2026-01-05', b, { weeklyHours: 7.5 });
    save('2027-06-14', b, { workDays: 'mon,tue,wed-am' });
    must(share(t, '2027-06-15', b, 50, '2027-07-01'));
    save('2027-06-15', b, { workDays: 'mon,tue,wed-am' }, { forJobShare: 50 });
    save('2027-06-15', b, { workDays: null }, right);
    assert.deepEqual(hours(b, '2026-06-30', '2027-05-31', '2027-06-20', '2027-07-01'), [7.5, 7.5, 7.5, 21]);
    assert.equal(balance(t, '2027-06-20', b, 2026).entitlementDays, 4);
  }
  // the profile asked for another day answers with the share of that day
  const c = person(t, '2027-01-04');
  save('2027-01-04', c, { residenceMunicipality: 'Thun' });
  must(share(t, '2027-07-01', c, 15));
  const view = (asOf) => { const p = must(getPayrollProfile(on(t, '2027-07-10'), { employeeId: c, asOf })).profile; return [p.weeklyHours, p.nbuBelow8Hours]; };
  assert.deepEqual([view('2027-05-31'), view('2027-07-10')], [[42, false], [6.3, true]]);
});

test('look 8: the first profile, a new share and its days on one day; a cure kept when the share is put forward; the hand-off after a cure', () => {
  const t = setup();
  const save = (day, id, data, more = {}) => must(setPayrollProfile(on(t, day), { employeeId: id, profile: data, ...more, idempotencyKey: key() }));
  const hours = (id, ...days) => days.map((d) => weeklyHoursOn(t.ctx, id, d));
  for (const more of [{}, { validFrom: '2027-07-01' }, { forJobShare: null }, { forJobShare: 50 }]) {
    const a = person(t, '2026-01-05');
    away(t, a, '2027-05-10', '2027-05-14');
    save('2027-07-01', a, { workDays: 'mon,tue,wed,thu', weeklyHours: 36 });
    must(share(t, '2027-07-01', a, 50));
    save('2027-07-01', a, { workDays: 'mon,tue,wed-am', weeklyHours: 21 }, more);
    assert.deepEqual(hours(a, '2027-05-31', '2027-07-01'), [36, 21]);
    assert.deepEqual([balance(t, '2027-12-31', a).entitlementDays, balance(t, '2027-12-31', a).takenDays], [12.98, 4]);
  }
  // the first entry was early and is put right for its day; then the share is put forward to that day
  setting(t, 'hr.dated_changes', 'on');
  setting(t, 'payroll.export_missing_ahv', 'allow');
  const b = person(t, '2027-01-04');
  save('2027-06-14', b, { weeklyHours: 21 });
  must(share(t, '2027-06-15', b, 50, '2027-07-01'));
  save('2027-06-15', b, { weeklyHours: 21 }, { forJobShare: 50 });
  save('2027-06-15', b, { weeklyHours: 40 }, { validFrom: '2027-06-14' });
  assert.deepEqual(hours(b, '2027-05-31', '2027-06-30', '2027-07-01'), [40, 40, 21]);
  must(share(t, '2027-06-16', b, 50, '2027-06-14'));
  assert.deepEqual(hours(b, '2027-05-31'), [40]);
  // 33 hours for July, put right: the hand-off names what holds, once, or nothing
  for (const [right, expected] of [[null, []], [20, [20]]]) {
    const u = setup();
    setting(u, 'hr.dated_changes', 'on');
    setting(u, 'payroll.export_missing_ahv', 'allow');
    const c = person(u, '2027-01-04');
    const at = (day, data, more = {}) => must(setPayrollProfile(on(u, day), { employeeId: c, profile: data, ...more, idempotencyKey: key() }));
    at('2027-01-04', { residenceMunicipality: 'Thun' });
    must(payrollHandoffExport(on(u, '2027-05-20'), { format: 'json', month: '2027-05', idempotencyKey: key() }));
    at('2027-06-01', { weeklyHours: 33 }, { validFrom: '2027-07-01' });
    at('2027-06-02', { weeklyHours: right }, { validFrom: '2027-07-01' });
    const r = must(payrollHandoffExport(on(u, '2027-06-20'), { format: 'json', month: '2027-06', idempotencyKey: key() }));
    const file = JSON.parse(Buffer.from(must(getFileContent(u.ctx, { fileId: r.artifactDocumentId })).contentBase64, 'base64').toString('utf8'));
    assert.deepEqual((file.mutations ?? []).flatMap((m) => m.changes ?? []).filter((x) => x.field === 'weeklyHours').map((x) => x.new), expected);
  }
});

test('append-only, a repeated call, rights and the other company', () => {
  const t = setup();
  const id = person(t, '2027-01-04');
  const input = { employee: { id, employmentPct: 50 }, idempotencyKey: 'once' };
  const first = must(upsertEmployee(on(t, '2027-07-01'), input));
  assert.deepEqual(must(upsertEmployee(on(t, '2027-08-01'), input)), first);
  assert.equal(shares(t, id), 'start 100, 2027-07-01 50');
  for (const sql of ['UPDATE employee_job_share SET pct = 10', 'DELETE FROM employee_job_share']) assert.throws(() => t.store.db.exec(sql), /append_only/);
  const other = secondWorkspace(t);
  const octx = other.ctx ?? other;
  assert.equal(upsertEmployee(octx, { employee: { id, employmentPct: 10 }, idempotencyKey: key() }).error, 'not_found');
  assert.deepEqual(jobSharesOf(octx, [{ id, employment_pct: 77 }]).get(id), [{ from: null, pct: 77 }], 'no row of another company is read');
  assert.equal(shareOn(sharesFrom([{ valid_from: null, pct: 5 }]), '1990-01-01'), 5);
});

test('book generation 75: a book from before gives every person the share of the record since the beginning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-job-share-'));
  try {
    const t = setup();
    const id = person(t, '2027-01-04', 62.5);
    const file = join(dir, 'till.db');
    const { writeFileSync } = process.getBuiltinModule('node:fs');
    const step = DATA_MIGRATIONS.find((m) => m.name.startsWith('e02-job-share'));
    t.store.db.exec('DROP TABLE employee_job_share');
    t.store.db.pragma(`user_version = ${step.generation - 1}`);
    const old = JSON.stringify(t.store.db.prepare('SELECT * FROM employee').all());
    writeFileSync(file, t.store.db.serialize());
    const store = new SqliteStore({ location: file, clock: t.ctx.clock });
    assert.equal(JSON.stringify(store.db.prepare('SELECT * FROM employee').all()), old);
    assert.deepEqual(store.db.prepare('SELECT employee_id, seq, valid_from, pct, entered_on, entered_by FROM employee_job_share').all(), [{ employee_id: id, seq: 1, valid_from: null, pct: 62.5, entered_on: null, entered_by: null }]);
    const again = { ...t, store, ctx: { ...t.ctx, store } };
    must(share(again, '2027-07-01', id, 50));
    assert.equal(text(jobSharesOf(again.ctx, [{ id, employment_pct: 50 }]).get(id)), 'start 62.5, 2027-07-01 50');
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
