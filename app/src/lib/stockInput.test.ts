/**
 * Lager Fix row lg-mv-input (24.11.2026): stock quantities and costs read Swiss input. Before, every
 * stock screen read the quantity through `parseInt` ("1,5" became 1) and "Lagerbestand" read the cost
 * through `parseFloat` ("12,50" became CHF 12.00).
 */
import { describe, it, expect } from 'vitest';

import { parseStockQty, parseFrancsToMinor } from './stockInput';

describe('parseStockQty: whole units, the stock ledger unit', () => {
  it('reads whole units with thousands apostrophes and an optional sign', () => {
    expect(parseStockQty('12')).toBe(12);
    expect(parseStockQty(" 1'234 ")).toBe(1234);
    expect(parseStockQty('-3', { signed: true })).toBe(-3);
  });
  it('refuses a fraction instead of truncating it, and a sign where none is allowed', () => {
    expect(parseStockQty('1,5')).toBeNull();
    expect(parseStockQty('1.5')).toBeNull();
    expect(parseStockQty('-3')).toBeNull();
    expect(parseStockQty('')).toBeNull();
    expect(parseStockQty('12abc')).toBeNull();
  });
});

describe('parseFrancsToMinor: a CHF amount into Rappen, exactly', () => {
  it('reads comma and period decimals and apostrophes', () => {
    expect(parseFrancsToMinor('12,50')).toBe(1250);
    expect(parseFrancsToMinor("1'234.50")).toBe(123450);
    expect(parseFrancsToMinor('7')).toBe(700);
  });
  it('refuses three decimals and text', () => {
    expect(parseFrancsToMinor('1.234')).toBeNull();
    expect(parseFrancsToMinor('abc')).toBeNull();
    expect(parseFrancsToMinor('')).toBeNull();
  });
});
