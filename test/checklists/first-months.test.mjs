/**
 * A company that starts in the middle of the year is asked to close the months it kept, not the ones before
 * (benchmark row chk-first-months, 23.12.2026). Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../support/year-end-book.mjs';

const monthsAsked = (b, period = '2026') => {
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period });
  const item = b.must('checklist_get', { runId }).items.find((i) => i.itemId === 'month_closes_done');
  return { status: item.status, ...item.validationResult.figures };
};

test('founded in September: September to November are asked for, and the year page counts four months', () => {
  const b = book({ at: '2026-09-05' });
  b.post('2026-09-10', '1020', '2800', 20000);
  b.goTo('2027-02-10');
  assert.deepEqual(monthsAsked(b).missing, ['2026-09', '2026-10', '2026-11']);
  const count = () => {
    const { summary, months } = b.must('closing_overview', { year: '2026' });
    const { closedMonths, monthCount } = b.must('closing_get', { period: '2026' });
    assert.deepEqual([summary.closedMonths, summary.monthCount, months.length], [closedMonths, monthCount, 12]);
    return [closedMonths, monthCount];
  };
  assert.deepEqual(count(), [0, 4]);
  for (const period of ['2026-09', '2026-10', '2026-11']) b.must('lock_period', { period, kind: 'soft' });
  assert.equal(monthsAsked(b).status, 'done');
  assert.deepEqual(count(), [3, 4]);
  // A month before the books that somebody locked (a filed quarter does) is no closed month of theirs.
  b.must('lock_period', { period: '2026-08', kind: 'soft' });
  assert.deepEqual(count(), [3, 4]);
});

test('a booking in an earlier month brings that month back, and a company that moved over starts the day after', () => {
  const b = book({ at: '2026-09-05' });
  b.goTo('2027-02-10');
  b.post('2026-06-10', '1020', '3200', 100);
  assert.deepEqual(monthsAsked(b).missing, ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);

  const moved = book({ at: '2027-02-10' });
  moved.must('set_opening_balances', { asOf: '2026-06-30', lines: [{ account: moved.acc('1020'), debitMinor: 100 }, { account: moved.acc('2800'), creditMinor: 100 }] });
  assert.deepEqual(monthsAsked(moved).missing, ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
});

test('a company that kept the whole year is asked for all of it, and another book\'s start changes nothing', () => {
  const b = book({ at: '2025-12-01' });
  b.goTo('2027-02-10');
  book({ at: '2026-09-05', beside: b });
  assert.equal(monthsAsked(b).missing.length, 11);
});

test('a year wholly before the books, asked for by hand, keeps its twelve months', () => {
  const b = book({ at: '2027-02-10' });
  assert.equal(monthsAsked(b).missing.length, 11);
  assert.equal(b.must('closing_get', { period: '2026' }).monthCount, 12);
});

test('a book beside one that began earlier keeps its own start', () => {
  const early = book({ at: '2026-02-05' });
  early.post('2026-02-10', '1020', '2800', 100);
  const late = book({ at: '2026-09-05', beside: early });
  late.post('2026-09-10', '1020', '2800', 100);
  late.goTo('2027-02-10');
  assert.deepEqual(monthsAsked(late).missing, ['2026-09', '2026-10', '2026-11']);
});
