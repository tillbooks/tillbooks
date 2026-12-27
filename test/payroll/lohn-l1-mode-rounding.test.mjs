// Lohn slice L1 (D282 points 2 and 10, US-Q04.22, US-Q02.11): the hidden switch gate and the one rounding
// function of the in-house compute. Synthetic people and amounts only.
//
// The gate: `payroll.mode = inhouse` cannot be written by any path while `PAYROLL_INHOUSE_READY` is false
// (`payroll_inhouse_not_ready`), the served schema does not offer it, and `off` / `handoff` write as today.
// The rounding: Swissdec Richtlinien 6.0.1 (Ausgabe 25.11.2026) §5.1.1, commercial 5-Rappen rounding, re-read
// 20.12.2026. Pure; no hand-off path calls it.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, setSetting } from './payout-support.mjs';
import { settingsSet, settingsReset, settingsList, settingRuleProblem, getSetting } from '../../dist/core/settings/settings.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { PAYROLL_INHOUSE_READY, payrollModeWriteRefusal } from '../../dist/core/payroll/mode.js';
import { roundPayroll, roundPayrollRappen } from '../../dist/core/payroll/inhouse/round.js';

test('L1 gate: PAYROLL_INHOUSE_READY is false until L12, and payroll.mode still defaults to handoff', () => {
  assert.equal(PAYROLL_INHOUSE_READY, false);
  assert.equal(settingDef('payroll.mode')?.default, 'handoff');
  const t = world();
  assert.equal(getSetting(t.ctx, 'payroll.mode'), 'handoff');
});

test('L1 gate: settings_set of inhouse is refused payroll_inhouse_not_ready and writes nothing', () => {
  const t = world();
  const before = t.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?').get(t.ctx.workspaceId).n;
  const res = settingsSet(t.ctx, { key: 'payroll.mode', value: 'inhouse', idempotencyKey: 'mode-in' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'payroll_inhouse_not_ready');
  assert.equal(getSetting(t.ctx, 'payroll.mode'), 'handoff');
  const after = t.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting_change WHERE workspace_id = ?').get(t.ctx.workspaceId).n;
  assert.equal(after, before);
});

test('L1 gate: off and handoff are written as today, and a reset returns to handoff', () => {
  const t = world();
  setSetting(t.ctx, 'payroll.mode', 'off');
  assert.equal(getSetting(t.ctx, 'payroll.mode'), 'off');
  setSetting(t.ctx, 'payroll.mode', 'handoff');
  assert.equal(getSetting(t.ctx, 'payroll.mode'), 'handoff');
  setSetting(t.ctx, 'payroll.mode', 'off');
  const reset = settingsReset(t.ctx, { key: 'payroll.mode', idempotencyKey: 'mode-reset' });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(getSetting(t.ctx, 'payroll.mode'), 'handoff');
});

test('L1 gate: a configuration package (config_apply screens through settingRuleProblem) cannot carry inhouse', () => {
  const t = world();
  assert.equal(settingRuleProblem(t.ctx, 'payroll.mode', 'inhouse')?.error, 'payroll_inhouse_not_ready');
  assert.equal(settingRuleProblem(t.ctx, 'payroll.mode', 'handoff'), null);
  assert.equal(settingRuleProblem(t.ctx, 'payroll.mode', 'off'), null);
});

test('L1 gate: from L12 a direct write answers payroll_switch_required (the refusal shape is pinned now)', () => {
  assert.equal(payrollModeWriteRefusal('inhouse', true)?.error, 'payroll_switch_required');
  assert.equal(payrollModeWriteRefusal('inhouse', false)?.error, 'payroll_inhouse_not_ready');
  assert.equal(payrollModeWriteRefusal('handoff', true), null);
});

test('L1 gate: the served schema does not offer inhouse; a book already holding it (fixture) still sees it', () => {
  const t = world();
  const view = settingsList(t.ctx).settings.find((s) => s.key === 'payroll.mode');
  assert.deepEqual(view.schema.values, ['off', 'handoff']);
  // The registry itself keeps the value (tests and L12 need it).
  assert.deepEqual(settingDef('payroll.mode').schema.values, ['off', 'handoff', 'inhouse']);
  // A store fixture sets the row directly, never through the gate.
  t.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'payroll.mode', '\"inhouse\"', ?, 'fixture')")
    .run(t.ctx.workspaceId, '2026-12-20T00:00:00.000Z');
  const held = settingsList(t.ctx).settings.find((s) => s.key === 'payroll.mode');
  assert.deepEqual(held.schema.values, ['off', 'handoff', 'inhouse']);
});

test('L1 keys: rounding and rounding account exist with their defaults; the claim keys arrive with L1c, defaults unchanged (R-L19)', () => {
  assert.equal(settingDef('payroll.rounding')?.default, 'five_rappen');
  assert.deepEqual(settingDef('payroll.rounding')?.schema.values, ['five_rappen', 'one_rappen']);
  assert.equal(settingDef('payroll.rounding_account')?.default, '5700');
  // R-L19: the claim (carry_forward, payroll.claim_writeoff_account, payroll.claim_only_list) is slice L1c's, built on
  // top of L1; each default keeps today's behaviour (D278): refuse stops the run, refuse books nothing.
  assert.deepEqual(settingDef('payroll.negative_net')?.schema.values, ['refuse', 'skip', 'carry_forward']);
  assert.equal(settingDef('payroll.claim_writeoff_account')?.default, '5800');
  assert.equal(settingDef('payroll.claim_only_list')?.default, 'refuse');
  // R-L18: payroll.claim_overpaid arrived with L4, with both values (an enum with one value is no choice).
  assert.deepEqual([settingDef('payroll.claim_overpaid')?.default, settingDef('payroll.claim_overpaid')?.schema.values], ['hold', ['hold', 'pay_with_next_run']]);
  assert.equal(settingDef('payroll.negative_net')?.default, 'refuse');
  for (const k of ['payroll.rounding', 'payroll.rounding_account']) assert.equal(settingDef(k)?.humanOnly, true, k);
});

test('US-Q02.11: roundPayroll rounds commercially to 5 Rappen, a half away from zero (Swissdec 6.0.1 §5.1.1)', () => {
  // 4'333.33 x 5.3 % = 229.666... -> 229.65 (the US-Q02.11 example).
  assert.equal(roundPayroll(433333n * 53n, 1000n, 'five_rappen'), 22965);
  // The invoice: 12'999.99 x 10.6 % = 1'377.99894 -> 1'378.00; residue against six lines of 229.65 is 0.10.
  const invoice = roundPayroll(1299999n * 106n, 1000n, 'five_rappen');
  assert.equal(invoice, 137800);
  assert.equal(invoice - 6 * 22965, 10);
  // Halves: 2.5 Rappen -> 5; 7.5 -> 10; just below a half stays down.
  assert.equal(roundPayroll(25, 10, 'five_rappen'), 5);
  assert.equal(roundPayroll(75, 10, 'five_rappen'), 10);
  assert.equal(roundPayroll(249, 100, 'five_rappen'), 0);
  // Symmetric for a deduction: -2.5 -> -5.
  assert.equal(roundPayroll(-25, 10, 'five_rappen'), -5);
  // one_rappen: to the Rappen, same order: 229.666 -> 229.67.
  assert.equal(roundPayroll(433333n * 53n, 1000n, 'one_rappen'), 22967);
  assert.equal(roundPayrollRappen(12347, 'five_rappen'), 12345);
  assert.equal(roundPayrollRappen(12348, 'five_rappen'), 12350);
  assert.throws(() => roundPayroll(1, 0, 'five_rappen'), RangeError);
  assert.throws(() => roundPayrollRappen(1.5, 'five_rappen'), RangeError);
});

test('US-Q02.11 boundary: the hand-off split is untouched (a provider net of 4231.33 split 40 % still pays 1692.53)', async () => {
  const { shareOf } = await import('../../dist/core/payroll/payout.js');
  assert.equal(shareOf(423133, 4000), 169253);
});
