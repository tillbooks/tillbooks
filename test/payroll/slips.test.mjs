// Q02, the slip store (lo-slip-store, lo-ye-la-store, lo-ye-la-correct, lo-perm-retention, lo-perm-pay-read).
// SYNTHETIC BY CONSTRUCTION: invented people and file bytes.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, capCtx, secondWorkspace, must, setSetting, counts } from './payout-support.mjs';
import { payrollSlipFile, listPayrollSlips } from '../../dist/core/payroll/slips.js';
import { getFileContent, deleteFile } from '../../dist/core/files/index.js';

const b64 = (s) => Buffer.from(s).toString('base64');

test('Q02: filing slips is off by default', () => {
  const t = world();
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel' }, 's0').employeeId;
  const res = payrollSlipFile(t.ctx, { employeeId: a, kind: 'payslip', period: '2026-11', contentBase64: b64('%PDF slip'), idempotencyKey: 'k' });
  assert.equal(res.error, 'store_slips_off');
});

test('Q02: a payslip is filed per person and month, kept for the retention period and read only with hr.payroll', () => {
  const t = world();
  setSetting(t.ctx, 'payroll.store_slips', 'on');
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel' }, 's1').employeeId;
  const filed = must(payrollSlipFile(t.ctx, { employeeId: a, kind: 'payslip', period: '2026-11', contentBase64: b64('%PDF slip 11'), idempotencyKey: 'slip-11' }), 'file');
  assert.equal(filed.retentionUntil, '2036-12-31');
  const before = counts(t.store, t.workspaceId);
  const again = must(payrollSlipFile(t.ctx, { employeeId: a, kind: 'payslip', period: '2026-11', contentBase64: b64('%PDF slip 11'), idempotencyKey: 'slip-11' }), 'replay');
  assert.equal(again.slipId, filed.slipId);
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a replay files nothing twice');
  assert.equal(payrollSlipFile(t.ctx, { employeeId: a, kind: 'payslip', period: '2026', contentBase64: b64('x'), idempotencyKey: 'bad' }).error, 'invalid_input');

  const noRight = capCtx(t, 'bookkeeper', ['read_files', 'hr.read']);
  const denied = getFileContent(noRight, { fileId: filed.fileId });
  assert.equal(denied.ok, false);
  assert.equal(denied.capability, 'hr.payroll');
  assert.equal(listPayrollSlips(noRight).error, 'permission_denied');
  assert.equal(getFileContent(capCtx(t, 'payroll', ['hr.payroll']), { fileId: filed.fileId }).ok, true);
  assert.equal(deleteFile(t.ctx, { fileId: filed.fileId, confirmed: true }).ok, false, 'refused inside the retention period');
  assert.throws(() => t.store.db.prepare('DELETE FROM payroll_slips WHERE workspace_id = ?').run(t.workspaceId), /immutable/);
  assert.equal(must(listPayrollSlips(secondWorkspace(t).ctx), 'other').slips.length, 0);
});

test('Q02: a corrected Lohnausweis is a new version of the same file; both stay filed and listed', () => {
  const t = world();
  setSetting(t.ctx, 'payroll.store_slips', 'on');
  setSetting(t.ctx, 'hr.retention_years', 12);
  const a = addEmployee(t.ctx, { firstName: 'Noah', lastName: 'Muster' }, 's2').employeeId;
  const first = must(payrollSlipFile(t.ctx, { employeeId: a, kind: 'lohnausweis', period: '2025', contentBase64: b64('%PDF LA 2025 v1'), idempotencyKey: 'la1' }), 'first');
  const corrected = must(payrollSlipFile(t.ctx, { employeeId: a, kind: 'lohnausweis', period: '2025', contentBase64: b64('%PDF LA 2025 v2'), idempotencyKey: 'la2' }), 'corrected');
  assert.equal(corrected.supersedesSlipId, first.slipId);
  assert.equal(corrected.version, 2);
  assert.equal(corrected.retentionUntil, '2037-12-31');
  const listed = must(listPayrollSlips(t.ctx, { employeeId: a, kind: 'lohnausweis' }), 'list').slips;
  assert.equal(listed.length, 2);
  const old = listed.find((s) => s.slipId === first.slipId);
  assert.equal(old.supersededBySlipId, corrected.slipId);
  const oldBytes = must(getFileContent(t.ctx, { fileId: first.fileId }), 'old bytes');
  assert.equal(Buffer.from(oldBytes.contentBase64, 'base64').toString(), '%PDF LA 2025 v1');
});
