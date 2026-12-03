// Q02 lo-pay-date: the pay day skips the workspace's own bank holidays (`payroll.bank_holidays`, empty by default, so
// only a weekend moves it). A list that does not read is refused, never silently ignored. Synthetic dates only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, must, setSetting, IBAN_A } from './payout-support.mjs';
import { payrollPayoutProfileSet, payrollNetPay, payDateFor, parseBankHolidays, nextBankDay } from '../../dist/core/payroll/payout.js';

test('Q02 lo-pay-date: parseBankHolidays reads MM-DD and YYYY-MM-DD, refuses anything else', () => {
  const ok = parseBankHolidays('12-25, 12-26,2026-04-03');
  assert.deepEqual([...ok.recurring], ['12-25', '12-26']);
  assert.deepEqual([...ok.dated], ['2026-04-03']);
  assert.deepEqual([...parseBankHolidays('').recurring], []);
  assert.equal(parseBankHolidays('25.12.'), null);
  assert.equal(parseBankHolidays('13-01'), null);
});

test('Q02 lo-pay-date: a listed day moves the pay day to the next bank day, past a weekend too', () => {
  const h = parseBankHolidays('12-25,12-26');
  // 25.12.2026 is a Friday, 26.12. a Saturday: the next bank day is Monday 28.12.
  assert.equal(nextBankDay('2026-12-25', h), '2026-12-28');
  // 25.12.2027 is a Saturday, so Monday 27.12. (26.12. is a Sunday anyway).
  assert.equal(nextBankDay('2027-12-25', h), '2027-12-27');
  assert.equal(nextBankDay('2026-11-25', h), '2026-11-25', 'an ordinary Wednesday stays');
});

test('Q02 lo-pay-date: empty by default keeps weekends only; the setting moves the run date; a bad list refuses', () => {
  const t = world();
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-25', 'default: Friday 25.12. stays');
  setSetting(t.ctx, 'payroll.bank_holidays', '12-25,12-26');
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-28');
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'bh').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'bh-p' }), 'profile');
  const pv = must(payrollNetPay(t.ctx, { runMonth: '2026-12', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'bh-1' }), 'preview');
  assert.equal(pv.preview.executionDate, '2026-12-28');
  setSetting(t.ctx, 'payroll.bank_holidays', 'Weihnachten');
  const bad = payrollNetPay(t.ctx, { runMonth: '2026-12', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'bh-2' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_setting');
  assert.equal(bad.setting, 'payroll.bank_holidays');
});
