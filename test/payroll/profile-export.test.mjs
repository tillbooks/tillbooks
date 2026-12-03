// Q04 in the hand-off export: every payroll field (sensitive ones only with hr.sensitive, stated in the
// header), the mutation detail with old and new value, the month's absences with the Q04 percentages, and
// the open Spesen by Lohnausweis Ziffer 13. Synthetic fixtures only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { payrollHandoffExport, setPayrollProfile, setAbsenceDetail } from '../../dist/core/payroll/index.js';
import { getFileContent } from '../../dist/core/files/index.js';
import { upsertEmployee, recordAbsence, approveClaim } from '../../dist/core/hr/index.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { setup, addEmployee, capCtx, fixedClock } from './support.mjs';
import { submittedClaim } from '../hr/support.mjs';

const AHV = '756.1234.5678.97';
const ALL = ['hr.read', 'hr.manage', 'hr.sensitive'];

function must(res, what = 'call') {
  assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
  return res;
}

function artifact(ctx, fileId) {
  const c = must(getFileContent(ctx, { fileId }), 'content');
  return Buffer.from(c.contentBase64, 'base64').toString('utf8');
}

const at = (t, actor, grants, iso) => capCtx(t, actor, grants, { clock: fixedClock(iso) });

test('Q04 export: the profile rides along; sensitive fields only with hr.sensitive, the header says so', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { ahvNr: AHV }, 'x1');
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { birthDate: '1985-05-05', permit: 'C', residenceCanton: 'ZH', workplace: 'Atelier Altstetten' }, idempotencyKey: 'x1' }));

  const full = must(payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'e1' }));
  const doc = JSON.parse(artifact(mgr, full.artifactDocumentId));
  assert.equal(doc.header.sensitiveIncluded, true);
  assert.equal(doc.header.exportFields, 'all');
  assert.equal(doc.header.ahvInvalidCount, 0);
  assert.equal(doc.employees[0].ahvCheck, 'valid');
  assert.equal(doc.employees[0].payroll.permit, 'C');
  assert.equal(doc.employees[0].payroll.personnelNumber, '1');

  const clerk = capCtx(t, 'clerk', ['hr.read', 'hr.manage']);
  const lean = must(payrollHandoffExport(clerk, { format: 'json', idempotencyKey: 'e2' }));
  const text = artifact(clerk, lean.artifactDocumentId);
  const leanDoc = JSON.parse(text);
  assert.equal(leanDoc.header.sensitiveIncluded, false);
  assert.match(leanDoc.header.sensitiveNote, /omitted/);
  assert.equal(leanDoc.employees[0].payroll.permit, undefined);
  assert.equal(leanDoc.employees[0].payroll.birthDate, undefined);
  assert.equal(leanDoc.employees[0].payroll.workplace, 'Atelier Altstetten');
  assert.ok(!text.includes('1985-05-05'), 'no trace of the birth date in the bytes');
});

test('Q04 export: payroll.export_fields=none keeps the A34 record', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { ahvNr: AHV }, 'x2');
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'BE' }, idempotencyKey: 'x2' }));
  must(settingsSet(mgr, { key: 'payroll.export_fields', value: 'none', idempotencyKey: 's1' }));
  const res = must(payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'e3' }));
  const doc = JSON.parse(artifact(mgr, res.artifactDocumentId));
  assert.equal(doc.employees[0].payroll, undefined);
  assert.equal(doc.header.exportFields, 'none');
});

test('Q04 mutation detail: each changed field with old and new value, E02 and profile alike', () => {
  const t = setup();
  const day1 = '2026-07-01T08:00:00.000Z';
  const day2 = '2026-07-10T08:00:00.000Z';
  const m1 = at(t, 'mgr', ALL, day1);
  const e = addEmployee(m1, { firstName: 'Lia', lastName: 'Fiktiv', employmentPct: 60, ahvNr: AHV }, 'mu');
  must(setPayrollProfile(m1, { employeeId: e.employeeId, profile: { residenceCanton: 'ZH', civilStatus: 'ledig' }, idempotencyKey: 'mu1' }));
  must(payrollHandoffExport(m1, { format: 'json', idempotencyKey: 'mx1' }));

  const m2 = at(t, 'mgr', ALL, day2);
  must(upsertEmployee(m2, { employee: { id: e.employeeId, firstName: 'Lia', lastName: 'Fiktiv', employmentPct: 80, startsOn: '2026-01-01', contactId: e.contactId }, idempotencyKey: 'mu-e2' }));
  must(setPayrollProfile(m2, { employeeId: e.employeeId, profile: { residenceCanton: 'BE', civilStatus: 'verheiratet' }, idempotencyKey: 'mu2' }));
  const second = must(payrollHandoffExport(m2, { format: 'json', idempotencyKey: 'mx2' }));
  assert.equal(second.mutationCount, 1);
  const doc = JSON.parse(artifact(m2, second.artifactDocumentId));
  const changes = doc.mutations[0].changes;
  const by = Object.fromEntries(changes.map((c) => [c.field, c]));
  assert.deepEqual([by.employmentPct.old, by.employmentPct.new], [60, 80]);
  assert.deepEqual([by.residenceCanton.old, by.residenceCanton.new], ['ZH', 'BE']);
  assert.deepEqual([by.civilStatus.old, by.civilStatus.new], ['ledig', 'verheiratet']);

  // Without hr.sensitive a sensitive change is NAMED, its values are not.
  const day3 = '2026-07-20T08:00:00.000Z';
  const m3 = at(t, 'mgr', ALL, day3);
  must(setPayrollProfile(m3, { employeeId: e.employeeId, profile: { civilStatus: 'geschieden' }, idempotencyKey: 'mu3' }));
  const clerk = at(t, 'clerk', ['hr.read', 'hr.manage'], '2026-07-21T08:00:00.000Z');
  const third = must(payrollHandoffExport(clerk, { format: 'json', idempotencyKey: 'mx3' }));
  const text = artifact(clerk, third.artifactDocumentId);
  const civ = JSON.parse(text).mutations[0].changes.find((c) => c.field === 'civilStatus');
  assert.deepEqual(civ, { field: 'civilStatus', old: null, new: null, oldKnown: false });
  assert.ok(!text.includes('geschieden'));
});

test('Q04 export: the month absences with working days and percentages; month is validated', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { ahvNr: AHV }, 'ab');
  const mgr = capCtx(t, 'mgr', [...ALL, 'manage_settings']);
  const a = must(recordAbsence(mgr, { employeeId, kind: 'accident', fromDate: '2026-06-29', toDate: '2026-07-03', idempotencyKey: 'ab1' }));
  must(recordAbsence(mgr, { employeeId, kind: 'vacation', fromDate: '2026-08-03', toDate: '2026-08-07', idempotencyKey: 'ab2' }));
  must(settingsSet(mgr, { key: 'payroll.absence_pay', value: 'on', idempotencyKey: 'sp' }));
  must(setAbsenceDetail(mgr, { absenceId: a.absenceId, continuedPayPct: 80, incapacityPct: 100, idempotencyKey: 'ad' }));

  const res = must(payrollHandoffExport(mgr, { format: 'json', month: '2026-07', idempotencyKey: 'ea' }));
  const doc = JSON.parse(artifact(mgr, res.artifactDocumentId));
  assert.equal(doc.header.absenceMonth, '2026-07');
  assert.equal(doc.absences.length, 1, 'only the July absence');
  assert.deepEqual(
    { kind: doc.absences[0].kind, days: doc.absences[0].workingDaysInMonth, pay: doc.absences[0].continuedPayPct, inc: doc.absences[0].incapacityPct },
    { kind: 'accident', days: 3, pay: 80, inc: 100 },
  );
  assert.equal(payrollHandoffExport(mgr, { month: '2026-13', idempotencyKey: 'eb' }).error, 'invalid_input');

  must(settingsSet(mgr, { key: 'payroll.export_absences', value: 'off', idempotencyKey: 'so' }));
  const off = must(payrollHandoffExport(mgr, { format: 'json', month: '2026-07', idempotencyKey: 'ec' }));
  assert.equal(JSON.parse(artifact(mgr, off.artifactDocumentId)).absences, undefined);
});

test('Q04 export: open Spesen by Ziffer 13 from approved claims, read only', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { ahvNr: AHV }, 'sp');
  const { claimId } = submittedClaim(t.ctx, employeeId, { category: 'travel', amountMinor: 4000 }, 'c1');
  must(approveClaim(t.ctx, { claimId, confirm: true, idempotencyKey: 'ap1' }));
  const { claimId: c2 } = submittedClaim(t.ctx, employeeId, { category: 'it', amountMinor: 2500 }, 'c2');
  must(approveClaim(t.ctx, { claimId: c2, confirm: true, idempotencyKey: 'ap2' }));
  submittedClaim(t.ctx, employeeId, { category: 'meals', amountMinor: 999 }, 'c3'); // submitted, not approved: not open 2260
  const before = t.store.db.prepare("SELECT status FROM expense_claim WHERE workspace_id = ? ORDER BY id").all(t.workspaceId);

  const mgr = capCtx(t, 'mgr', ALL);
  const res = must(payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'es' }));
  const doc = JSON.parse(artifact(mgr, res.artifactDocumentId));
  assert.deepEqual(doc.employees[0].spesenOpenMinor, { '13.1.1': 4000, '13.1.2': 2500 });
  assert.equal(doc.header.spesenreglement, null);
  assert.deepEqual(t.store.db.prepare("SELECT status FROM expense_claim WHERE workspace_id = ? ORDER BY id").all(t.workspaceId), before, 'claims untouched');
});

test('Q04 export CSV: flat profile columns, changes and absence rows', () => {
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, { ahvNr: '756.9217.0769.85' }, 'cv');
  // The verb now refuses a bad check digit (E02 sp-emp-ahv-check), so an invalid number can only be legacy data: write it directly.
  t.store.db.prepare('UPDATE employee SET ahv_nr = ? WHERE id = ?').run('756.1234.5678.98', employeeId);
  const mgr = capCtx(t, 'mgr', ALL);
  must(setPayrollProfile(mgr, { employeeId, profile: { residenceCanton: 'GR', workplace: 'Filiale, Chur' }, idempotencyKey: 'cv1' }));
  must(recordAbsence(mgr, { employeeId, kind: 'paternity', fromDate: '2026-07-13', toDate: '2026-07-17', idempotencyKey: 'cv2' }));
  const res = must(payrollHandoffExport(mgr, { format: 'csv', idempotencyKey: 'cvx' }));
  const text = artifact(mgr, res.artifactDocumentId);
  assert.match(text, /# ahvInvalidCount: 1/);
  const header = text.split('\n').find((l) => l.startsWith('section,'));
  for (const col of ['ahvCheck', 'personnelNumber', 'residenceCanton', 'workplace', 'changes', 'spesen_13_1_1_minor', 'detail']) {
    assert.ok(header.split(',').includes(col), col);
  }
  assert.match(text, /"Filiale, Chur"/);
  assert.match(text, /\ninvalid|,invalid,/);
  assert.match(text, /^absence,/m);
});
