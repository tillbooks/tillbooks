// Q02 lo-pay-date: the pay day skips the weekend, the SIC closing days under `payroll.pay_day_calendar = sic` (the
// default of a new book, D273; the one list is `bankingCalendar.ts`) and the workspace's own `payroll.bank_holidays`.
// `own_list` keeps the weekend and the own list only. A list that does not read is refused, never silently ignored.
// Synthetic dates only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { world, addEmployee, must, setSetting, IBAN_A } from './payout-support.mjs';
import { payrollPayoutProfileSet, payrollNetPay, payDateFor, parseBankHolidays, nextBankDay } from '../../dist/core/payroll/payout.js';
import { nextBankingDay } from '../../dist/core/banking/bankingCalendar.js';

const NONE = () => parseBankHolidays('');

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
  assert.equal(nextBankDay('2026-12-25', h, 'own_list'), '2026-12-28');
  // 25.12.2027 is a Saturday, so Monday 27.12. (26.12. is a Sunday anyway).
  assert.equal(nextBankDay('2027-12-25', h, 'own_list'), '2027-12-27');
  assert.equal(nextBankDay('2026-11-25', h, 'own_list'), '2026-11-25', 'an ordinary Wednesday stays');
});

test('Q02 lo-pay-date (D273): under sic the pay day moves off every SIC closing day, as SIX publishes them', () => {
  const sic = (d) => nextBankDay(d, NONE(), 'sic');
  assert.equal(sic('2026-01-01'), '2026-01-05', 'New Year (Thu) and Berchtoldstag (Fri), then the weekend');
  assert.equal(sic('2026-04-03'), '2026-04-07', 'Good Friday, the weekend and Easter Monday');
  assert.equal(sic('2028-05-01'), '2028-05-02', '1 May (a Monday)');
  assert.equal(sic('2026-05-14'), '2026-05-15', 'Ascension');
  assert.equal(sic('2026-05-25'), '2026-05-26', 'Whit Monday');
  assert.equal(sic('2025-08-01'), '2025-08-04', '1 August (a Friday)');
  assert.equal(sic('2026-12-25'), '2026-12-28', 'Christmas (Fri) and St Stephen (Sat)');
  assert.equal(sic('2026-12-24'), '2026-12-24', '24 December clears');
  assert.equal(sic('2026-12-31'), '2026-12-31', '31 December clears');
  assert.equal(nextBankDay('2028-05-01', NONE(), 'own_list'), '2028-05-01', 'own_list: 1 May stays');
  // The own list still adds its days on top: 2.5.2028 listed moves 1 May past it to Wednesday.
  assert.equal(nextBankDay('2028-05-01', parseBankHolidays('2028-05-02'), 'sic'), '2028-05-03');
});

test('Q02 lo-pay-date (D273): with no own days, sic is exactly the SIC banking-day calendar, every day 2024 to 2032', () => {
  const d = new Date('2024-01-01T00:00:00Z');
  for (; d.getUTCFullYear() < 2033; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    assert.equal(nextBankDay(day, NONE(), 'sic'), nextBankingDay('SIC', day), day);
  }
});

test('Q02 lo-pay-date: a new book skips SIC closing days; own_list keeps the weekend and the list; a bad list refuses', () => {
  const t = world();
  // The calendar under the roll forward (`payroll.pay_day_roll = next`); the default roll back has its own suite.
  setSetting(t.ctx, 'payroll.pay_day_roll', 'next');
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-28', 'default sic: Christmas and St Stephen are skipped');
  assert.equal(payDateFor(t.ctx, '2026-05'), '2026-05-26', 'default sic: Whit Monday 25.5. is skipped');
  setSetting(t.ctx, 'payroll.pay_day', 1);
  assert.equal(payDateFor(t.ctx, '2028-05'), '2028-05-02', 'default sic: 1 May is skipped');
  setSetting(t.ctx, 'payroll.pay_day', 25);
  setSetting(t.ctx, 'payroll.pay_day_calendar', 'own_list');
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-25', 'own_list: Friday 25.12. stays');
  assert.equal(payDateFor(t.ctx, '2026-05'), '2026-05-25', 'own_list: Whit Monday stays');
  setSetting(t.ctx, 'payroll.bank_holidays', '12-25,12-26');
  assert.equal(payDateFor(t.ctx, '2026-12'), '2026-12-28', 'own_list: the listed days move it');
  const a = addEmployee(t.ctx, { firstName: 'Lena', lastName: 'Beispiel', name: 'Lena Beispiel' }, 'bh').employeeId;
  must(payrollPayoutProfileSet(t.ctx, { employeeId: a, iban: IBAN_A, idempotencyKey: 'bh-p' }), 'profile');
  const pv = must(payrollNetPay(t.ctx, { runMonth: '2026-12', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'bh-1' }), 'preview');
  assert.equal(pv.preview.executionDate, '2026-12-28');
  setSetting(t.ctx, 'payroll.bank_holidays', '');
  setSetting(t.ctx, 'payroll.pay_day_calendar', 'sic');
  const pv2 = must(payrollNetPay(t.ctx, { runMonth: '2026-05', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'bh-3' }), 'preview sic');
  assert.equal(pv2.preview.executionDate, '2026-05-26', 'the run file is dated the next SIC banking day');
  setSetting(t.ctx, 'payroll.bank_holidays', 'Weihnachten');
  const bad = payrollNetPay(t.ctx, { runMonth: '2026-12', bankAccountId: t.bankAccountId, lines: [{ employeeId: a, netMinor: 100000 }], idempotencyKey: 'bh-2' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid_setting');
  assert.equal(bad.setting, 'payroll.bank_holidays');
});
