import { describe, expect, it } from 'vitest';

import { parseAmountMinor, parseQtyMilli, parseUnitPriceMicro, parseScaledDecimal, formatUnitPriceMicro, formatQtyMilli } from './decimalInput';

describe('decimalInput (D236 ek-line-comma)', () => {
  it('reads a comma as the decimal mark, never cutting 12,50 to 12', () => {
    expect(parseAmountMinor('12,50')).toBe(1250);
    expect(parseAmountMinor('12.50')).toBe(1250);
    expect(parseAmountMinor("1'234.50")).toBe(123450);
    expect(parseAmountMinor('1 234,5')).toBe(123450);
    expect(parseAmountMinor('7')).toBe(700);
  });
  it('refuses what is not a non-negative number in the grain', () => {
    expect(parseAmountMinor('')).toBeNull();
    expect(parseAmountMinor('12,505')).toBeNull();
    expect(parseAmountMinor('-1')).toBeNull();
    expect(parseAmountMinor('12,50,1')).toBeNull();
    expect(parseScaledDecimal('abc', 2)).toBeNull();
  });
  it('reads sub-Rappen unit prices and decimal quantities', () => {
    expect(parseUnitPriceMicro('0,0465')).toBe(46_500);
    expect(parseQtyMilli('2,5')).toBe(2500);
    expect(parseQtyMilli('0')).toBeNull();
    expect(formatUnitPriceMicro(46_500)).toBe('0.0465');
    expect(formatUnitPriceMicro(12_500_000)).toBe('12.50');
    expect(formatQtyMilli(2500)).toBe('2.5');
    expect(formatQtyMilli(3000)).toBe('3');
  });
});
