// A08 §11, F01 §0b: the period rules of a statement. Pure calendar arithmetic, every expected date written out by hand.
// The Studio's period menu imports the same functions, so these are also the dates the page shows.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  compareAsOfFor,
  comparePeriodFor,
  movingRange,
  movingRuleFor,
  quarterRange,
  resolvePeriod,
  statementInput,
  untilToday,
  yearRange,
} from '../../dist/core/reports/index.js';

const TODAY = '2026-12-22';

test('a moving period on a calendar fiscal year: the running one ends today, the last one is whole', () => {
  assert.deepEqual(movingRange('year', 'current', '01-01', TODAY), { from: '2026-01-01', to: '2026-12-22' });
  assert.deepEqual(movingRange('year', 'last', '01-01', TODAY), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(movingRange('quarter', 'current', '01-01', TODAY), { from: '2026-10-01', to: '2026-12-22' });
  assert.deepEqual(movingRange('quarter', 'last', '01-01', TODAY), { from: '2026-07-01', to: '2026-09-30' });
  assert.deepEqual(movingRange('month', 'current', '01-01', TODAY), { from: '2026-12-01', to: '2026-12-22' });
  assert.deepEqual(movingRange('month', 'last', '01-01', TODAY), { from: '2026-11-01', to: '2026-11-30' });
});

test('it moves over a year end and a leap February', () => {
  assert.deepEqual(movingRange('month', 'last', '01-01', '2027-01-03'), { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(movingRange('quarter', 'last', '01-01', '2027-01-03'), { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(movingRange('month', 'last', '01-01', '2028-03-31'), { from: '2028-02-01', to: '2028-02-29' });
});

test('year and quarter follow the fiscal year of the workspace', () => {
  assert.deepEqual(movingRange('year', 'current', '07-01', TODAY), { from: '2026-07-01', to: '2026-12-22' });
  assert.deepEqual(movingRange('year', 'last', '07-01', TODAY), { from: '2025-07-01', to: '2026-06-30' });
  assert.deepEqual(movingRange('quarter', 'last', '07-01', TODAY), { from: '2026-07-01', to: '2026-09-30' });
  assert.deepEqual(movingRange('quarter', 'last', '02-01', '2026-02-10'), { from: '2025-11-01', to: '2026-01-31' });
  assert.deepEqual(quarterRange(2026, 4, '02-01'), { from: '2026-11-01', to: '2027-01-31' });
  assert.deepEqual(yearRange(2027, '03-01'), { from: '2027-03-01', to: '2028-02-29' });
});

test('the four quarters of a fiscal year join without a gap or an overlap, whatever its first day', () => {
  for (const start of ['01-01', '02-01', '07-01', '10-15', '12-31', '11-30', '08-31', '05-31']) {
    const year = yearRange(2026, start);
    let next = year.from;
    for (let quarter = 1; quarter <= 4; quarter += 1) {
      const range = quarterRange(2026, quarter, start);
      assert.equal(range.from, next, `${start} Q${quarter}`);
      next = new Date(Date.parse(`${range.to}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    }
    assert.equal(quarterRange(2026, 4, start).to, year.to, `${start}: the last quarter ends the year`);
  }
});

test('a fixed period stays, whatever today is, and a period ahead of today is not cut', () => {
  const fixed = { mode: 'fixed', from: '2026-04-01', to: '2026-06-30' };
  assert.deepEqual(resolvePeriod(fixed, '01-01', TODAY), { from: '2026-04-01', to: '2026-06-30' });
  assert.deepEqual(resolvePeriod(fixed, '01-01', '2031-01-01'), { from: '2026-04-01', to: '2026-06-30' });
  assert.deepEqual(untilToday({ from: '2027-01-01', to: '2027-12-31' }, TODAY), { from: '2027-01-01', to: '2027-12-31' });
});

test('only dates a rule means today can move along', () => {
  assert.deepEqual(movingRuleFor({ from: '2026-07-01', to: '2026-09-30' }, '01-01', TODAY), { span: 'quarter', which: 'last' });
  assert.deepEqual(movingRuleFor({ from: '2026-01-01', to: TODAY }, '01-01', TODAY), { span: 'year', which: 'current' });
  assert.equal(movingRuleFor({ from: '2026-04-01', to: '2026-06-30' }, '01-01', TODAY), null);
});

test('Vorperiode: a whole month, quarter or year compares with the one before it, any other range with the same length', () => {
  const before = (from, to) => {
    const w = comparePeriodFor('period', from, to);
    return `${w.periodStart}..${w.periodEnd}`;
  };
  assert.equal(before('2026-07-01', '2026-09-30'), '2026-04-01..2026-06-30');
  assert.equal(before('2026-04-01', '2026-06-30'), '2026-01-01..2026-03-31', 'the second quarter never picks up the year-end bookings');
  assert.equal(before('2026-03-01', '2026-03-31'), '2026-02-01..2026-02-28');
  assert.equal(before('2025-01-01', '2025-12-31'), '2024-01-01..2024-12-31');
  assert.equal(before('2028-01-01', '2028-12-31'), '2027-01-01..2027-12-31');
  assert.equal(before('2025-07-15', '2026-07-14'), '2024-07-15..2025-07-14', 'a year that begins in the middle of a month');
  assert.equal(before('2026-01-10', '2026-01-19'), '2025-12-31..2026-01-09', 'two free dates: ten days before ten days');
  assert.equal(before('2026-10-01', '2026-12-22'), '2026-07-10..2026-09-30', 'a quarter still running: as many days before it');
});

test('Vorjahr: the end of February answers the end of February', () => {
  assert.deepEqual(comparePeriodFor('year', '2029-02-01', '2029-02-28'), { periodStart: '2028-02-01', periodEnd: '2028-02-29' });
  assert.equal(compareAsOfFor('year', '2029-01-01', '2029-02-28'), '2028-02-29');
  assert.equal(compareAsOfFor('year', '2028-01-01', '2028-02-28'), '2027-02-28', 'the 28th of a leap year is no month end');
});

test('in January the rule the person meant wins over the year with the same dates', () => {
  const january = { from: '2027-01-01', to: '2027-01-10' };
  assert.deepEqual(movingRuleFor(january, '01-01', '2027-01-10'), { span: 'year', which: 'current' });
  assert.deepEqual(movingRuleFor(january, '01-01', '2027-01-10', 'month'), { span: 'month', which: 'current' });
  assert.deepEqual(movingRuleFor(january, '01-01', '2027-01-10', 'quarter'), { span: 'quarter', which: 'current' });
  assert.equal(movingRuleFor({ from: '2027-01-02', to: '2027-01-10' }, '01-01', '2027-01-10', 'month'), null, 'meant is no licence to invent one');
});

test('a fiscal year said to start on 29 February resolves to real days in every year, 1 March where there is none', () => {
  assert.deepEqual(movingRange('year', 'last', '02-29', '2027-06-01'), { from: '2026-03-01', to: '2027-02-28' });
  assert.deepEqual(movingRange('year', 'last', '02-29', '2029-06-01'), { from: '2028-02-29', to: '2029-02-28' });
  for (const today of ['2027-06-01', '2028-02-28', '2028-02-29', '2029-01-15']) {
    for (const which of ['current', 'last']) {
      const range = movingRange('year', which, '02-29', today);
      for (const day of [range.from, range.to]) assert.equal(new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10), day);
    }
  }
});

test('the comparison window of the other choices', () => {
  assert.deepEqual(comparePeriodFor('year', '2028-02-01', '2028-02-29'), { periodStart: '2027-02-01', periodEnd: '2027-02-28' });
  assert.equal(comparePeriodFor('none', '2026-01-01', '2026-01-31'), null);
  assert.equal(compareAsOfFor('period', '2026-07-01', '2026-09-30'), '2026-06-30');
  assert.equal(compareAsOfFor('year', '2026-07-01', '2026-09-30'), '2025-09-30');
});

test('the input of each verb is exactly what that verb takes', () => {
  const range = { from: '2026-07-01', to: '2026-09-30' };
  assert.deepEqual(statementInput('balance_sheet', range, 'year'), { asOf: '2026-09-30', compareTo: { asOf: '2025-09-30' } });
  assert.deepEqual(statementInput('income_statement', range, 'archive'), {
    periodStart: '2026-07-01',
    periodEnd: '2026-09-30',
    compareTo: { periodStart: '2025-07-01', periodEnd: '2025-09-30', source: 'archive' },
  });
  assert.deepEqual(statementInput('trial_balance', range, 'none'), { periodStart: '2026-07-01', periodEnd: '2026-09-30' });
  assert.deepEqual(statementInput('general_ledger', range, 'none', 'acc_1'), { accountId: 'acc_1', periodStart: '2026-07-01', periodEnd: '2026-09-30' });
});
