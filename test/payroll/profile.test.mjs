// Q04 Lohnstammdaten: the versioned payroll profile, its gates and settings, the AHV check, the reference
// age (AHV 21), the absence detail and the holiday balance. Fixtures are synthetic by construction
// (invented names; the AHV number below is a made-up one whose EAN-13 check digit is computed).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setPayrollProfile, getPayrollProfile, setAbsenceDetail, holidayBalance, isValidAhv13, ahvCheckOf, referenceAgeFor } from '../../dist/core/payroll/index.js';
import { recordAbsence } from '../../dist/core/hr/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, addEmployee, capCtx } from './support.mjs';

const AHV_OK = '756.1234.5678.97';
const AHV_BAD = '756.1234.5678.98';
const ALL = ['hr.read', 'hr.manage', 'hr.sensitive', 'manage_settings'];

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
}

function setSetting(ctx, key, value) {
  must(settingsSet(ctx, { key, value, idempotencyKey: `set-${key}-${String(value)}` }), `set ${key}`);
}

function rows(t) {
  return t.store.db.prepare('SELECT COUNT(*) AS n FROM payroll_profile WHERE workspace_id = ?').get(t.workspaceId).n;
}

test('Q04 ahv: the EAN-13 check digit decides; formatting is ignored', () => {
  assert.equal(isValidAhv13(AHV_OK), true);
  assert.equal(isValidAhv13('7561234567897'), true);
  assert.equal(isValidAhv13('756 1234 5678 97'), true);
  assert.equal(isValidAhv13(AHV_BAD), false);
  assert.equal(isValidAhv13('757.1234.5678.97'), false, 'only the 756 prefix');
  assert.equal(isValidAhv13('756.1234.5678.9'), false, 'twelve digits');
  assert.equal(ahvCheckOf(null), 'missing');
  assert.equal(ahvCheckOf(AHV_BAD), 'invalid');
});

test('Q04 reference age: AHV 21 by birth year and sex', () => {
  assert.deepEqual(
    { ...referenceAgeFor('1962-04-10', 'f', null) },
    { years: 64, months: 6, date: '2026-10-10', month: '2026-10', source: 'shipped' },
  );
  assert.equal(referenceAgeFor('1960-05-01', 'f', null).years, 64);
  assert.equal(referenceAgeFor('1960-05-01', 'f', null).months, 0);
  assert.equal(referenceAgeFor('1961-01-31', 'f', null).date, '2025-04-30', 'clamped to the month end');
  assert.equal(referenceAgeFor('1963-03-03', 'f', null).months, 9);
  assert.equal(referenceAgeFor('1964-03-03', 'f', null).years, 65);
  assert.equal(referenceAgeFor('1958-03-03', 'm', null).years, 65);
  const own = referenceAgeFor('1970-01-01', 'm', [{ sex: 'm', fromYear: 1970, toYear: 1970, years: 66, months: 0 }]);
  assert.equal(own.years, 66);
  assert.equal(own.source, 'workspace');
});

test('Q04 (critic 25.11): the holiday minimum and the reference age are VERIFIED, dated 2026-11-25', async () => {
  const { HOLIDAY_WEEKS } = await import('../../dist/core/payroll/statutory/holidayWeeks.js');
  const { REFERENCE_AGE_TABLE } = await import('../../dist/core/payroll/statutory/referenceAge.js');
  for (const row of HOLIDAY_WEEKS) {
    assert.equal(row.tag, 'VERIFIED');
    assert.equal(row.verified, '2026-11-25');
  }
  assert.equal(REFERENCE_AGE_TABLE.tag, 'VERIFIED');
  assert.equal(REFERENCE_AGE_TABLE.verified, '2026-11-25');
});

test('Q04 profile: a write appends a version, the read returns it, a replay writes nothing', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { ahvNr: AHV_OK }, 'p1');
  const mgr = capCtx(t, 'mgr', ALL);
  const res = must(setPayrollProfile(mgr, { employeeId, profile: { birthDate: '1990-02-01', sex: 'f', permit: 'B', nationality: 'DE', civilStatus: 'ledig', residenceCanton: 'ZH', workCanton: 'ZH' }, idempotencyKey: 'pp1' }));
  assert.equal(res.personnelNumberAssigned, '1', 'hr.personnel_number=auto gives the first number');
  assert.equal(rows(t), 1);
  const again = must(setPayrollProfile(mgr, { employeeId, profile: { birthDate: '1990-02-01' }, idempotencyKey: 'pp1' }));
  assert.equal(again.versionId, res.versionId, 'replay answers the stored result');
  assert.equal(rows(t), 1, 'idempotent on rows');

  const read = must(getPayrollProfile(mgr, { employeeId, includeSensitive: true }));
  assert.equal(read.profile.permit, 'B');
  assert.equal(read.profile.personnelNumber, '1');
  assert.equal(read.ahvCheck, 'valid');
  assert.equal(read.profile.weeklyHours, 33.6, '42 hours times 80 percent');
  assert.equal(read.profile.weeklyHoursDerived, true);
  assert.equal(read.profile.referenceAge.years, 65);
  assert.equal(read.sensitiveRestricted, false);
});

test('Q04 profile: sensitive fields need hr.sensitive to write and to read', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'p2');
  const clerk = capCtx(t, 'clerk', ['hr.read', 'hr.manage']);
  const denied = setPayrollProfile(clerk, { employeeId, profile: { birthDate: '1990-02-01' }, idempotencyKey: 'x1' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, 'forbidden');
  assert.equal(denied.capability, 'hr.sensitive');
  assert.equal(rows(t), 0, 'nothing written');

  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { birthDate: '1990-02-01', residenceCanton: 'BE' }, idempotencyKey: 'x2' }));
  // The clerk changes a plain field: the sensitive one rides along unseen.
  must(setPayrollProfile(clerk, { employeeId, profile: { residenceCanton: 'LU' }, idempotencyKey: 'x3' }));
  const asClerk = must(getPayrollProfile(clerk, { employeeId, includeSensitive: true }));
  assert.equal(asClerk.sensitiveRestricted, true);
  assert.equal(asClerk.profile.birthDate, undefined);
  assert.equal(asClerk.profile.referenceAge, undefined);
  assert.equal(asClerk.profile.residenceCanton, 'LU');
  const asMgr = must(getPayrollProfile(mgr, { employeeId, includeSensitive: true }));
  assert.equal(asMgr.profile.birthDate, '1990-02-01', 'kept by the clerk version');

  const noRead = capCtx(t, 'nobody', []);
  assert.equal(getPayrollProfile(noRead, { employeeId }).error, 'forbidden');
  const noManage = capCtx(t, 'reader', ['hr.read']);
  assert.equal(setPayrollProfile(noManage, { employeeId, profile: { residenceCanton: 'ZG' }, idempotencyKey: 'x4' }).error, 'forbidden');
});

test('Q04 profile: unknown fields, bad values, unknown person and foreign workspace refuse', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'p3');
  const mgr = capCtx(t, 'mgr', ALL);
  const unknown = setPayrollProfile(mgr, { employeeId, profile: { salary: 9000 }, idempotencyKey: 'u1' });
  assert.equal(unknown.error, 'invalid_input');
  assert.ok(Array.isArray(unknown.allowed));
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { permit: 'X' }, idempotencyKey: 'u2' }).error, 'invalid_input');
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'XX' }, idempotencyKey: 'u3' }).error, 'invalid_input');
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { weeklyHours: 0 }, idempotencyKey: 'u4' }).error, 'invalid_input');
  assert.equal(setPayrollProfile(mgr, { employeeId: 'emp_none', profile: { residenceCanton: 'ZH' }, idempotencyKey: 'u5' }).error, 'not_found');
  assert.equal(getPayrollProfile(mgr, { employeeId: 'emp_none' }).error, 'not_found');
  const empty = must(getPayrollProfile(mgr, { employeeId }));
  assert.equal(empty.profile, null, 'no profile yet');
  assert.equal(rows(t), 0);
});

test('Q04 settings: the off-by-default groups refuse feature_off until switched on', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'p4');
  const mgr = capCtx(t, 'mgr', ALL);
  const cases = [
    ['children', [{ firstName: 'Mia', birthDate: '2020-05-05' }], 'hr.children'],
    ['exitReason', 'vereinbarung', 'hr.exit_reason'],
    ['sourceTax', { canton: 'ZH', tariffCode: 'A0N' }, 'payroll.source_tax'],
    ['crossBorder', { residenceCountry: 'DE', certificateOfResidence: true }, 'payroll.cross_border'],
  ];
  for (const [field, value, setting] of cases) {
    const off = setPayrollProfile(mgr, { employeeId, profile: { [field]: value }, idempotencyKey: `off-${field}` });
    assert.equal(off.error, 'feature_off', field);
    assert.equal(off.setting, setting);
    setSetting(mgr, setting, 'on');
    must(setPayrollProfile(mgr, { employeeId, profile: { [field]: value }, idempotencyKey: `on-${field}` }), field);
  }
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'A0' } }, idempotencyKey: 'bad-qst' }).error, 'invalid_input');
  // D282 point 3 (li-qst-letters): F is the repealed tariff (since 2024), D is valid (AHV refunds).
  const retired = setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'F0N' } }, idempotencyKey: 'bad-qst-f' });
  assert.equal(retired.error, 'invalid_input', 'tariff F is repealed');
  assert.equal(retired.reason, 'source_tax_tariff_retired');
  const read = must(getPayrollProfile(mgr, { employeeId, includeSensitive: true }));
  assert.equal(read.profile.sourceTax.tariffCode, 'A0N');
  assert.equal(read.profile.children.length, 1);
});

test('Q04 cost-centre split: known codes, whole percent, summing to 100', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'p5');
  const mgr = capCtx(t, 'mgr', ALL);
  setSetting(mgr, 'hr.cost_center_split', 'on');
  t.store.db.prepare("INSERT INTO cost_center (id, workspace_id, code, name) VALUES ('cc1', ?, 'ATELIER', 'Atelier'), ('cc2', ?, 'VERWALTUNG', 'Büro')").run(t.workspaceId, t.workspaceId);
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { costCenterSplit: [{ costCenter: 'ATELIER', pct: 60 }, { costCenter: 'VERWALTUNG', pct: 30 }] }, idempotencyKey: 's1' }).reason, 'shares_sum_to_100');
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { costCenterSplit: [{ costCenter: 'NONE', pct: 100 }] }, idempotencyKey: 's2' }).error, 'unknown_cost_center');
  must(setPayrollProfile(mgr, { employeeId, profile: { costCenterSplit: [{ costCenter: 'ATELIER', pct: 60 }, { costCenter: 'VERWALTUNG', pct: 40 }] }, idempotencyKey: 's3' }));
});

test('Q04 personnel number: auto numbering, manual mode, taken number', () => {
  const t = setup();
  const a = addEmployee(t.ctx, { firstName: 'Lea', lastName: 'Beispiel' }, 'n1').employeeId;
  const b = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Probst' }, 'n2').employeeId;
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId: a, profile: { personnelNumber: '41' }, idempotencyKey: 'n1' }));
  assert.equal(must(setPayrollProfile(mgr, { employeeId: b, profile: { workCanton: 'BE' }, idempotencyKey: 'n2' })).personnelNumberAssigned, '42');
  const c = addEmployee(t.ctx, { firstName: 'Ava', lastName: 'Tester' }, 'n3').employeeId;
  const taken = setPayrollProfile(mgr, { employeeId: c, profile: { personnelNumber: '41' }, idempotencyKey: 'n3' });
  assert.equal(taken.error, 'personnel_number_taken');
  assert.equal(taken.employeeId, a);
  setSetting(mgr, 'hr.personnel_number', 'manual');
  const manual = must(setPayrollProfile(mgr, { employeeId: c, profile: { workCanton: 'BE' }, idempotencyKey: 'n4' }));
  assert.equal(manual.personnelNumberAssigned, undefined);
});

test('Q04 dated changes: off refuses another day; on keeps the past and schedules the future', () => {
  const t = setup(); // today is 2026-07-19
  const { employeeId } = addEmployee(t.ctx, {}, 'd1');
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'ZH' }, idempotencyKey: 'd1' }));
  const off = setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'BE' }, validFrom: '2026-09-01', idempotencyKey: 'd2' });
  assert.equal(off.error, 'invalid_input');
  assert.equal(off.setting, 'hr.dated_changes');
  setSetting(mgr, 'hr.dated_changes', 'on');
  must(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'BE' }, validFrom: '2026-09-01', idempotencyKey: 'd3' }));
  const now = must(getPayrollProfile(mgr, { employeeId, history: true }));
  assert.equal(now.profile.residenceCanton, 'ZH', 'the future change is not current yet');
  assert.equal(now.nextChangeOn, '2026-09-01');
  assert.equal(now.history.length, 2);
  const later = must(getPayrollProfile(mgr, { employeeId, asOf: '2026-09-15' }));
  assert.equal(later.profile.residenceCanton, 'BE');
  const before = must(getPayrollProfile(mgr, { employeeId, asOf: '2026-01-01' }));
  assert.equal(before.profile, null, 'nothing stood before the first version');
});

test('Q04 append-only: a profile version and an absence detail cannot be edited or deleted', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'a1');
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'ZH' }, idempotencyKey: 'a1' }));
  assert.throws(() => t.store.db.prepare("UPDATE payroll_profile SET data = '{}'").run(), /payroll_profile_immutable/);
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_profile').run(), /payroll_profile_immutable/);
});

test('Q04 absence kinds and detail: new kinds record; percentages behind payroll.absence_pay', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'ab1');
  const mgr = capCtx(t, 'mgr', ALL);
  const abs = must(recordAbsence(mgr, { employeeId, kind: 'military_civil_service', fromDate: '2026-07-06', toDate: '2026-07-10', idempotencyKey: 'ab1' }));
  const off = setAbsenceDetail(mgr, { absenceId: abs.absenceId, incapacityPct: 100, idempotencyKey: 'ad0' });
  assert.equal(off.error, 'feature_off');
  setSetting(mgr, 'payroll.absence_pay', 'on');
  must(setAbsenceDetail(mgr, { absenceId: abs.absenceId, continuedPayPct: 80, incapacityPct: 100, idempotencyKey: 'ad1' }));
  const second = must(setAbsenceDetail(mgr, { absenceId: abs.absenceId, continuedPayPct: 100, idempotencyKey: 'ad2' }));
  assert.equal(second.incapacityPct, 100, 'an omitted value is kept');
  assert.equal(second.continuedPayPct, 100);
  const read = must(getPayrollProfile(mgr, { employeeId }));
  assert.deepEqual(
    read.absences.map((a) => [a.kind, a.continuedPayPct, a.incapacityPct]),
    [['military_civil_service', 100, 100]],
    'the profile read lists the year absences with their percentages',
  );
  assert.equal(setAbsenceDetail(mgr, { absenceId: abs.absenceId, continuedPayPct: 101, idempotencyKey: 'ad3' }).error, 'invalid_input');
  assert.equal(setAbsenceDetail(mgr, { absenceId: 'abs_none', continuedPayPct: 50, idempotencyKey: 'ad4' }).error, 'not_found');
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_absence_detail').run(), /payroll_absence_detail_immutable/);
});

test('Q04 holiday balance: pro rata, the young rate before 20, taken working days', () => {
  const t = setup();
  const mgr = capCtx(t, 'mgr', ALL);
  // Full year, 100 %, adult: 4 weeks = 20 days; one vacation week Mon 6 to Sun 12 July = 5 working days.
  const adult = addEmployee(t.ctx, { firstName: 'Mara', lastName: 'Adult', employmentPct: 100 }, 'h1').employeeId;
  must(setPayrollProfile(mgr, { employeeId: adult, profile: { birthDate: '1980-03-01' }, idempotencyKey: 'h1' }));
  must(recordAbsence(mgr, { employeeId: adult, kind: 'vacation', fromDate: '2026-07-06', toDate: '2026-07-12', idempotencyKey: 'hv1' }));
  // Turns 20 on 2026-07-02: the young rate for 182 days, the adult rate for the rest.
  const young = addEmployee(t.ctx, { firstName: 'Tim', lastName: 'Young', employmentPct: 100 }, 'h2').employeeId;
  must(setPayrollProfile(mgr, { employeeId: young, profile: { birthDate: '2006-07-02' }, idempotencyKey: 'h2' }));
  // Joined 1 July at 50 %: half the year at half the days.
  const half = addEmployee(t.ctx, { firstName: 'Ida', lastName: 'Half', employmentPct: 50, startsOn: '2026-07-01' }, 'h3').employeeId;

  const res = must(holidayBalance(mgr, { year: 2026 }));
  const by = Object.fromEntries(res.balances.map((b) => [b.employeeId, b]));
  assert.equal(by[adult].entitlementDays, 20);
  assert.equal(by[adult].takenDays, 5);
  assert.equal(by[adult].balanceDays, 15);
  assert.equal(by[adult].ageSplit, 'not_applicable');
  assert.equal(by[young].ageSplit, 'applied');
  assert.equal(by[young].entitlementDays, Math.round((182 * 25 + 183 * 20) / 365 * 100) / 100);
  assert.equal(by[half].entitlementDays, Math.round((184 * 20 * 0.5) / 365 * 100) / 100);
  assert.equal(by[half].ageSplit, 'unknown');

  // The setting moves the weeks; a profile override wins for its person.
  setSetting(mgr, 'statutory.holiday_weeks', 5);
  must(setPayrollProfile(mgr, { employeeId: adult, profile: { holidayWeeks: 6, holidayCarryoverDays: 2 }, idempotencyKey: 'h4' }));
  const after = must(holidayBalance(mgr, { year: 2026, employeeId: adult }));
  assert.equal(after.balances[0].entitlementDays, 30);
  assert.equal(after.balances[0].balanceDays, 27);
  const half2 = must(holidayBalance(mgr, { year: 2026, employeeId: half }));
  assert.equal(half2.balances[0].weeks, 5);

  // Without hr.sensitive the birth date split is not applied, and says so.
  const clerk = capCtx(t, 'clerk', ['hr.read', 'hr.manage']);
  const restricted = must(holidayBalance(clerk, { year: 2026, employeeId: young }));
  assert.equal(restricted.balances[0].ageSplit, 'restricted');
  assert.equal(holidayBalance(capCtx(t, 'n', []), { year: 2026 }).error, 'forbidden');
  assert.equal(holidayBalance(mgr, { year: 'x' }).error, 'invalid_input');
});

test('Q04 tenant: another workspace sees none of it', async () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'tn');
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'ZH' }, idempotencyKey: 'tn1' }));
  const { secondWorkspace } = await import('./support.mjs');
  const other = secondWorkspace(t);
  const res = getPayrollProfile(other.ctx ?? other, { employeeId });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'not_found');
});
