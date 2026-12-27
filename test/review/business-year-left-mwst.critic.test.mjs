// @ts-nocheck
/**
 * A business year from April in which the company left the MWST on 1 January (train 12): the review and the statements
 * keep the business year, the MWST its calendar year; each day asks for a tax code by its own registration; and closing
 * the year moves no figure of its statements (D331). Invented data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { book, c } from '../support/year-end-book.mjs';
import { needsTaxCode } from '../../dist/core/vat/needsTaxCode.js';
import { makeContext } from '../../dist/core/context.js';

const textOf = (r) => r.artifacts.map((x) => Buffer.from(x.base64, 'base64').toString('utf8')).join('\n');

test('review, statements, MWST preview and filed quarters each keep their own year, before the close and after it', (t) => {
  const b = book({ at: '2027-05-10', fiscalYearStart: '04-01' });
  t.after(() => b.store.close());
  b.must('vat_seed_defaults');
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  const sale = (date, net) => b.must('post_entry', { date, source: 'manual', description: 'Verkauf', lines: [{ account: b.acc('1020'), debit: c(net * 1.081) }, { account: b.acc('3200'), credit: c(net), taxCode: 'UST81' }, { account: b.acc('2200'), credit: c(net * 0.081) }] });
  for (const [day, net] of [['2026-02-10', 1000], ['2026-06-10', 2000], ['2026-11-10', 3000]]) sale(day, net);
  b.post('2026-05-10', '6000', '1020', 500);
  b.must('vat_configure', { method: 'none', timing: 'soll', registered: false, methodChange: { validFrom: '2027-01-01' } });
  b.post('2027-02-10', '1020', '3200', 700);
  b.post('2027-04-10', '1020', '3200', 90);

  const asks = (day) => needsTaxCode(makeContext(b.store, { workspaceId: b.workspaceId, clock: b.deps.clock, ids: b.deps.ids }), [{ taxCode: null }], {}, day)?.error ?? null;
  const read = () => ({
    review: ((r) => [r.periodStart ?? r.from ?? null, r.total])(b.must('review_status', { period: '2026' })),
    asks: ['2026-12-31', '2027-01-01', '2027-03-31'].map(asks),
    vat: ((r) => [r.periodStart, r.periodEnd, r.payableMinor, r.artifact.base64])(b.must('export_vat', { period: '2026' })),
    statements: textOf(b.must('export_statements', { period: '2026', format: 'csv' })),
  });
  b.must('close_year', { year: '2025' });
  for (const q of ['2026-Q1', '2026-Q2', '2026-Q3', '2026-Q4']) b.must('vat_mark_filed', { period: q });
  const before = read();
  assert.equal(before.review[1], 4, 'June, November, May and February: the business year April to March');
  assert.deepEqual(before.asks, ['needs_tax_code', null, null]);
  assert.deepEqual(before.vat.slice(0, 3), ['2026-01-01', '2026-12-31', 48_600], 'on 6 000.00, all three sales of the calendar year');
  assert.equal(b.call('post_entry', { date: '2026-12-10', source: 'manual', description: 'Nachtrag', lines: [{ account: b.acc('1020'), debit: 10810 }, { account: b.acc('3200'), credit: 10000, taxCode: 'UST81' }, { account: b.acc('2200'), credit: 810 }] }).error, 'period_locked', 'the filed quarter takes no more turnover');
  const closed = b.must('close_year', { year: '2026' });
  assert.equal(closed.result, c(5200));
  const after = read();
  assert.equal(after.statements, before.statements);
  assert.deepEqual(after.vat, before.vat);
  assert.deepEqual(after.asks, before.asks);
});
