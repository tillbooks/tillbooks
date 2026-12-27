/**
 * D329 (A03 US-A03.3): the carry of a year close takes 2979 as it stands on the year's last day, and nothing the new
 * year booked on it. The first test is the benchmark's row `year-carry-bound` (23.12.2026); every figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';
import { unsweptAfterClose } from '../../dist/core/ledger/yearClose.js';

const linesOf = (b, entryId) =>
  b.db.prepare('SELECT a.number, l.base_debit_minor - l.base_credit_minor AS net FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY a.number').all(entryId).map((r) => [r.number, r.net]);

test('a dividend booked on 2979 after the meeting stays in the new year; on 2970 it comes out the same', () => {
  for (const from of ['2979', '2970']) {
    const b = book({ at: '2027-05-10' });
    b.post('2026-03-10', '1020', '3200', 8000);
    b.post('2027-04-20', from, '1020', 3000);
    const closed = b.must('close_year', { year: '2026' });
    assert.equal(closed.result, c(8000));
    assert.deepEqual(linesOf(b, closed.carryEntryId), [['2970', -c(8000)], ['2979', c(8000)]]);
    assert.equal(-b.net('2970', '2026-12-31'), c(8000), from);
    assert.equal(b.net('2979', '2026-12-31'), 0, from);
    assert.equal(-b.net('2970') - b.net('2979'), c(5000), from);
  }
});

test('the next close carries that dividend: 2979 is at zero on its last day and 2970 holds both years less the dividend', () => {
  const b = book({ at: '2027-05-10' });
  b.post('2026-03-10', '1020', '3200', 8000);
  b.post('2027-04-20', '2979', '1020', 3000);
  b.must('close_year', { year: '2026' });
  b.post('2027-05-02', '1020', '3200', 1000);
  b.goTo('2028-02-10');
  b.post('2028-01-15', '2979', '1020', 40);
  const closed = b.must('close_year', { year: '2027' });
  assert.equal(closed.result, c(1000));
  assert.equal(b.net('2979', '2027-12-31'), 0);
  assert.equal(-b.net('2970', '2027-12-31'), c(6000));
  assert.equal(b.net('2979'), c(40));
});

test('the last day itself is still the old year, the first day is the new one', () => {
  const b = book({ at: '2027-02-10', fiscalYearStart: '02-01' });
  b.post('2026-03-10', '1020', '3200', 500);
  b.post('2027-01-31', '2979', '1020', 20);
  b.post('2027-02-01', '2979', '1020', 7);
  b.must('close_year', { year: '2026' });
  assert.equal(-b.net('2970', '2027-01-31'), c(480));
  assert.equal(b.net('2979', '2027-01-31'), 0);
  assert.equal(b.net('2979'), c(7));
});

test('a residual from before the year is still carried, and a loss with a payment on 2979 in the new year is carried whole', () => {
  const b = book({ at: '2027-05-10' });
  b.post('2025-07-01', '1020', '2979', 300);
  b.post('2026-03-10', '6500', '1020', 900);
  b.post('2027-02-01', '1020', '2979', 900); // the owner covers the loss
  const closed = b.must('close_year', { year: '2026' });
  assert.equal(closed.result, -c(900));
  assert.equal(b.net('2970', '2026-12-31'), c(600));
  assert.equal(b.net('2979', '2026-12-31'), 0);
  assert.equal(b.net('2979'), -c(900));
});

test('a year whose only movement on 2979 is in the new year closes without a carry entry', () => {
  const b = book({ at: '2027-05-10' });
  b.post('2027-02-01', '2979', '1020', 25);
  const closed = b.must('close_year', { year: '2026' });
  assert.deepEqual([closed.closingEntryId, closed.carryEntryId], [null, null]);
  assert.equal(b.net('2979'), c(25));
});

test('the read-back before the seal asks the same day: it names 2979 when the old year leaves it standing, not for the new one', () => {
  const b = book({ at: '2027-05-10' });
  b.post('2027-04-20', '2979', '1020', 3000);
  const ask = () => unsweptAfterClose(b.context(), '2026-01-01', '2026-12-31', b.acc('2979'));
  assert.deepEqual(ask(), []);
  b.post('2026-04-20', '2979', '1020', 1);
  assert.deepEqual(ask(), ['2979']);
});

/** What stands on 2979 and 2970 at the end of a year, as a credit in francs. */
const equity = (b, year) => ['2979', '2970'].map((n) => -b.net(n, `${year}-12-31`) / 100 + 0);

test('an older year closed after a newer one does not carry again what the newer close took', () => {
  const b = book({ at: '2027-05-10' });
  b.post('2025-12-31', '1020', '2979', 8000); // closed in the old program, its result stands on 2979
  b.post('2026-05-01', '1020', '3200', 1000);
  b.must('close_year', { year: '2026' });
  assert.deepEqual(equity(b, 2026), [0, 9000]);
  const older = b.must('close_year', { year: '2025' });
  assert.deepEqual([older.closingEntryId, older.carryEntryId], [null, null]);
  assert.deepEqual(equity(b, 2026), [0, 9000], 'the sealed year did not move');
  assert.deepEqual(equity(b, 2025), [8000, 0]);
});

test('an older year with a result of its own carries that and no more, and the next close leaves nothing behind', () => {
  const b = book({ at: '2028-05-10' });
  b.post('2025-12-31', '1020', '2979', 8000);
  b.post('2027-05-01', '2979', '1020', 3000);
  b.post('2027-06-01', '1020', '3200', 500);
  b.must('close_year', { year: '2027' });
  assert.deepEqual(equity(b, 2027), [0, 5500]);
  b.post('2026-05-01', '1020', '3200', 1000); // booked late, into a year that was still open
  const older = b.must('close_year', { year: '2026' });
  assert.deepEqual(linesOf(b, older.carryEntryId), [['2970', -c(1000)], ['2979', c(1000)]]);
  assert.deepEqual(equity(b, 2027), [0, 6500]);
  // A late booking on 2979 into the year still open waits for the next close.
  b.post('2025-11-01', '2979', '1020', 40);
  b.must('close_year', { year: '2025' });
  assert.deepEqual(equity(b, 2027), [-40, 6500]);
  b.goTo('2029-02-10');
  b.must('close_year', { year: '2028' });
  assert.deepEqual(equity(b, 2028), [0, 6460]);
});

test('a hard lock somebody set on a later year is no close: the older year carries what stands on 2979', () => {
  const b = book({ at: '2028-05-10' });
  b.post('2025-12-31', '1020', '2979', 8000);
  b.must('lock_period', { period: '2027', kind: 'hard' });
  b.must('close_year', { year: '2026' });
  assert.deepEqual(equity(b, 2026), [0, 8000]);
});

test('another book\'s sealed year does not keep this one from carrying', () => {
  const a = book({ at: '2028-05-10' });
  const z = book({ at: '2028-05-10', beside: a });
  z.must('close_year', { year: '2027' });
  a.post('2025-07-01', '1020', '2979', 300);
  a.must('close_year', { year: '2026' });
  assert.deepEqual(equity(a, 2026), [0, 300]);
});

test('§H-TENANT and §H-IDEMPOTENT: another book\'s 2979 is not carried, and a repeated close writes nothing', () => {
  const a = book({ at: '2027-05-10' });
  const z = book({ at: '2027-05-10', beside: a });
  a.post('2026-03-10', '1020', '3200', 8000);
  z.post('2026-03-10', '1020', '2979', 555);
  a.post('2027-04-20', '2979', '1020', 3000);
  const first = a.must('close_year', { year: '2026', idempotencyKey: 'close' });
  assert.equal(-a.net('2970', '2026-12-31'), c(8000));
  assert.equal(z.net('2979'), -c(555));
  const before = a.journal();
  assert.deepEqual(a.must('close_year', { year: '2026', idempotencyKey: 'close' }), first);
  assert.equal(a.journal(), before);
});
