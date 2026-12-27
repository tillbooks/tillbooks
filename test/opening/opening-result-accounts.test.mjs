/**
 * A balance list printed before the closing entry still carries income and expenses. Opened on the first day of a business
 * year, it made the old year's result the profit of the new one. Such a set is refused; on the last day of the old year, or
 * inside a year, the same list is right. Every figure is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book, c } from '../support/year-end-book.mjs';

const LIST = [
  { account: '1020', debitMinor: c(9000) },
  { account: '2800', creditMinor: c(1000) },
  { account: '3200', creditMinor: c(20_000) },
  { account: '6000', debitMinor: c(12_000) },
];
const ROWS = [
  { Konto: '1020', Soll: '9000.00', Haben: '' },
  { Konto: '2800', Soll: '', Haben: '1000.00' },
  { Konto: '3200', Soll: '', Haben: '20000.00' },
  { Konto: '6000', Soll: '12000.00', Haben: '' },
];
const profit = (b, from, to) => b.must('income_statement', { periodStart: from, periodEnd: to }).reingewinnMinor;
const entries = (b) => JSON.parse(b.journal()).length;

test('on the first day of the year every door refuses the list, names the result and the day it fits, and writes nothing', () => {
  const b = book({ at: '2027-01-05' });
  const answers = [
    b.call('preview_opening_balances', { lines: LIST }),
    b.call('set_opening_balances', { lines: LIST }),
    b.call('preview_opening_import', { rows: ROWS, mapping: { account: 'Konto', debit: 'Soll', credit: 'Haben' } }),
    b.call('import_opening_balances', { rows: ROWS, mapping: { account: 'Konto', debit: 'Soll', credit: 'Haben' } }),
  ];
  for (const r of answers) {
    assert.equal(r.error, 'opening_carries_result', JSON.stringify(r).slice(0, 300));
    assert.equal(r.lastDayBefore, '2026-12-31');
    assert.equal(r.resultMinor, c(8000));
    assert.deepEqual(r.accounts, [{ number: '3200', balanceMinor: -c(20_000) }, { number: '6000', balanceMinor: c(12_000) }]);
  }
  assert.equal(entries(b), 0);
});

test('the day the refusal names takes the same list: the result stays in the old year and closes into the equity', () => {
  const b = book({ at: '2027-01-05' });
  const refused = b.call('set_opening_balances', { lines: LIST });
  b.must('set_opening_balances', { asOf: refused.lastDayBefore, lines: LIST });
  b.post('2027-01-05', '1020', '3200', 100);
  assert.equal(profit(b, '2026-01-01', '2026-12-31'), c(8000));
  assert.equal(profit(b, '2027-01-01', '2027-12-31'), c(100));
  b.must('close_year', { year: '2026' });
  assert.equal(profit(b, '2027-01-01', '2027-12-31'), c(100), 'the close leaves the new year alone');
  assert.equal(b.net('2970'), -c(8000), 'and the old result stands in the equity');
});

test('a list of the running year belongs on the day of the switch, and the year keeps its result', () => {
  const b = book({ at: '2026-10-05' });
  const refused = b.call('set_opening_balances', { lines: LIST });
  assert.equal(refused.error, 'opening_carries_result');
  assert.match(refused.remedy, /the day of the switch/);
  b.must('set_opening_balances', { asOf: '2026-10-01', lines: LIST });
  assert.equal(profit(b, '2026-01-01', '2026-12-31'), c(8000));
});

test('a year that starts on 29 February starts on 1 March in the years between', () => {
  const b = book({ at: '2027-03-05', fiscalYearStart: '02-29' });
  assert.equal(b.call('preview_opening_balances', { asOf: '2027-03-01', lines: LIST }).error, 'opening_carries_result');
  assert.equal(b.call('preview_opening_balances', { asOf: '2027-03-02', lines: LIST }).ok, true);
});

test('the other way out works too: a list after the closing entry opens the first day', () => {
  const b = book({ at: '2027-01-05' });
  b.must('set_opening_balances', { lines: [LIST[0], LIST[1], { account: '2970', creditMinor: c(8000) }] });
  b.post('2027-01-05', '1020', '3200', 100);
  assert.equal(profit(b, '2027-01-01', '2027-12-31'), c(100));
});

test('it is the company\'s own first day: with a year from July the list passes on 1 January and is refused on 1 July', () => {
  const b = book({ at: '2027-07-05', fiscalYearStart: '07-01' });
  assert.equal(b.call('preview_opening_balances', { asOf: '2027-07-01', lines: LIST }).error, 'opening_carries_result');
  assert.equal(b.call('preview_opening_balances', { asOf: '2027-07-01', lines: LIST }).lastDayBefore, '2027-06-30');
  assert.equal(b.call('preview_opening_balances', { asOf: '2027-01-01', lines: LIST }).ok, true);
});

test('a line of 0.00 on an income account and a named difference account are no result of the old year', () => {
  const b = book({ at: '2027-01-05' });
  const zero = [{ account: '1020', debitMinor: c(1000) }, { account: '3200', creditMinor: 0 }, { account: '2800', creditMinor: c(999.95) }];
  const r = b.must('set_opening_balances', { lines: zero, differenceAccount: '6900' });
  assert.equal(r.differenceMinor, 5);
});
