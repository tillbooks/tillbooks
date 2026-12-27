// Q04 US-Q04.17, .18: the days of an absence, counted once and right, in the holiday balance and in the hand-off file.
// The six errors of docs/ux/benchmarks/lohn-erp-reference.md («Errors met», 1, 2, 3, 5, 6, 7), one test each, then the
// settings. Fixtures are synthetic by construction. In 2026 the 25 December is a Friday and Ascension the 14 May.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setPayrollProfile, holidayBalance, payrollHandoffExport } from '../../dist/core/payroll/index.js';
import { weekdayHours } from '../../dist/core/payroll/profile.js';
import { recordAbsence } from '../../dist/core/hr/index.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { getSetting, settingsSet } from '../../dist/core/settings/index.js';
import { setup, addEmployee, capCtx } from './support.mjs';

const AHV = '756.1234.5678.97'; // made up, its check digit computed
const ALL = ['hr.read', 'hr.manage', 'hr.sensitive', 'manage_settings'];
let n = 0;
const key = () => `ad-${(n += 1)}`;
const must = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

/** One person of a fresh book, with short words for what the tests do. */
function book(pct = 100, profile = undefined) {
  const t = setup();
  const ctx = capCtx(t, 'mgr', ALL);
  const id = addEmployee(t.ctx, { firstName: 'Mara', lastName: 'Muster', employmentPct: pct, ahvNr: AHV }, key()).employeeId;
  if (profile !== undefined) must(setPayrollProfile(ctx, { employeeId: id, profile, idempotencyKey: key() }));
  return {
    ctx, id,
    set: (k, value) => settingsSet(ctx, { key: k, value, idempotencyKey: key() }),
    away: (fromDate, toDate, more = {}) => must(recordAbsence(ctx, { employeeId: id, kind: 'vacation', fromDate, ...(toDate === null ? {} : { toDate }), ...more, idempotencyKey: key() })),
    days: (year = 2026) => {
      const b = must(holidayBalance(ctx, { year, employeeId: id })).balances[0];
      return { right: b.entitlementDays, taken: b.takenDays, left: b.balanceDays };
    },
    file: (month) => {
      const res = must(payrollHandoffExport(ctx, { format: 'json', month, idempotencyKey: key() }));
      return JSON.parse(Buffer.from(must(getFileContent(ctx, { fileId: res.artifactDocumentId })).contentBase64, 'base64').toString('utf8')).absences;
    },
  };
}

test('lohn-1: part-time, a week away is a week of the right', () => {
  const b = book(50);
  b.away('2026-09-07', '2026-09-11');
  assert.deepEqual(b.days(), { right: 10, taken: 2.5, left: 7.5 });
  b.away('2026-09-14', '2026-10-02');
  assert.deepEqual(b.days(), { right: 10, taken: 10, left: 0 }, 'four weeks away use up four weeks');
});

test('lohn-2: a half day is half a day, two hours are two hours', () => {
  const b = book();
  b.away('2026-03-02', '2026-03-02', { halfDay: 'am' });
  assert.equal(b.days().left, 19.5);
  must(b.set('hr.absence_hours', 'on'));
  b.away('2026-03-03', '2026-03-03', { hours: 2.1 });
  assert.equal(b.days().left, 19.25, '2.1 of the 8.4 hours of a day (42 a week)');
  b.away('2026-03-03', '2026-03-03', { hours: 2.1 });
  assert.equal(b.days().left, 19, 'two times two hours on one day are four');
  b.away('2026-03-04', '2026-03-04', { hours: 12 });
  assert.equal(b.days().left, 18, 'never more than the day');
});

test('lohn-3: the same day counts once', () => {
  const b = book();
  b.away('2026-09-07', '2026-09-11');
  assert.equal(b.away('2026-09-09', '2026-09-11').overlap, true);
  assert.equal(b.days().taken, 5);
  b.away('2026-09-14', '2026-09-14', { halfDay: 'am' });
  b.away('2026-09-14', '2026-09-14', { halfDay: 'am' });
  assert.equal(b.days().taken, 5.5, 'the same morning twice');
  b.away('2026-09-14', '2026-09-14', { halfDay: 'pm' });
  assert.equal(b.days().taken, 6, 'morning and afternoon');
});

test('lohn-5: a public holiday is no holiday taken', () => {
  const b = book();
  b.away('2026-12-21', '2027-01-08');
  assert.equal(b.days(2026).taken, 8, '21 to 31 December: 9 weekdays less 25 December');
  assert.equal(b.days(2027).taken, 5, '1 to 8 January: 6 weekdays less 1 January');
  const c = book();
  c.away('2026-05-11', '2026-05-15');
  assert.equal(c.days().taken, 4, 'Ascension moves with Easter');
  for (const day of ['2028-08-01', '2026-01-01', '2026-05-14', '2026-12-25']) {
    const d = book();
    d.away(day, day);
    assert.equal(d.days(Number(day.slice(0, 4))).taken, 0, `${day} alone`);
  }
});

test('lohn-6: the hand-off names a half day and hours', () => {
  const b = book();
  must(b.set('hr.absence_hours', 'on'));
  b.away('2026-11-02', '2026-11-02', { halfDay: 'pm' });
  b.away('2026-11-03', '2026-11-03', { hours: 4.2 });
  b.away('2026-11-09', '2026-11-13');
  const [half, hours, week] = b.file('2026-11');
  assert.deepEqual([half.halfDay, half.hours, half.workingDaysInMonth], ['pm', null, 0.5]);
  assert.deepEqual([hours.halfDay, hours.hours, hours.workingDaysInMonth], [null, 4.2, 0.5]);
  assert.deepEqual([week.halfDay, week.hours, week.workingDaysInMonth, week.toDate, week.openEnd], [null, null, 5, '2026-11-13', false]);
});

test('lohn-1 and 6 in the hand-off: a whole day in hours is a whole day, whatever the job share', () => {
  // By hand: 42 hours full time, 21 at 50 %. Without named days 4.2 hours a weekday; on mon,tue,wed-am 8.4, 8.4 and 4.2.
  const inFile = (pct, profile, list) => {
    const b = book(pct, profile);
    must(b.set('hr.absence_hours', 'on'));
    for (const [day, more] of list) b.away(day, day, more);
    return b.file('2026-11').map((a) => a.workingDaysInMonth);
  };
  assert.deepEqual(inFile(50, undefined, [['2026-11-02', {}], ['2026-11-03', { hours: 4.2 }], ['2026-11-04', { hours: 2.1 }], ['2026-11-05', { hours: 8.4 }]]), [1, 1, 0.5, 1]);
  assert.deepEqual(inFile(20, undefined, [['2026-11-02', { hours: 1.68 }]]), [1]);
  assert.deepEqual(inFile(50, { workDays: 'mon,tue,wed-am' }, [['2026-11-02', { hours: 8.4 }], ['2026-11-03', { hours: 4.2 }], ['2026-11-04', { hours: 4.2 }], ['2026-11-05', { hours: 4.2 }]]), [1, 0.5, 1, 0.5], 'Thursday is not worked: half of a whole day');
  assert.deepEqual(inFile(50, { weeklyHours: 20 }, [['2026-11-02', { hours: 2 }]]), [0.5], 'the hours of the profile');
});

test('the hand-off of a month before the first profile counts with that profile', () => {
  const b = book(60, { workDays: 'mon,tue,wed' });
  must(b.set('hr.absence_hours', 'on'));
  b.away('2025-03-03', '2025-03-03', { hours: 4.2 });
  assert.equal(b.file('2025-03')[0].workingDaysInMonth, 0.5, '25.2 hours over 3 days are 8.4');
});

test('the hand-off reads the version of its month, and only in its own workspace', () => {
  const b = book();
  must(b.set('hr.absence_hours', 'on'));
  must(b.set('hr.dated_changes', 'on'));
  // 20 hours from 1 February (4 a day), 40 from 1 March (8 a day); two hours away in each month, and in January.
  for (const [validFrom, weeklyHours] of [['2026-02-01', 20], ['2026-03-01', 40]]) must(setPayrollProfile(b.ctx, { employeeId: b.id, profile: { weeklyHours }, validFrom, idempotencyKey: key() }));
  for (const day of ['2026-01-05', '2026-02-02', '2026-03-02']) b.away(day, day, { hours: 2 });
  assert.deepEqual(['2026-01', '2026-02', '2026-03'].map((m) => b.file(m)[0].workingDaysInMonth), [0.5, 0.5, 0.25], 'before the first version its hours count');
  assert.equal(weekdayHours(b.ctx, b.id, [{ from: null, pct: 100 }], '2026-01-31')(1), 4);
  assert.equal(weekdayHours({ ...b.ctx, workspaceId: 'workspace_other' }, b.id, [{ from: null, pct: 100 }], '2026-01-31')(1), 8.4, 'another workspace sees no version, the default counts');
});

test('lohn-7: an absence without an end has none in the hand-off', () => {
  const b = book();
  b.away('2026-11-23', null, { kind: 'sick' });
  const [sick] = b.file('2026-11');
  assert.deepEqual([sick.fromDate, sick.toDate, sick.openEnd, sick.workingDaysInMonth], ['2026-11-23', null, true, 6]);
});

test('the hand-off: days of a full job for a part-timer, a public holiday only inside a holiday', () => {
  const b = book(50);
  b.away('2026-12-21', '2026-12-25');
  b.away('2026-12-21', '2026-12-25', { kind: 'sick' });
  const by = Object.fromEntries(b.file('2026-12').map((a) => [a.kind, a.workingDaysInMonth]));
  assert.deepEqual(by, { vacation: 4, sick: 5 });
});

test('working days of the person: a Monday off costs a Monday, a free Friday nothing', () => {
  const b = book(50, { workDays: 'mon,tue,wed-am' });
  assert.equal(b.days().right, 10);
  b.away('2026-09-07', '2026-09-07');
  assert.equal(b.days().taken, 1);
  b.away('2026-09-11', '2026-09-11');
  assert.equal(b.days().taken, 1, 'Friday is no working day');
  b.away('2026-09-14', '2026-09-18');
  assert.deepEqual(b.days(), { right: 10, taken: 3.5, left: 6.5 }, 'a week is 2.5 days');
  must(b.set('hr.absence_hours', 'on'));
  b.away('2026-09-21', '2026-09-21', { hours: 4.2 });
  assert.equal(b.days().taken, 4, '21 hours over 2.5 days are 8.4 a day');
  assert.equal(must(holidayBalance(b.ctx, { year: 2026 })).balances[0].daysAWeek, 2.5);
  const five = book(60, { workDays: 'mon,tue,wed,thu,fri' });
  assert.equal(five.days().right, 20, '60 percent on five short days are five days a week');
  const sat = book(100, { workDays: 'tue,wed,thu,fri,sat' });
  sat.away('2026-09-12', '2026-09-14');
  assert.equal(sat.days().taken, 1, 'Saturday counts, Monday does not');
});

test('hr.holiday_day_count=full_days: a week is five for everybody', () => {
  for (const profile of [undefined, { workDays: 'mon,tue,wed-am' }]) {
    const b = book(50, profile);
    must(b.set('hr.holiday_day_count', 'full_days'));
    b.away('2026-09-07', '2026-09-11');
    assert.deepEqual(b.days(), { right: 20, taken: 5, left: 15 });
  }
  const b = book(50);
  must(b.set('hr.holiday_day_count', 'full_days'));
  must(b.set('hr.absence_hours', 'on'));
  b.away('2026-09-07', '2026-09-07', { hours: 4.2 });
  assert.equal(b.days().taken, 1, 'the whole 4.2 hours of that day');
});

test('public holidays: none, a list of your own, and a list nobody can read', () => {
  const b = book();
  b.away('2026-12-21', '2026-12-31');
  must(b.set('hr.public_holidays', '12-26, 2026-12-28, good_friday, easter_monday, whit_monday, corpus_christi'));
  assert.equal(b.days().taken, 7, '26 December is a Saturday, 28 December is yours');
  b.away('2026-04-02', '2026-04-07');
  assert.equal(b.days().taken, 9, 'Thursday and Tuesday around Easter');
  b.away('2026-05-25', '2026-05-26');
  b.away('2026-06-04', '2026-06-05');
  assert.equal(b.days().taken, 11, 'Whit Monday and Corpus Christi');
  must(b.set('hr.public_holidays_base', 'none'));
  assert.equal(b.days().taken, 12, '25 December counts again');
  for (const [name, day] of [['good_friday', '2026-04-03'], ['easter_monday', '2026-04-06'], ['ascension', '2026-05-14'], ['whit_monday', '2026-05-25'], ['corpus_christi', '2026-06-04']]) {
    const c = book();
    must(c.set('hr.public_holidays_base', 'none'));
    c.away(day, day);
    assert.equal(c.days().taken, 1, `${day} without the list`);
    must(c.set('hr.public_holidays', name));
    assert.equal(c.days().taken, 0, `${name} is ${day}`);
  }
});

test('public holidays: a list nobody can read is refused when it is saved, and never counted', () => {
  const b = book();
  for (const bad of ['Weihnachten', '01.05.', '12-32', '02-30', '2026-02-29', '1225', 'constructor', '__proto__']) {
    const res = b.set('hr.public_holidays', `08-15, ${bad}`);
    assert.deepEqual([res.ok, res.error, res.part], [false, 'invalid_setting_value', bad], bad);
  }
  assert.equal(getSetting(b.ctx, 'hr.public_holidays'), '');
  // The second net: a value that came into the book another way.
  must(b.set('hr.public_holidays', '08-15'));
  assert.equal(b.ctx.store.db.prepare(`UPDATE workspace_setting SET value_json = replace(value_json, '08-15', 'toString') WHERE workspace_id = ? AND key = 'hr.public_holidays'`).run(b.ctx.workspaceId).changes, 1);
  const res = holidayBalance(b.ctx, { year: 2026 });
  assert.deepEqual([res.ok, res.error, res.setting], [false, 'invalid_setting', 'hr.public_holidays']);
  const hand = () => payrollHandoffExport(b.ctx, { format: 'json', month: '2026-12', idempotencyKey: key() });
  assert.equal(hand().error, 'invalid_setting');
  must(b.set('payroll.export_absences', 'off'));
  must(hand());
});

test('workDays: what cannot be read is refused', () => {
  const b = book();
  for (const bad of ['', 'monday', 'mon,mon', 'mon,mon-am', 'mon-am,mon-am', 'mon;tue', 5, ['mon']]) {
    assert.equal(setPayrollProfile(b.ctx, { employeeId: b.id, profile: { workDays: bad }, idempotencyKey: key() }).ok, false, JSON.stringify(bad));
  }
  must(setPayrollProfile(b.ctx, { employeeId: b.id, profile: { workDays: 'mon-am,mon-pm' }, idempotencyKey: key() }));
  assert.equal(b.days().right, 4);
  must(setPayrollProfile(b.ctx, { employeeId: b.id, profile: { workDays: null }, idempotencyKey: key() }));
  assert.equal(b.days().right, 20);
});
