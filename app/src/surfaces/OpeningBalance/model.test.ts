/**
 * A04 opening-balance step: the pure half. The running difference is integer Rappen from the keystroke,
 * a field that is not an amount (or a row with both sides) is named and kept out of the lines, and the
 * engine's payloads narrow to what the page reads. All figures are invented.
 */
import { describe, it, expect } from 'vitest';

import {
  balanceAccountsOf,
  cleanMapping,
  draftTotals,
  parseImportFile,
  parseImportPreview,
  parseOpeningPreview,
  parseOpeningState,
  refusalViewOf,
  settingValueOf,
} from './model';

const CHART = {
  ok: true,
  accounts: [
    { id: 'a_2800', number: '2800', name: 'Aktienkapital', type: 'equity' },
    { id: 'a_1020', number: '1020', name: 'Bank', type: 'asset' },
    { id: 'a_3200', number: '3200', name: 'Warenertrag', type: 'income' },
    { id: 'a_2000', number: '2000', name: 'Kreditoren', type: 'liability' },
    { id: 'a_1000', number: '1000', name: 'Kasse', type: 'asset', archived: true },
  ],
};

describe('balanceAccountsOf', () => {
  it('keeps the balance-sheet accounts only, in chart order, without archived ones', () => {
    expect(balanceAccountsOf(CHART).map((a) => a.number)).toEqual(['1020', '2000', '2800']);
  });
});

describe('draftTotals', () => {
  const accounts = balanceAccountsOf(CHART);

  it('sums Rappen exactly from de-CH typed amounts and lists only the non-zero rows', () => {
    const totals = draftTotals(accounts, {
      a_1020: { debit: "12'500,05", credit: '' },
      a_2000: { debit: '', credit: '2500.05' },
      a_2800: { debit: '', credit: '10000' },
    });
    expect(totals).toMatchObject({ debitMinor: 1250005, creditMinor: 1250005, differenceMinor: 0, invalid: [] });
    expect(totals.lines).toEqual([
      { account: 'a_1020', debitMinor: 1250005, creditMinor: 0 },
      { account: 'a_2000', debitMinor: 0, creditMinor: 250005 },
      { account: 'a_2800', debitMinor: 0, creditMinor: 1000000 },
    ]);
  });

  it('reports a signed running difference (positive when Soll is heavier)', () => {
    const totals = draftTotals(accounts, { a_1020: { debit: '100', credit: '' }, a_2800: { debit: '', credit: '99.50' } });
    expect(totals.differenceMinor).toBe(50);
  });

  it('names a field that is not an amount, and a row with both sides, and keeps both out of the lines', () => {
    const totals = draftTotals(accounts, {
      a_1020: { debit: '12.345', credit: '' },
      a_2000: { debit: '5', credit: '5' },
      a_2800: { debit: '', credit: '-3' },
    });
    expect(totals.invalid).toEqual(['a_1020', 'a_2000', 'a_2800']);
    expect(totals.lines).toEqual([]);
  });
});

describe('the payload readers', () => {
  it('reads the standing entry with its origin and the years that hold one', () => {
    const state = parseOpeningState({
      ok: true,
      year: '2026',
      asOf: '2026-01-01',
      source: 'entry',
      entryId: 'je_1',
      origin: 'migration',
      openingYears: ['2026'],
      reference: 'EB-1',
      carriedFromYear: null,
      lines: [{ accountId: 'a_1020', number: '1020', name: 'Bank', type: 'asset', debitMinor: 100, creditMinor: 0 }],
      totalDebitMinor: 100,
      totalCreditMinor: 0,
      baseCurrency: 'CHF',
    });
    expect(state).toMatchObject({ source: 'entry', origin: 'migration', entryId: 'je_1', openingYears: ['2026'] });
    // `reversible` is the engine's word, and an absent or non-true value never opens a storno.
    expect(state?.reversible).toBe(false);
    expect(parseOpeningState({ ok: false, error: 'x' })).toBeNull();
  });

  it('reads the preview with its difference line and digest', () => {
    const preview = parseOpeningPreview({
      ok: true,
      asOf: '2026-01-01',
      year: '2026',
      lines: [{ accountId: 'a_9100', number: '9100', name: 'Eröffnung', type: 'equity', debitMinor: 0, creditMinor: 50, role: 'difference' }],
      totalDebitMinor: 50,
      totalCreditMinor: 50,
      differenceMinor: 50,
      baseCurrency: 'CHF',
      previewSha256: 'abc',
    });
    expect(preview?.lines[0]?.role).toBe('difference');
    expect(preview?.previewSha256).toBe('abc');
  });

  it('reads the file, the import preview, the setting and the refusal figures', () => {
    expect(
      parseImportFile({ ok: true, headers: ['Konto', 'Saldo'], rows: [{ Konto: '1020', Saldo: '5' }], rowCount: 1, suggestedMapping: { account: 'Konto', balance: 'Saldo' }, sheets: [], sheet: null, container: 'csv' }),
    ).toMatchObject({ rowCount: 1, suggestedMapping: { account: 'Konto', balance: 'Saldo' } });
    expect(
      parseImportPreview({ ok: true, preview: { lines: [{ account: '1020', debitMinor: 5, creditMinor: 0 }], unmapped: [{ account: '1099', debitMinor: 0, creditMinor: 5 }], totalDebitMinor: 5, totalCreditMinor: 0, differenceMinor: 5, balanced: false }, previewSha256: 'd' }),
    ).toMatchObject({ balanced: false, unmapped: [{ account: '1099' }], previewSha256: 'd' });
    expect(settingValueOf({ ok: true, setting: { value: '9100' } })).toBe('9100');
    expect(refusalViewOf({ ok: false, error: 'unbalanced', differenceMinor: -50, differenceAccountHint: '9100' })).toMatchObject({ differenceMinor: -50, differenceAccountHint: '9100' });
    expect(refusalViewOf({ ok: false, error: 'account_already_has_balance', accounts: [{ number: '1020', balanceMinor: 5 }] })?.account).toBe('1020');
  });
});

describe('cleanMapping', () => {
  it('drops empty roles, and a debit/credit pair when a balance column is named', () => {
    expect(cleanMapping({ account: 'Konto', name: '', balance: 'Saldo', debit: 'Soll', credit: 'Haben' })).toEqual({ account: 'Konto', balance: 'Saldo' });
    expect(cleanMapping({ account: 'Konto', debit: 'Soll', credit: 'Haben' })).toEqual({ account: 'Konto', debit: 'Soll', credit: 'Haben' });
  });
});
