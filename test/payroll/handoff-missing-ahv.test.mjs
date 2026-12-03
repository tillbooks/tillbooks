// D253 (coordinator, 27.11.2026): a payroll hand-off that carries AHV numbers refuses with a named reason
// (`needs_ahv_number`, naming each person) while a person in it has none: on a masked copy whose AHV numbers were
// blanked (`copies.ahv_numbers=blank`, the default) and on a real book alike. `payroll.export_missing_ahv` (D172)
// carries it: `refuse` (default) or `allow` (the behaviour before). The masked-copy half is asserted in
// test/landscape/d253-leak.test.mjs (D259), on a real env_copy. A hand-off without AHV numbers (no
// hr.sensitive) carries none and needs none. The A34 hand-off is the one payroll export that carries the number:
// the net-pay pain.001, the slips and the wage file carry none.
// Synthetic by construction: invented people, a valid made-up AHVN13.

import test from 'node:test';
import assert from 'node:assert/strict';

import { payrollHandoffExport } from '../../dist/core/payroll/index.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, addEmployee, capCtx, counts } from './support.mjs';

const AHV = '756.1234.5678.97';
const AHV2 = '756.9217.0769.85';

test('the setting: refuse by default, allow the alternative, owned by hr.manage', () => {
  const d = settingDef('payroll.export_missing_ahv');
  assert.deepEqual(d.schema, { type: 'enum', values: ['refuse', 'allow'] });
  assert.equal(d.default, 'refuse');
  assert.equal(d.owningCapability, 'hr.manage');
  assert.ok(d.label['de-CH'] && d.description['de-CH'] && d.description.en);
});

test('a real book: a person without an AHV number refuses the hand-off by name, and nothing is written', () => {
  const t = setup();
  addEmployee(t.ctx, { ahvNr: AHV }, 'e1');
  const { employeeId: without } = addEmployee(t.ctx, { firstName: 'Ohne', lastName: 'Nummer', name: 'Ohne Nummer' }, 'e2');
  const mgr = capCtx(t, 'mgr', ['hr.manage', 'hr.sensitive']);
  const before = counts(t.store, t.workspaceId);
  const res = payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'exp-1' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, 'needs_ahv_number');
  assert.deepEqual(res.employeeIds, [without]);
  assert.equal(res.setting, 'payroll.export_missing_ahv');
  assert.deepEqual(res.leftEmployeeIds, [], 'nobody named has left');
  assert.deepEqual(counts(t.store, t.workspaceId), before, 'a refusal writes no export row and no file');
  // The refusal is not memoised: the same key exports once the number is entered.
  t.store.db.prepare('UPDATE employee SET ahv_nr = ? WHERE id = ?').run(AHV2, without);
  assert.equal(payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'exp-1' }).ok, true);
});

test('a real book, csv too; allow lets it out with an empty number; without hr.sensitive no number is needed', () => {
  const t = setup();
  addEmployee(t.ctx, { firstName: 'Ohne', lastName: 'Nummer' }, 'e1');
  const mgr = capCtx(t, 'mgr', ['hr.manage', 'hr.sensitive', 'manage_settings']);
  assert.equal(payrollHandoffExport(mgr, { format: 'csv', idempotencyKey: 'csv-1' }).error, 'needs_ahv_number');
  const clerk = capCtx(t, 'clerk', ['hr.manage']);
  const plain = payrollHandoffExport(clerk, { format: 'json', idempotencyKey: 'clerk-1' });
  assert.equal(plain.ok, true, `a hand-off without AHV numbers carries none: ${JSON.stringify(plain)}`);
  assert.equal(plain.ahvIncluded, false);
  const set = settingsSet(t.ctx, { key: 'payroll.export_missing_ahv', value: 'allow', idempotencyKey: 'allow' });
  assert.equal(set.ok, true, JSON.stringify(set));
  const allowed = payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'exp-allow' });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.ahvIncluded, true);
});

test('code critic r1: the refusal says which of the people named have left', () => {
  const t = setup();
  const { employeeId: left } = addEmployee(t.ctx, { firstName: 'Ehemals', lastName: 'Hier', name: 'Ehemals Hier', startsOn: '2019-01-01' }, 'e1');
  t.store.db.prepare("UPDATE employee SET ends_on = '2020-03-31' WHERE id = ?").run(left);
  const { employeeId: active } = addEmployee(t.ctx, { firstName: 'Noch', lastName: 'Da', name: 'Noch Da' }, 'e2');
  const mgr = capCtx(t, 'mgr', ['hr.manage', 'hr.sensitive']);
  const res = payrollHandoffExport(mgr, { format: 'json', idempotencyKey: 'exp-left' });
  assert.equal(res.error, 'needs_ahv_number', JSON.stringify(res));
  assert.deepEqual([...res.employeeIds].sort(), [left, active].sort());
  assert.deepEqual(res.leftEmployeeIds, [left]);
});
