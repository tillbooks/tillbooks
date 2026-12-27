// D282 point 3 (li-qst-letters): the payroll profile admits exactly the Quellensteuer tariff codes the ESTV defines
// in the record format valid from 1 January 2027 (§4.2, §4.5), and `payroll.qst_code_check = shape` keeps the form
// check before 17.12.2026. Synthetic people only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { setPayrollProfile } from '../../dist/core/payroll/index.js';
import { qstTariffCodeProblem, isQstTariffCode } from '../../dist/core/payroll/profileFields.js';
import { settingsSet } from '../../dist/core/settings/index.js';
import { settingDef } from '../../dist/core/settings/registry.js';
import { setup, addEmployee, capCtx } from './support.mjs';

const ALL = ['hr.read', 'hr.manage', 'hr.sensitive', 'manage_settings'];

test('li-qst-letters: every ESTV tariff group is admitted, F and O are refused as retired', () => {
  for (const letter of ['A', 'B', 'C', 'D', 'E', 'L', 'M', 'N', 'R', 'S', 'T', 'W', 'X', 'Y']) {
    assert.equal(isQstTariffCode(`${letter}0N`), true, `${letter}0N`);
    assert.equal(isQstTariffCode(`${letter}3Y`), true, `${letter}3Y`);
  }
  for (const letter of ['H', 'P', 'U', 'Z']) assert.equal(isQstTariffCode(`${letter}1Y`), true, `${letter}1Y`);
  assert.equal(qstTariffCodeProblem('F0N')?.reason, 'source_tax_tariff_retired');
  assert.equal(qstTariffCodeProblem('O2Y')?.reason, 'source_tax_tariff_retired');
  assert.equal(qstTariffCodeProblem('I0N')?.reason, 'source_tax_tariff_code', 'a letter the ESTV never defined');
  assert.equal(qstTariffCodeProblem('A0')?.reason, 'source_tax_tariff_code');
  assert.equal(qstTariffCodeProblem('A0X')?.reason, 'source_tax_tariff_code', 'church tax is Y or N');
});

test('li-qst-letters: the child rules: H, P, U need 1 to 9 children; G, Q, V are always G9N, Q9N, V9N', () => {
  for (const letter of ['H', 'P', 'U']) assert.equal(qstTariffCodeProblem(`${letter}0N`)?.reason, 'source_tax_tariff_children', `${letter}0N`);
  for (const letter of ['G', 'Q', 'V']) {
    assert.equal(isQstTariffCode(`${letter}9N`), true, `${letter}9N`);
    assert.equal(qstTariffCodeProblem(`${letter}0N`)?.reason, 'source_tax_tariff_progressive', `${letter}0N`);
    assert.equal(qstTariffCodeProblem(`${letter}9Y`)?.expected, `${letter}9N`);
  }
});

test('li-qst-letters: the fixed categories HEN, HEY, MEN, MEY, NON, NOY, SFN; no children digit', () => {
  for (const code of ['HEN', 'HEY', 'MEN', 'MEY', 'NON', 'NOY', 'SFN']) assert.equal(isQstTariffCode(code), true, code);
  assert.equal(isQstTariffCode('SFY'), false, 'the ESTV lists SF without church tax only');
  assert.equal(isQstTariffCode('HE0N'), false);
});

test('li-qst-letters: the canton-bound groups: R to V only GR, TI, VS; W to Z only TI; SFN only in the eight cantons', () => {
  assert.equal(isQstTariffCode('R0N', 'TI'), true);
  assert.equal(isQstTariffCode('R0N', 'GR'), true);
  assert.equal(qstTariffCodeProblem('R0N', 'ZH')?.reason, 'source_tax_tariff_canton');
  assert.equal(isQstTariffCode('W0N', 'TI'), true);
  assert.equal(qstTariffCodeProblem('W0N', 'VS')?.reason, 'source_tax_tariff_canton');
  assert.equal(isQstTariffCode('SFN', 'BS'), true);
  assert.equal(qstTariffCodeProblem('SFN', 'ZH')?.reason, 'source_tax_tariff_canton');
  assert.equal(isQstTariffCode('A0N', 'ZH'), true);
});

test('li-qst-letters: the profile refuses an invalid code and stores a valid one; shape keeps the form check', () => {
  assert.equal(settingDef('payroll.qst_code_check')?.default, 'law');
  const t = setup();
  const { employeeId } = addEmployee(t.ctx, {}, 'qst');
  const mgr = capCtx(t, 'mgr', ALL);
  assert.equal(settingsSet(mgr, { key: 'payroll.source_tax', value: 'on', idempotencyKey: 'qst-on' }).ok, true);
  const bad = setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'H0N' } }, idempotencyKey: 'qst-h0' });
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.reason, 'source_tax_tariff_children');
  // ESTV 2027 §4.4: D stands only in the Geneva tariff file (critic r1).
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'D0N' } }, idempotencyKey: 'qst-d-zh' }).reason, 'source_tax_tariff_canton', 'D outside GE');
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'GE', tariffCode: 'D0N' } }, idempotencyKey: 'qst-d' }).ok, true, 'D in GE');
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'HEN' } }, idempotencyKey: 'qst-he' }).ok, true, 'board fees');
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'W0N' } }, idempotencyKey: 'qst-w' }).reason, 'source_tax_tariff_canton');
  // shape: the check before 17.12.2026, for a code a canton issues before TILL knows it.
  assert.equal(settingsSet(mgr, { key: 'payroll.qst_code_check', value: 'shape', idempotencyKey: 'qst-shape' }).ok, true);
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'H0N' } }, idempotencyKey: 'qst-h0-shape' }).ok, true);
  assert.equal(setPayrollProfile(mgr, { employeeId, profile: { sourceTax: { canton: 'ZH', tariffCode: 'A0' } }, idempotencyKey: 'qst-a0-shape' }).error, 'invalid_input', 'the form still holds');
});
