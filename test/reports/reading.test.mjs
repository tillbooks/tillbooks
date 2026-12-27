// A08 §11: what the engine adds for READING a statement. Differences on groups and totals, the newest bookings of a
// line with the rest as one figure, and the account a failed check is about. Every figure is a literal worked out by
// hand from `seedBooks`, and every added figure is also held against the ones the statement carried before.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeBalanceSheet,
  computeGeneralLedger,
  computeIncomeStatement,
  computeTrialBalance,
} from '../../dist/core/reports/index.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { PERIOD, importRawEntry, importUnbalancedEntry, post, seedBooks, secondWorkspace, setup } from './support.mjs';

const YEAR_END = '2025-12-31';

function booked() {
  const t = setup();
  seedBooks(t);
  return t;
}

test('Bilanz: every group and both sides carry their difference, and it is this year minus the comparison', () => {
  const t = booked();
  const res = computeBalanceSheet(t.ctx, { asOf: '2026-03-31', compareTo: { asOf: YEAR_END } });
  assert.equal(res.ok, true);
  const by = Object.fromEntries(res.sections.map((s) => [s.key, s]));
  assert.equal(by.umlaufvermoegen.subtotalDeltaMinor, 846500, '3346500 - (500000 + 2000000)');
  assert.equal(by.anlagevermoegen.subtotalDeltaMinor, -200000, '1000000 - 1200000');
  assert.equal(by.kurzfristiges_fremdkapital.subtotalDeltaMinor, 106500, '806500 - 700000');
  assert.equal(by.eigenkapital.subtotalDeltaMinor, 540000, 'the profit of the quarter');
  assert.equal(res.aktivenDeltaMinor, 646500, '4346500 - 3700000');
  assert.equal(res.passivenDeltaMinor, 646500);
  for (const s of res.sections) assert.equal(s.subtotalDeltaMinor, s.subtotalMinor - s.compareSubtotalMinor, s.key);
});

test('Bilanz: the Fremdkapital is every liability, and with the Eigenkapital it is the Passiven', () => {
  const t = booked();
  // A liability numbered outside the two maturity ranges stands under «Übrige Passiven». It is owed all the same.
  assert.equal(createAccount(t.ctx, { number: '2990', name: 'Darlehen ohne Klasse', type: 'liability' }).ok, true);
  post(t, { date: '2026-03-02', key: 'odd-loan', ref: 'D-1', description: 'Darlehen', lines: [{ n: '1020', debit: 12345 }, { n: '2990', credit: 12345 }] });
  const res = computeBalanceSheet(t.ctx, { asOf: '2026-03-31', compareTo: { asOf: YEAR_END } });
  const by = Object.fromEntries(res.sections.map((s) => [s.key, s]));
  assert.equal(by.uebrige_passiven.subtotalMinor, 12345);
  assert.equal(res.fremdkapitalMinor, 806500 + 1000000 + 12345, 'suppliers and VAT, the loan of 2400, the one without a class');
  assert.equal(res.compareFremdkapitalMinor, 700000 + 1000000);
  assert.equal(res.fremdkapitalDeltaMinor, 118845);
  assert.equal(res.fremdkapitalMinor + by.eigenkapital.subtotalMinor, res.passivenMinor);
  assert.equal(res.compareFremdkapitalMinor + by.eigenkapital.compareSubtotalMinor, res.comparePassivenMinor);
  const alone = computeBalanceSheet(t.ctx, { asOf: '2026-03-31' });
  assert.equal(alone.fremdkapitalMinor, res.fremdkapitalMinor);
  assert.equal('compareFremdkapitalMinor' in alone || 'fremdkapitalDeltaMinor' in alone, false);
});

test('Bilanz: the Fremdkapital of one book never holds the debts of another', () => {
  const t = booked();
  const other = secondWorkspace(t);
  assert.equal(computeBalanceSheet(other.ctx, { asOf: '2026-03-31' }).fremdkapitalMinor, 0);
});

test('Erfolgsrechnung and Saldenbilanz: the same on every group, the result and the total', () => {
  const t = booked();
  const compareTo = { periodStart: '2026-01-01', periodEnd: '2026-01-31' };
  const income = computeIncomeStatement(t.ctx, { ...PERIOD, compareTo });
  assert.equal(income.reingewinnDeltaMinor, -460000, '540000 - 1000000');
  assert.equal(income.sections.find((s) => s.key === 'netto_erloese').subtotalDeltaMinor, 470000, '1470000 - 1000000');

  const trial = computeTrialBalance(t.ctx, { ...PERIOD, compareTo });
  const income3 = trial.groups.find((g) => g.key === '3');
  assert.equal(income3.compareClosingMinor, -1000000);
  assert.equal(income3.deltaMinor, -470000);
  assert.equal(trial.totals.compareClosingMinor, 0);
  assert.equal(trial.totals.deltaMinor, 0);
  for (const g of trial.groups) {
    const rows = trial.rows.filter((r) => g.accounts.includes(r.account.number));
    assert.equal(g.compareClosingMinor, rows.reduce((sum, r) => sum + r.compareClosingMinor, 0), g.key);
  }
});

test('without a comparison no statement carries a comparison or a difference', () => {
  const t = booked();
  const seen = JSON.stringify([
    computeBalanceSheet(t.ctx, { asOf: '2026-03-31' }),
    computeIncomeStatement(t.ctx, PERIOD),
    computeTrialBalance(t.ctx, PERIOD),
  ]);
  assert.ok(!/DeltaMinor|deltaMinor|compare/.test(seen));
});

test('Kontoblatt latest: the newest lines in date order, the rest as one figure, opening and closing untouched', () => {
  const t = booked();
  const input = { accountId: t.acc('1020'), ...PERIOD };
  const all = computeGeneralLedger(t.ctx, input);
  assert.equal(all.lines.length, 4);
  assert.equal('earlier' in all, false, 'a call without latest answers as it always did');

  const two = computeGeneralLedger(t.ctx, { ...input, latest: 2 });
  assert.deepEqual(two.lines, all.lines.slice(2), 'the same line objects, running balances included');
  assert.deepEqual(two.earlier, { count: 2, netMinor: -59500 }, '+540500 - 600000');
  assert.equal(two.openingMinor, 2000000);
  assert.equal(two.closingMinor, 1795500);
  assert.equal(two.reconciles, true);
  const shown = two.lines.reduce((sum, l) => sum + l.debitMinor - l.creditMinor, 0);
  assert.equal(two.openingMinor + two.earlier.netMinor + shown, two.closingMinor, 'the line adds up on screen');

  assert.deepEqual(computeGeneralLedger(t.ctx, { ...input, latest: 200 }).earlier, { count: 0, netMinor: 0 });
  for (const latest of [0, -1, 201, 1.5, '5', null]) {
    assert.equal(computeGeneralLedger(t.ctx, { ...input, latest }).field, 'latest', String(latest));
  }
  assert.equal(computeGeneralLedger(t.ctx, { ...input, withoutClose: 'yes' }).field, 'withoutClose');
});

test('Kontoblatt withoutClose: a closed year shows the bookings its Erfolgsrechnung line is made of', () => {
  const t = booked();
  post(t, {
    date: '2026-03-31',
    key: 'close',
    source: 'close',
    lines: [
      { n: '5000', credit: 600000 },
      { n: '2800', debit: 600000 },
    ],
  });
  const input = { accountId: t.acc('5000'), ...PERIOD };
  assert.equal(computeGeneralLedger(t.ctx, { ...input, withoutClose: false }).closingMinor, 0, 'the closing entry empties the account');
  const plain = computeGeneralLedger(t.ctx, input);
  assert.equal(plain.closingMinor, 600000, 'by default the account reads as before its closing entry (D331)');
  assert.equal(plain.closingEntryLeftOut.date, '2026-03-31', 'and the entry left out is named');
  const without = computeGeneralLedger(t.ctx, { ...input, withoutClose: true, latest: 5 });
  assert.equal(without.closingMinor, 600000);
  assert.equal(without.lines.length, 1);
  assert.equal(without.reconciles, true, 'both sides of the check leave the closing entry out');
  const line = computeIncomeStatement(t.ctx, PERIOD)
    .sections.flatMap((s) => s.lines)
    .find((l) => l.account.number === '5000');
  assert.equal(line.amountMinor, -without.closingMinor);
});

test('Kontoblatt withoutClose leaves the closing entry out of the opening too', () => {
  const t = booked();
  post(t, { date: '2026-03-31', key: 'close-q1', source: 'close', lines: [{ n: '5000', credit: 600000 }, { n: '2800', debit: 600000 }] });
  const next = { accountId: t.acc('5000'), periodStart: '2026-04-01', periodEnd: '2026-06-30' };
  assert.equal(computeGeneralLedger(t.ctx, { ...next, withoutClose: false }).openingMinor, 0);
  const without = computeGeneralLedger(t.ctx, { ...next, withoutClose: true });
  assert.equal(without.openingMinor, 600000);
  assert.equal(without.reconciles, true);
});

test('a sound book names no account', () => {
  const t = booked();
  for (const res of [
    computeBalanceSheet(t.ctx, { asOf: '2026-03-31' }),
    computeIncomeStatement(t.ctx, PERIOD),
    computeTrialBalance(t.ctx, PERIOD),
  ]) {
    assert.equal(res.reconciles, true);
    assert.equal('mismatchedAccounts' in res, false);
  }
});

test('an unbalanced import breaks a check but no single account, so none is named', () => {
  const t = booked();
  importUnbalancedEntry(t, { date: '2026-03-01', number: '1000', debit: 4200 });
  const res = computeTrialBalance(t.ctx, PERIOD);
  assert.equal(res.reconciles, false);
  assert.equal('mismatchedAccounts' in res, false, 'absent, never an empty claim');
});

test('an account whose own figure differs is named, with both figures and the difference', () => {
  const t = booked();
  // A damaged file: a posted entry dated with an instant instead of a day. It sorts after 31.12. and before 1.1., so it
  // is neither in the opening nor in the period, while the cumulative query still counts it.
  importRawEntry(t, {
    id: 'je_damaged',
    date: '2025-12-31T18:00:00.000Z',
    lines: [
      { n: '1000', debit: 7700 },
      { n: '1020', credit: 7700 },
    ],
  });
  const res = computeTrialBalance(t.ctx, PERIOD);
  assert.equal(res.reconciles, false);
  assert.equal(res.reconciliation.closingTiesToLedger, false);
  assert.deepEqual(
    res.mismatchedAccounts.map((m) => [m.account.number, m.reportMinor, m.journalMinor, m.differenceMinor]),
    [
      ['1000', 500000, 507700, -7700],
      ['1020', 1795500, 1787800, 7700],
    ],
  );
});

test('§H-TENANT: latest, withoutClose and the named accounts never see the neighbour', () => {
  const t = setup();
  const other = secondWorkspace(t);
  seedBooks(t);
  const input = { accountId: t.acc('1020'), ...PERIOD, latest: 5, withoutClose: true };
  assert.equal(computeGeneralLedger(other.ctx, input).error, 'not_found');
  const theirs = computeBalanceSheet(other.ctx, { asOf: '2026-03-31', compareTo: { asOf: YEAR_END } });
  assert.equal(theirs.aktivenMinor, 0);
  assert.equal(theirs.aktivenDeltaMinor, 0);
  assert.equal(theirs.reconciles, true);
});
