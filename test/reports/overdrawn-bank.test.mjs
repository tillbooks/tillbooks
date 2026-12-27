/**
 * A bank account below zero is a debt to that bank, not a smaller asset (benchmark row bal-overdrawn, D333, 23.12.2026).
 * Every figure is invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { book, c } from '../support/year-end-book.mjs';

const IBAN = ['CH9300762011623852957', 'CH5604835012345678009'];
const sectionOf = (sheet, key) => sheet.sections.find((s) => s.key === key);
const lineOf = (sheet, key, number) => sectionOf(sheet, key).lines.find((l) => l.key === number);
const set = (b, value) => b.must('settings_set', { key: 'reports.overdrawn_bank', value });

/** Two banks: 1020 at 20'000 and, from May 2026 on, 1021 at minus 5'158. */
function twoBanks(options = {}) {
  const b = book({ at: '2027-02-15', ...options });
  b.must('create_account', { number: '1021', name: 'Bank Kontokorrent', type: 'asset' });
  b.must('create_bank_account', { name: 'Hauptkonto', iban: IBAN[0], currency: 'CHF', ledgerAccountId: b.acc('1020') });
  b.bank = b.must('create_bank_account', { name: 'Kontokorrent', iban: IBAN[1], currency: 'CHF', ledgerAccountId: b.acc('1021') }).bankAccountId;
  b.post('2026-01-10', '1020', '2800', 20000);
  b.post('2026-05-10', '1500', '1021', 5158);
  return b;
}

test('the overdrawn account stands under short-term debts, the other one whole among the assets', () => {
  const b = twoBanks();
  const sheet = b.must('balance_sheet', { asOf: '2026-12-31' });
  assert.equal(sectionOf(sheet, 'umlaufvermoegen').subtotalMinor, c(20000));
  assert.deepEqual(lineOf(sheet, 'kurzfristiges_fremdkapital', '1021'), { key: '1021', account: lineOf(sheet, 'kurzfristiges_fremdkapital', '1021').account, balanceMinor: c(5158), overdrawn: true });
  assert.equal(lineOf(sheet, 'umlaufvermoegen', '1021'), undefined);
  assert.deepEqual([sheet.aktivenMinor, sheet.passivenMinor, sheet.fremdkapitalMinor, sheet.reconciles], [c(25158), c(25158), c(5158), true]);
  // The trial balance is a working paper and keeps the ledger's sign.
  const row = b.must('trial_balance', { periodStart: '2026-01-01', periodEnd: '2026-12-31' }).rows.find((r) => r.account.number === '1021');
  assert.equal(row.closingMinor, -c(5158));

  set(b, 'assets');
  const before = b.must('balance_sheet', { asOf: '2026-12-31' });
  assert.deepEqual([before.aktivenMinor, before.fremdkapitalMinor, lineOf(before, 'umlaufvermoegen', '1021').balanceMinor, before.reconciles], [c(20000), 0, -c(5158), true]);
});

test('each date has its own side: a debt now and money then are two lines, and the totals of both dates foot', () => {
  const b = twoBanks();
  b.post('2027-01-20', '1021', '2800', 8000);
  const now = b.must('balance_sheet', { asOf: '2027-01-31', compareTo: { asOf: '2026-12-31' } });
  const figures = (l) => l && [l.balanceMinor, l.compareBalanceMinor, l.deltaMinor, l.overdrawn];
  assert.deepEqual(figures(lineOf(now, 'umlaufvermoegen', '1021')), [c(2842), 0, c(2842), undefined]);
  assert.deepEqual(figures(lineOf(now, 'kurzfristiges_fremdkapital', '1021')), [0, c(5158), -c(5158), true]);
  assert.deepEqual([now.fremdkapitalMinor, now.compareFremdkapitalMinor, now.fremdkapitalDeltaMinor], [0, c(5158), -c(5158)]);
  assert.equal(now.compareAktivenMinor, now.comparePassivenMinor);
  assert.equal(now.aktivenMinor, now.passivenMinor);
  assert.equal(now.reconciles, true);
  // The comparison of one day is that day's own Bilanz.
  assert.equal(now.compareAktivenMinor, b.must('balance_sheet', { asOf: '2026-12-31' }).aktivenMinor);
});

test('only what the book names as a bank account moves: no till, no account below zero by nature, no other company\'s', () => {
  const b = twoBanks();
  b.post('2026-06-10', '1500', '1000', 300);
  b.post('2026-06-10', '2800', '1109', 200);
  // Even where somebody registered a bank account on the account of the till.
  b.db.prepare('UPDATE bank_account SET ledger_account_id = ? WHERE id = ?').run(b.acc('1000'), b.must('create_bank_account', { name: 'Kasse', iban: 'CH8100700110000999999', currency: 'CHF', ledgerAccountId: b.acc('1020') }).bankAccountId);
  const sheet = b.must('balance_sheet', { asOf: '2026-12-31' });
  assert.deepEqual([lineOf(sheet, 'umlaufvermoegen', '1000').balanceMinor, lineOf(sheet, 'umlaufvermoegen', '1109').balanceMinor], [-c(300), -c(200)]);

  // An archived bank account still owes; a workspace beside this one with its own accounts changes nothing.
  b.must('archive_bank_account', { bankAccountId: b.bank });
  assert.equal(lineOf(b.must('balance_sheet', { asOf: '2026-12-31' }), 'kurzfristiges_fremdkapital', '1021').balanceMinor, c(5158));
  const other = twoBanks({ beside: b });
  other.post('2026-07-10', '1021', '2800', 9000);
  assert.equal(b.must('balance_sheet', { asOf: '2026-12-31' }).fremdkapitalMinor, c(5158));
  assert.equal(other.must('balance_sheet', { asOf: '2026-12-31' }).fremdkapitalMinor, 0);
});

test('without a registered bank account 1020 is the bank', () => {
  const b = book({ at: '2027-02-15' });
  b.post('2026-05-10', '1500', '1020', 700);
  const sheet = b.must('balance_sheet', { asOf: '2026-12-31' });
  assert.deepEqual([lineOf(sheet, 'kurzfristiges_fremdkapital', '1020')?.balanceMinor, sheet.aktivenMinor, sheet.reconciles], [c(700), c(700), true]);
  // The registered banks of a company beside this one do not make 1020 less of a bank here.
  twoBanks({ beside: b });
  assert.equal(b.must('balance_sheet', { asOf: '2026-12-31' }).fremdkapitalMinor, c(700));
});

test('the file and the charts say what the page says', () => {
  const b = twoBanks();
  const csv = b.must('export_statement', { kind: 'balance', format: 'csv', asOf: '2026-12-31' });
  const text = Buffer.from(csv.artifact.base64 ?? csv.artifact.contentBase64, 'base64').toString('utf8');
  const line = text.split('\n').find((l) => l.includes('1021'));
  assert.match(line, /kurzfristiges_fremdkapital.*515800/);
  const chart = b.must('insights_chart_data', { chart: { measure: 'equity_ratio', groupBy: 'none', period: 'custom', from: '2026-01-01', to: '2026-12-31' } });
  // Equity 20'000.00 of 25'158.00, not of 20'000.00.
  assert.equal(chart.series[0].values[0], 7950);
});
