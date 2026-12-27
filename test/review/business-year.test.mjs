/**
 * With a business year that does not start in January, «2026» is one and the same year in the lock, the review, the packet,
 * the exports and the points of the year close (benchmark rows out-dossier-year and per-year-label, 23.12.2026).
 *
 * Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';
import { VERB_EVIDENCE } from '../../dist/core/checklists/anchor.js';

const DAYS = ['2026-02-10', '2026-06-10', '2027-02-10', '2027-04-10'];
const INSIDE = ['2026-06-10', '2027-02-10'];

function april() {
  const b = book({ at: '2027-05-10', fiscalYearStart: '04-01' });
  DAYS.forEach((day, i) => b.post(day, '1020', '3200', 1000 * (i + 1)));
  return b;
}
const csvOf = (artifact) => Buffer.from(artifact.base64, 'base64').toString('utf8');
const daysIn = (text) => DAYS.filter((d) => text.includes(d));

test('the review and the packet hold the days the lock of that year locks', () => {
  const b = april();
  const status = b.must('review_status', { period: '2026' });
  assert.deepEqual([status.periodStart, status.periodEnd], ['2026-04-01', '2027-03-31']);
  assert.deepEqual(daysIn(JSON.stringify(status)), INSIDE);
  const checks = b.must('review_checks', { period: '2026' });
  assert.deepEqual([checks.periodStart, checks.periodEnd, checks.total], ['2026-04-01', '2027-03-31', 2]);
  assert.match(JSON.stringify(b.must('prepare_period', { period: '2026' })), /2027-03-31/);
  b.must('lock_period', { period: '2026', kind: 'soft' });
  assert.deepEqual(DAYS.filter((d) => b.call('post_entry', b.entry(d, '1020', '3200', 1)).error === 'period_locked'), INSIDE);
});

test('the journal and the statements of a year are those of the business year, and the same dates answer the same file', () => {
  const b = april();
  const year = b.must('export_journal', { period: '2026' });
  assert.deepEqual([year.periodStart, year.periodEnd, daysIn(csvOf(year.artifact))], ['2026-04-01', '2027-03-31', INSIDE]);
  assert.deepEqual(b.must('export_journal', { from: '2026-04-01', to: '2027-03-31' }), year);
  // The calendar year is a free range here: it carries its dates, never the label of another year.
  const calendar = b.must('export_journal', { from: '2026-01-01', to: '2026-12-31' });
  assert.deepEqual([calendar.period, calendar.from, calendar.to], [null, '2026-01-01', '2026-12-31']);

  const pair = b.must('export_statements', { period: '2026', format: 'csv' });
  assert.deepEqual([pair.periodStart, pair.periodEnd], ['2026-04-01', '2027-03-31']);
  assert.equal(b.must('income_statement', { periodStart: '2026-04-01', periodEnd: '2027-03-31' }).reingewinnMinor, c(5000));
  assert.equal(csvOf(pair.artifacts[1]), csvOf(b.must('export_statement', { kind: 'income', format: 'csv', periodStart: '2026-04-01', periodEnd: '2027-03-31' }).artifact));
});

test('what the points of the year close bind is the year the run is about', () => {
  const b = april();
  const { runId } = b.must('checklist_start', { templateId: 'year_close', period: '2026' });
  const { periodStart, periodEnd } = b.must('checklist_get', { runId });
  for (const verb of ['export_statements', 'export_journal', 'prepare_period']) {
    const { payload } = VERB_EVIDENCE[verb](b.context(), { label: '2026', periodStart, periodEnd });
    assert.deepEqual([payload.periodStart, payload.periodEnd], [periodStart, periodEnd], verb);
  }
});

test('the MWST export keeps the calendar year, the tax period', () => {
  const b = april();
  b.must('vat_seed_defaults');
  b.must('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const res = b.must('export_vat', { period: '2026' });
  assert.equal(res.artifact.filename, 'mwst-2026-01-01-bis-2026-12-31.csv');
});

test('a business year from January and every month stay as they were, in this book and beside another', () => {
  const a = april();
  const b = book({ at: '2027-05-10', beside: a });
  b.post('2026-02-10', '1020', '3200', 10);
  const year = b.must('review_status', { period: '2026' });
  assert.deepEqual([year.periodStart, year.periodEnd, daysIn(JSON.stringify(year))], ['2026-01-01', '2026-12-31', ['2026-02-10']]);
  const month = a.must('review_status', { period: '2027-02' });
  assert.deepEqual([month.periodStart, month.periodEnd, daysIn(JSON.stringify(month))], ['2027-02-01', '2027-02-28', ['2027-02-10']]);
  assert.equal(a.call('review_status', { period: '2026-13' }).error, 'invalid_period');
});

test('the overview counts the entries of the business year that is running, from January on as well', () => {
  const b = book({ at: '2027-02-15', fiscalYearStart: '04-01' });
  for (const day of ['2026-02-10', '2026-06-10', '2027-01-10', '2027-02-10']) b.post(day, '1020', '3200', 100);
  const review = b.must('area_figures', { area: 'accounting' }).figures.find((f) => f.navId === 'review');
  assert.equal(review.value.n, 3);
  assert.equal(b.must('review_status', { period: '2026' }).open, 3);
});

test('any four digits and any two dates answer: from the beginning until today is a range like another', () => {
  const b = april();
  for (const from of ['0001-01-01', '0050-04-01', '9999-01-01']) {
    const to = from > '2027-04-30' ? '9999-12-31' : '2027-04-30';
    const { periodStart, periodEnd } = b.must('export_journal', { from, to });
    assert.deepEqual([periodStart, periodEnd], [from, to]);
    b.must('export_statements', { from, to, format: 'csv' });
  }
  for (const [year, end] of [['0000', '0001-03-31'], ['0050', '0051-03-31'], ['9998', '9999-03-31'], ['9999', '9999-12-31']]) {
    const { periodStart, periodEnd } = b.must('review_status', { period: year });
    assert.deepEqual([periodStart, periodEnd], [`${year}-04-01`, end]);
  }
});

test('the MWST preview of a year is the tax period and names its days; the hints of an agent read the business year', () => {
  const b = book({ at: '2027-05-10', fiscalYearStart: '04-01' });
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  for (const [day, amount] of [['2026-02-10', 1000], ['2026-06-10', 2000], ['2027-02-10', 4000]]) {
    b.must('post_entry', { ...b.entry(day, '1020', '3200', amount), lines: [{ account: b.acc('1020'), debit: c(amount * 1.081) }, { account: b.acc('3200'), credit: c(amount), taxCode: 'UST81' }, { account: b.acc('2200'), credit: c(amount * 0.081) }] });
  }
  const { vatPreview } = b.must('prepare_period', { period: '2026' }).packet;
  assert.deepEqual([vatPreview.periodStart, vatPreview.periodEnd], ['2026-01-01', '2026-12-31']);
  assert.equal(vatPreview.payableMinor, b.must('vat_return', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }).payableMinor);
  assert.ok(vatPreview.payableMinor > 0);

  const twins = ['2026-02-20', '2027-02-20'].map((day) => [b.post(day, '6500', '1020', 33).entryId, b.post(day, '6500', '1020', 33).entryId]);
  const seen = JSON.stringify(b.must('detect_anomalies', { period: '2026' }));
  assert.deepEqual(twins.map(([id]) => seen.includes(`"${id}"`)), [false, true]);
});
