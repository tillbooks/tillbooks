/** A49 slice 1: the refusals of a credit note say what holds it and what helps, in both languages. */
import { describe, it, expect } from 'vitest';

import { CATALOG, type Locale } from '../../i18n';
import type { Err } from '../../lib/client';
import { kreditorenErrorMessage } from './kreditorenErrors';

function tFor(locale: Locale) {
  return (key: string, params?: Record<string, string | number>): string => {
    const value = key.split('.').reduce<unknown>((node, part) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[part] : undefined), CATALOG[locale]);
    if (typeof value !== 'string') return key;
    return value.replace(/\{(\w+)\}/g, (whole, name: string) => (params !== undefined && name in params ? String(params[name]) : whole));
  };
}
const err = (error: string, extra: Record<string, unknown> = {}): Err => ({ ok: false, error, ...extra }) as Err;
const de = (e: Err) => kreditorenErrorMessage(tFor('de-CH'), e);
const en = (e: Err) => kreditorenErrorMessage(tFor('en'), e);

describe('the refusals around a credit note', () => {
  it('a credit whose set-off is in a live run names the set-off bill; a bill itself in a run keeps its own words', () => {
    const credit = err('in_payment_run', { vendorCreditId: 'vcred_1', vendorBillId: 'vb_1', batchId: 'pb_1' });
    expect(de(credit)).toBe('Eine verrechnete Rechnung liegt in einem Zahlungslauf: Nimm sie zuerst heraus oder verwirf den Lauf.');
    expect(en(credit)).toContain('discard the run first');
    expect(de(err('in_payment_run', { vendorBillId: 'vb_1', batchId: 'pb_1' }))).toBe('Diese Rechnung liegt in einem Zahlungslauf: Nimm sie zuerst aus dem Lauf.');
  });

  it('a code before its start day says so', () => {
    expect(de(err('tax_code_not_valid_yet', { taxCode: 'VST-M' }))).toBe('Dieser MWST-Code gilt am Tag der Leistung noch nicht. Wähl den Code, der damals galt.');
  });

  it('a date on which an earlier set-off still counted names the first day that works', () => {
    expect(de(err('invalid_input', { field: 'date', earliestDate: '2026-07-15' }))).toBe('Vorher galt noch eine frühere Verrechnung: Wähle den 15.07.2026 oder später.');
    expect(de(err('invalid_input', { field: 'date', reason: 'before the credit note' }))).toBe('Das Datum liegt vor der Gutschrift.');
    expect(de(err('period_locked', { period: '2026-07' }))).toContain('Die Periode ist abgeschlossen');
  });
});
