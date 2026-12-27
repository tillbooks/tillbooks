/**
 * D331 (A08 §12): the statements around the turn of a fiscal year. Before a year is closed, after it, and in the new year
 * while the old one is still open, every page says the same about the same year.
 *
 * The first four tests are the benchmark's reproductions (`books-a.mjs`, 23.12.2026): `out-profit-after-seal`,
 * `per-open-year`, `tri-before-close` and `cmp-all-accounts`. Figures are worked out by hand, in francs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';
import { computeTrialBalance } from '../../dist/core/reports/index.js';
import { postEntry } from '../../dist/core/ledger/postEntry.js';

const Y = (year) => ({ periodStart: `${year}-01-01`, periodEnd: `${year}-12-31` });

/** 2026: capital 50'000, income 10'000, cost 3'000, so a result of 7'000. 2027: income 4'000. */
function twoYears(at = '2028-02-10') {
  const b = book({ at });
  b.post('2026-01-05', '1020', '2800', 50000);
  b.post('2026-05-10', '1020', '3200', 10000);
  b.post('2026-08-20', '6500', '1020', 3000);
  b.post('2027-03-15', '1020', '3200', 4000);
  return b;
}

const francs = (minor) => minor / 100 + 0;
const bilanz = (b, asOf, compareTo) => {
  const r = b.must('balance_sheet', { asOf, ...(compareTo ? { compareTo: { asOf: compareTo } } : {}) });
  assert.equal(r.reconciles, true, JSON.stringify(r.reconciliation));
  const lines = r.sections.flatMap((s) => s.lines);
  const line = (key) => lines.find((l) => l.key === key || l.account?.number === key);
  return { raw: r, of: (key) => francs(line(key)?.balanceMinor ?? 0), then: (key) => francs(line(key)?.compareBalanceMinor ?? 0) };
};
const saldo = (b, period, compareTo, call = 'must') => {
  const r = b[call]('trial_balance', { ...period, ...(compareTo ? { compareTo } : {}) });
  assert.equal(r.reconciles, true, JSON.stringify(r.reconciliation));
  const row = (n) => r.rows.find((x) => x.account.number === n);
  return {
    raw: r,
    of: (n) => (row(n) === undefined ? null : [row(n).openingMinor, row(n).debitMinor, row(n).creditMinor, row(n).closingMinor].map(francs)),
    then: (n) => (row(n) === undefined ? null : francs(row(n).compareClosingMinor)),
  };
};
const konto = (b, n, period, more = {}) => {
  const r = b.must('general_ledger', { accountId: b.acc(n), ...period, ...more });
  assert.equal(r.reconciles, true);
  return r;
};
const closeYear = (b, year) => b.must('close_year', { year });

test('out-profit-after-seal: the Bilanz of the closing day shows the result of the year before the seal and after it, and in next year\'s comparison', () => {
  const b = twoYears();
  const before = bilanz(b, '2026-12-31');
  assert.deepEqual([before.of('jahresergebnis'), before.of('ergebnisvortrag'), before.of('2970')], [7000, 0, 0]);
  const signed = JSON.stringify(before.raw.sections);
  const sealed = closeYear(b, '2026');
  const after = bilanz(b, '2026-12-31');
  assert.equal(JSON.stringify(after.raw.sections), signed, 'the filed Bilanz is the one that was signed');
  assert.equal(after.raw.closingEntryLeftOut.date, '2026-12-31');
  assert.deepEqual(after.raw.closingEntryLeftOut.entryIds, [sealed.closingEntryId, sealed.carryEntryId]);
  assert.equal(before.raw.closingEntryLeftOut, undefined);

  // The first day of the new year has it carried, and the year after compares with the signed one.
  const opened = bilanz(b, '2027-01-01');
  assert.deepEqual([opened.of('jahresergebnis'), opened.of('ergebnisvortrag'), opened.of('2970')], [0, 0, 7000]);
  const next = bilanz(b, '2027-12-31', '2026-12-31');
  assert.deepEqual([next.of('jahresergebnis'), next.of('2970')], [4000, 7000]);
  assert.deepEqual([next.then('jahresergebnis'), next.then('2970')], [7000, 0]);
  assert.equal(next.raw.compareAktivenMinor, next.raw.comparePassivenMinor);
  assert.equal(b.must('income_statement', Y(2026)).reingewinnMinor, c(7000));
});

test('per-open-year: income and cost start the new year at zero, and the open year\'s result is one line, the Bilanz\'s own', () => {
  const b = twoYears();
  const r = saldo(b, Y(2027));
  assert.deepEqual(r.of('3200'), [0, 0, 4000, -4000]);
  assert.equal(r.of('6500'), null, 'nothing in 2027, so no row');
  assert.deepEqual([r.raw.priorYears.openingMinor, r.raw.priorYears.closingMinor], [-c(7000), -c(7000)]);
  assert.equal(r.raw.priorYears.labels.de, 'Gewinnvortrag oder Verlustvortrag');
  assert.equal(francs(r.raw.totals.closingMinor), 0);
  const capital = r.raw.groups.find((g) => g.key === '2');
  assert.equal(francs(capital.closingMinor), -57000, 'class 2 carries the line, though it is no account');
  assert.ok(!capital.accounts.includes('ergebnisvortrag'));
  assert.equal(bilanz(b, '2027-12-31').of('ergebnisvortrag'), 7000);
  assert.equal(-francs(r.of('3200')[3] * 100), francs(b.must('income_statement', Y(2027)).reingewinnMinor), 'as the Erfolgsrechnung has it');

  const sheet = konto(b, '3200', Y(2027));
  assert.deepEqual([sheet.openingMinor, sheet.closingMinor, sheet.priorYearsMinor], [0, -c(4000), -c(10000)]);
  assert.equal(konto(b, '1020', Y(2027)).priorYearsMinor, undefined, 'a balance account runs on, nothing is left out');

  // The seal of the old year takes the line away and moves nothing else.
  closeYear(b, '2026');
  const after = saldo(b, Y(2027));
  assert.equal(after.raw.priorYears, undefined);
  assert.deepEqual(after.of('3200'), [0, 0, 4000, -4000]);
  assert.deepEqual(after.of('2970'), [-7000, 0, 0, -7000]);
});

test('per-open-year: a window inside the year opens with the months before it, one over two years restarts nothing', () => {
  const b = twoYears();
  b.post('2027-06-01', '1020', '3200', 500);
  assert.deepEqual(saldo(b, { periodStart: '2027-04-01', periodEnd: '2027-12-31' }).of('3200'), [-4000, 0, 500, -4500]);
  const both = saldo(b, { periodStart: '2026-07-01', periodEnd: '2027-12-31' });
  assert.deepEqual(both.of('3200'), [-10000, 0, 4500, -14500]);
  assert.deepEqual(both.of('6500'), [0, 3000, 0, 3000]);
  assert.equal(both.raw.priorYears, undefined);
});

test('per-open-year: the fiscal year is the company\'s own, and two open years stand on the one line', () => {
  const b = book({ at: '2028-05-10', fiscalYearStart: '04-01' });
  b.post('2026-02-01', '1020', '3200', 100); // the year from April 2025
  b.post('2026-06-01', '1020', '3200', 200); // the year from April 2026
  b.post('2027-04-01', '1020', '3200', 400); // the first day of the next
  const r = saldo(b, { periodStart: '2027-04-01', periodEnd: '2028-03-31' });
  assert.deepEqual(r.of('3200'), [0, 0, 400, -400]);
  assert.equal(francs(r.raw.priorYears.closingMinor), -300);
  assert.deepEqual(saldo(b, { periodStart: '2027-03-31', periodEnd: '2027-03-31' }).of('3200'), [-200, 0, 0, -200]);
});

test('tri-before-close: the Saldenbilanz of a sealed year, and the comparison with it, read as before the closing entry', () => {
  const b = twoYears();
  const open = JSON.stringify(saldo(b, Y(2026)).raw.rows);
  closeYear(b, '2026');
  const sealed = saldo(b, Y(2026));
  assert.equal(JSON.stringify(sealed.raw.rows), open);
  assert.equal(sealed.raw.closingEntryLeftOut.date, '2026-12-31');
  const next = saldo(b, Y(2027), Y(2026));
  assert.deepEqual([next.then('3200'), next.then('6500'), next.then('2970')], [-10000, 3000, 0]);
  assert.equal(next.raw.totals.compareClosingMinor, 0);
  assert.equal(next.raw.closingEntryLeftOut, undefined, '2027 is open');

  // Its Kontoblatt says the same, and on request the entry is there.
  const sheet = konto(b, '3200', Y(2026));
  assert.deepEqual([sheet.closingMinor, sheet.lines.length, sheet.closingEntryLeftOut.date], [-c(10000), 1, '2026-12-31']);
  assert.deepEqual([konto(b, '3200', Y(2026), { withoutClose: false }).closingMinor, konto(b, '3200', Y(2026), { closingEntry: 'after' }).closingMinor], [0, 0]);
  assert.equal(b.call('general_ledger', { accountId: b.acc('3200'), ...Y(2026), closingEntry: 'x' }).error, 'invalid_input');
  assert.equal(b.call('general_ledger', { accountId: b.acc('3200'), ...Y(2026), closingEntry: 'before', withoutClose: false }).field, 'closingEntry');
});

test('cmp-all-accounts: an account that only the comparison carries has a row, and the comparison is checked', () => {
  const b = twoYears();
  const r = saldo(b, { periodStart: '2027-01-01', periodEnd: '2027-02-28' }, Y(2026));
  assert.deepEqual(r.of('3200'), [0, 0, 0, 0]);
  assert.deepEqual([r.then('3200'), r.then('6500'), r.then('2800'), r.then('1020')], [-10000, 3000, -50000, 57000]);
  assert.equal(r.raw.totals.compareClosingMinor, 0);
  assert.equal(r.raw.reconciliation.comparisonTiesToLedger, true);
  assert.deepEqual([r.raw.priorYears.closingMinor, r.raw.priorYears.compareClosingMinor, r.raw.priorYears.deltaMinor], [-c(7000), 0, -c(7000)]);
  for (const g of r.raw.groups) {
    const own = r.raw.rows.filter((x) => g.accounts.includes(x.account.number)).reduce((s, x) => s + x.compareClosingMinor, 0);
    assert.equal(g.compareClosingMinor, own + (g.key === '2' ? r.raw.priorYears.compareClosingMinor : 0), `class ${g.key}`);
  }
});

test('the settings: `run_on` and `after` give back the ledger as it stands, and the Bilanz has no such choice', () => {
  const b = twoYears();
  b.must('settings_set', { key: 'reports.open_prior_year', value: 'run_on' });
  const on = saldo(b, Y(2027));
  assert.deepEqual([on.of('3200'), on.raw.priorYears], [[-10000, 0, 4000, -14000], undefined]);
  assert.equal(konto(b, '3200', Y(2027)).priorYearsMinor, undefined);
  closeYear(b, '2026');
  b.must('settings_set', { key: 'reports.trial_closing_entry', value: 'after' });
  const after = saldo(b, Y(2026));
  assert.deepEqual([after.of('3200')[3], after.of('2970')[3], after.raw.closingEntryLeftOut], [0, -7000, undefined]);
  assert.equal(bilanz(b, '2026-12-31').of('jahresergebnis'), 7000);
  // The bookings behind a line of the Bilanz add up to that line all the same.
  assert.equal(konto(b, '2970', Y(2026), { closingEntry: 'before' }).closingMinor, 0);
  assert.equal(konto(b, '2970', Y(2026)).closingMinor, -c(7000));
});

test('a loss, a dividend on 2979 and two closes in a row: the four statements stay one book', () => {
  const b = twoYears('2029-02-10');
  closeYear(b, '2026');
  b.post('2027-05-01', '2970', '1020', 2000);
  b.post('2027-07-01', '6500', '1020', 9000); // 2027: 4'000 less 9'000
  closeYear(b, '2027');
  b.post('2028-02-01', '1020', '3200', 1);
  const day = bilanz(b, '2027-12-31', '2026-12-31');
  assert.deepEqual([day.of('jahresergebnis'), day.of('2970'), day.of('2979')], [-5000, 5000, 0]);
  assert.deepEqual([day.then('jahresergebnis'), day.then('2970')], [7000, 0]);
  const now = bilanz(b, '2028-02-28');
  assert.deepEqual([now.of('jahresergebnis'), now.of('2970')], [1, 0]);
  const tb = saldo(b, Y(2027), Y(2026));
  assert.deepEqual([tb.of('6500'), tb.of('2970')], [[0, 9000, 0, 9000], [-7000, 2000, 0, -5000]]);
  assert.equal(tb.raw.totals.closingMinor, 0);
  assert.equal(francs(b.must('income_statement', Y(2027)).reingewinnMinor), -5000);
});

test('the file has the line of the open years, and its totals hold', () => {
  const b = twoYears();
  const file = b.must('export_statement', { kind: 'trial', format: 'csv', ...Y(2027) });
  const text = Buffer.from(file.artifact.base64, 'base64').toString('utf8');
  const line = text.split(/\r?\n/).find((l) => l.startsWith('prior_years'));
  assert.ok(line !== undefined && line.includes(String(-c(7000))), text.slice(0, 600));
});

test('a mirror of a closing entry counts in the year it stands in, as that year\'s close would, until it is reversed itself', () => {
  const b = twoYears();
  const { closingEntryId, carryEntryId } = closeYear(b, '2026');
  // What a version before D328 left in a book, through the engine's own posting door (no verb may write it any more).
  const mirrors = [carryEntryId, closingEntryId].map((id) => {
    const lines = b.db.prepare('SELECT account_id AS account, base_debit_minor AS credit, base_credit_minor AS debit FROM journal_line WHERE entry_id = ?').all(id)
      .map((l) => (l.debit > 0 ? { account: l.account, debit: l.debit } : { account: l.account, credit: l.credit }));
    const old = postEntry(b.context(), { date: '2027-02-01', source: 'reversal', reversesEntryId: id, idempotencyKey: `old-${id}`, lines });
    assert.equal(old.ok, true, JSON.stringify(old));
    return old;
  });
  assert.equal(bilanz(b, '2026-12-31').of('jahresergebnis'), 7000);
  assert.equal(b.must('income_statement', Y(2027)).reingewinnMinor, c(11000));
  assert.deepEqual([bilanz(b, '2027-12-31').of('jahresergebnis'), bilanz(b, '2027-12-31').of('2970')], [11000, 0]);
  for (const r of mirrors.reverse()) b.must('reverse_entry', { entryId: r.entryId, date: '2027-02-02' });
  assert.deepEqual([bilanz(b, '2027-12-31').of('jahresergebnis'), bilanz(b, '2027-12-31').of('2970')], [4000, 7000]);
});

test('readers that need what an account holds read the ledger as it stands, whatever the statements leave out', () => {
  const b = twoYears();
  const raw = computeTrialBalance(b.context(), Y(2027), { ledger: true });
  const row = (n) => raw.rows.find((r) => r.account.number === n);
  assert.deepEqual([row('3200').openingMinor, row('3200').closingMinor, row('6500').closingMinor, raw.priorYears], [-c(10000), -c(14000), c(3000), undefined]);
  closeYear(b, '2026');
  const sealed = computeTrialBalance(b.context(), Y(2026), { ledger: true });
  assert.equal(sealed.rows.find((r) => r.account.number === '3200').closingMinor, 0);
  assert.equal(sealed.rows.find((r) => r.account.number === '2970').closingMinor, -c(7000));
  assert.equal(sealed.closingEntryLeftOut, undefined);
});

test('the Kontoblatt\'s file says what it reads without, and Insights shows the result where the Bilanz does', () => {
  const b = twoYears();
  const csv = (period) => Buffer.from(b.must('export_statement', { kind: 'ledger', format: 'csv', accountId: b.acc('6500'), ...period }).artifact.base64, 'base64').toString('utf8');
  assert.match(csv(Y(2027)), new RegExp(`^prior_years_left_out,.*,${c(3000)}$`, 'm'));
  const { closingEntryId } = closeYear(b, '2026');
  assert.match(csv(Y(2026)), new RegExp(`^closing_entry_left_out,2026-12-31,${closingEntryId},`, 'm'));
  const pdf = Buffer.from(b.must('export_statement', { kind: 'trial', format: 'pdf', ...Y(2026) }).artifact.base64, 'base64').toString('latin1');
  assert.ok(pdf.includes('Ohne die Abschlussbuchung vom 2026-12-31'));
  assert.ok(!Buffer.from(b.must('export_statement', { kind: 'balance', format: 'pdf', asOf: '2026-12-31' }).artifact.base64, 'base64').toString('latin1').includes('Ohne die Abschlussbuchung'), 'the signed Bilanz stays the same page');

  const chart = { measure: 'balance_sheet', groupBy: 'side', period: 'custom', from: '2026-01-01', to: '2026-12-31' };
  const data = b.must('insights_chart_data', { chart });
  const equity = b.must('insights_drill', { chart, series: 'eigenkapital', key: data.categories.at(-1).key }).parts.flatMap((p) => p.rows);
  assert.deepEqual(equity.map((r) => [r.kind, r.accountNumber ?? null, r.amountMinor]), [['account', '2800', c(50000)], ['result', null, c(7000)]]);
  // A year later the closed result stands on 2970 there too: only the closing entry of the reported year stays out.
  const next = { ...chart, from: '2027-01-01', to: '2027-12-31' };
  const later = b.must('insights_drill', { chart: next, series: 'eigenkapital', key: b.must('insights_chart_data', { chart: next }).categories.at(-1).key }).parts.flatMap((p) => p.rows);
  assert.deepEqual(later.map((r) => [r.kind, r.accountNumber ?? null, r.amountMinor]), [['account', '2800', c(50000)], ['account', '2970', c(7000)], ['result', null, c(4000)]]);
});

test('§H-TENANT: another book\'s close and another book\'s open year are not in these figures, and reading writes nothing', () => {
  const a = twoYears();
  const z = book({ at: '2028-02-10', beside: a });
  z.post('2026-05-10', '1020', '3200', 777);
  z.must('close_year', { year: '2026' });
  const journal = a.journal();
  assert.equal(bilanz(a, '2026-12-31').raw.closingEntryLeftOut, undefined);
  assert.equal(saldo(a, Y(2027)).raw.priorYears.closingMinor, -c(7000));
  assert.equal(saldo(z, Y(2027)).raw.priorYears, undefined);
  assert.equal(bilanz(z, '2026-12-31').of('jahresergebnis'), 777);
  assert.equal(a.journal(), journal);
});
