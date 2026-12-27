/**
 * Whoever exports a report with a comparison gets the comparison in the file (benchmark row file-compare, 23.12.2026):
 * every figure of the screen, in the CSV and in the PDF, totals included. Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book } from '../support/year-end-book.mjs';

const years = { periodStart: '2027-01-01', periodEnd: '2027-06-30', compareTo: { periodStart: '2026-01-01', periodEnd: '2026-06-30' } };
const dates = { asOf: '2027-06-30', compareTo: { asOf: '2026-06-30' } };
const REPORTS = { trial: ['trial_balance', years], balance: ['balance_sheet', dates], income: ['income_statement', years] };

/** Two years side by side: a shop with a loss last year and an account only last year used. */
function shop() {
  const b = book({ at: '2028-02-15' });
  b.post('2026-01-05', '1020', '2800', 20000);
  b.post('2026-03-10', '1020', '3200', 1234.5);
  b.post('2026-04-10', '6500', '1020', 3000);
  b.post('2026-05-10', '1300', '1020', 400);
  b.post('2027-01-05', '1020', '1300', 400);
  b.post('2027-03-10', '1020', '3200', 6789);
  b.post('2027-04-10', '6000', '1020', 1500);
  return b;
}

const bytes = (artifact) => Buffer.from(artifact.base64, 'base64');
const csvOf = (b, kind, input) => bytes(b.must('export_statement', { kind, format: 'csv', ...input }).artifact).toString('utf8').trimEnd().split('\n').map((l) => l.match(/("[^"]*"|[^,]*)(?:,|$)/g).map((c) => c.replace(/,$/, '')).slice(0, l.endsWith(',') ? undefined : -1));
const pdfOf = (b, kind, input) => [...bytes(b.must('export_statement', { kind, format: 'pdf', ...input }).artifact).toString('latin1').matchAll(/Tm \((.*)\) Tj/g)].map((m) => m[1]);
const chf = (minor) => `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/** Each figure triple the page shows: this year, the comparison, the change. */
function triples(kind, page) {
  if (kind === 'trial') return [...page.rows, page.priorYears, page.totals].filter(Boolean).map((r) => [r.closingMinor, r.compareClosingMinor, r.deltaMinor]);
  const amount = kind === 'balance' ? ['balanceMinor', 'compareBalanceMinor'] : ['amountMinor', 'compareAmountMinor'];
  const rows = page.sections.flatMap((s) => [...s.lines.map((l) => [l[amount[0]], l[amount[1]], l.deltaMinor]), [s.subtotalMinor, s.compareSubtotalMinor, s.subtotalDeltaMinor]]);
  return kind === 'balance'
    ? [...rows, [page.aktivenMinor, page.compareAktivenMinor, page.aktivenDeltaMinor], [page.passivenMinor, page.comparePassivenMinor, page.passivenDeltaMinor]]
    : [...rows, [page.reingewinnMinor, page.compareReingewinnMinor, page.reingewinnDeltaMinor]];
}

for (const [kind, [verb, input]] of Object.entries(REPORTS)) {
  test(`${kind}: both files carry the comparison of every row and total, as the page shows it`, () => {
    const b = shop();
    const page = b.must(verb, input);
    const expected = triples(kind, page).map((t) => t.map((n) => n + 0)).sort();
    assert.ok(expected.some(([now, then]) => now === 0 && then !== 0), 'the scenario holds a row only last year had');

    const [head, ...rows] = csvOf(b, kind, input);
    assert.deepEqual(head.slice(-2), [kind === 'trial' ? 'compare_closing_minor' : 'compare_amount_minor', 'delta_minor']);
    assert.ok(rows.every((r) => r.length === head.length));
    assert.deepEqual(rows.map((r) => r.slice(-3).map(Number)).sort(), expected);

    const lines = pdfOf(b, kind, input);
    assert.ok(lines.some((l) => l === (kind === 'balance' ? 'Vergleich 2026-06-30' : 'Vergleich 2026-01-01 bis 2026-06-30')), lines.slice(0, 6).join('|'));
    const figures = lines.map((l) => l.trim().split(/\s+/).slice(-3)).filter((f) => f.length === 3 && f.every((x) => /^-?\d+\.\d\d$/.test(x)));
    assert.deepEqual(figures.sort(), expected.map((t) => t.map(chf)).sort());
    assert.ok(lines.every((l) => l.length <= 162), 'a row runs off the page');
  });

  test(`${kind}: without a comparison the file has the columns it always had`, () => {
    const b = shop();
    const { compareTo, ...plain } = input;
    const [head] = csvOf(b, kind, plain);
    assert.ok(!head.join().includes('compare'));
    assert.ok(!pdfOf(b, kind, plain).some((l) => l.includes('Vergleich')));
  });
}
