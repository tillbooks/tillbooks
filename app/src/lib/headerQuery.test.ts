import { describe, expect, it } from 'vitest';

import { compileHeaderQuery, cycleValue, parseAmount, parseDate, splitTerms, valueState, type HeaderKind, type HeaderValue } from './headerQuery';

// D262: every sign of the header query, per kind of column. Synthetic values only (Atelier Feldmann GmbH).
const TODAY = new Date(Date.UTC(2026, 11, 4));
const q = (kind: HeaderKind, src: string, v: HeaderValue, signed = false) => compileHeaderQuery(kind, src, { today: TODAY, signed }).test(v);
const chf = (minor: number, currency = 'CHF') => ({ minor, currency });
const acc = (number: string, name = '') => ({ number, name });

describe('splitTerms', () => {
  it('splits at a comma or a semicolon and keeps a quoted comma', () => {
    expect(splitTerms('6570, 6940; !Hausbank')).toEqual(['6570', '6940', '!Hausbank']);
    expect(splitTerms('"Kunz, Partner", x')).toEqual(['Kunz, Partner', 'x']);
    expect(splitTerms(' , ;')).toEqual([]);
  });
});

describe('Swiss formats', () => {
  it("reads 1'234.50 and a sign", () => {
    expect(parseAmount("1'234.50")).toEqual({ minor: 123450, signed: false });
    expect(parseAmount('-50')).toEqual({ minor: -5000, signed: true });
    expect(parseAmount('1234,50')).toBeNull();
  });
  it('reads a day, a day without its year, a month and a year', () => {
    expect(parseDate('31.12.2026', TODAY)).not.toBeNull();
    expect(parseDate('31.12.', TODAY)).toEqual(parseDate('31.12.2026', TODAY));
    expect(parseDate('31.12.26', TODAY)).toEqual(parseDate('31.12.2026', TODAY));
    const month = parseDate('12.2026', TODAY);
    expect(month !== null && month.hi - month.lo).toBe(30);
    const year = parseDate('2026', TODAY);
    expect(year !== null && year.hi - year.lo).toBe(364);
    expect(parseDate('31.13.2026', TODAY)).toBeNull();
    expect(parseDate('30.02.2026', TODAY)).toBeNull();
  });
});

describe('text columns', () => {
  it('x: contains, case-insensitive, any of several values', () => {
    expect(q('text', 'holz', ['Holzhandel Emme AG', 'QR-Rechnung'])).toBe(true);
    expect(q('text', 'holz', 'Garage Moser AG')).toBe(false);
  });
  it('!x: without', () => {
    expect(q('text', '!Hausbank', ['Hausbank', 'Kontoführung'])).toBe(false);
    expect(q('text', '!Hausbank', 'Zahlfix')).toBe(true);
    expect(q('text', '!Hausbank, !Zahlfix', 'Zahlfix')).toBe(false);
  });
  it('a, b: any of them; a quoted comma is one value', () => {
    expect(q('text', 'Holz*, *AG', 'Garage Moser AG')).toBe(true);
    expect(q('text', 'Holz*, *AG', 'Zahlfix')).toBe(false);
    expect(q('text', '"Kunz, Partner"', 'Werkzeug Kunz, Partner AG')).toBe(true);
  });
  it('* and ?: anchored wildcards', () => {
    expect(q('text', 'Holz*', 'Holzhandel Emme AG')).toBe(true);
    expect(q('text', 'Holz*', 'Der Holzhandel')).toBe(false);
    expect(q('text', 'Caf? Rosengarten', 'Café Rosengarten')).toBe(true);
  });
  it('=x exact, = blank, != not blank', () => {
    expect(q('text', '=hausbank', 'Hausbank')).toBe(true);
    expect(q('text', '=hausbank', 'Hausbank AG')).toBe(false);
    expect(q('category', '=', null)).toBe(true);
    expect(q('category', '=', 'mit Beleg')).toBe(false);
    expect(q('category', '!=', null)).toBe(false);
  });
  it('a compare sign on text is not understood', () => {
    const c = compileHeaderQuery('text', '>abc, Holz', { today: TODAY });
    expect(c.bad).toEqual(['>abc']);
    expect(c.test('Holzhandel')).toBe(true);
  });
});

describe('account columns', () => {
  it('a number is that account; a name finds it too', () => {
    expect(q('account', '6570', acc('6570', 'Informatik'))).toBe(true);
    expect(q('account', '6570', acc('6510', 'Telefon'))).toBe(false);
    expect(q('account', 'spesen', acc('6640', 'Reisespesen'))).toBe(true);
  });
  it('!a, !b drops both and keeps the rest', () => {
    expect(q('account', '!6570, !6940', acc('6940', 'Bank'))).toBe(false);
    expect(q('account', '!6570, !6940', acc('4000', 'Material'))).toBe(true);
  });
  it('ranges, compares and wildcards on the number', () => {
    expect(q('account', '6500..6599', acc('6570'))).toBe(true);
    expect(q('account', '6500-6599', acc('6600'))).toBe(false);
    expect(q('account', '>6000', acc('4000'))).toBe(false);
    expect(q('account', '>=6000', acc('6000'))).toBe(true);
    expect(q('account', '65*', acc('6510', 'Telefon'))).toBe(true);
  });
  it('= is a row without an account', () => {
    expect(q('account', '=', null)).toBe(true);
    expect(q('account', '=', acc('', ''))).toBe(true);
    expect(q('account', '!=', acc('1100'))).toBe(true);
  });
});

describe('amount columns', () => {
  it('> < >= <= compare the size without a sign', () => {
    expect(q('amount', '>100', chf(-479220))).toBe(true);
    expect(q('amount', '>100', chf(5000))).toBe(false);
    expect(q('amount', ">=1'000", chf(100000))).toBe(true);
    expect(q('amount', '<50', chf(-4999))).toBe(true);
    expect(q('amount', '<=12', chf(-1200))).toBe(true);
  });
  it('a typed sign, or the signed setting, compares with the sign', () => {
    expect(q('amount', '-50', chf(-5000))).toBe(true);
    expect(q('amount', '-50', chf(5000))).toBe(false);
    expect(q('amount', '>100', chf(-479220), true)).toBe(false);
  });
  it('a..b and a-b ranges, reversed read low to high', () => {
    expect(q('amount', '100..500', chf(30000))).toBe(true);
    expect(q('amount', '500..100', chf(-30000))).toBe(true);
    expect(q('amount', '100-500', chf(-60000))).toBe(false);
  });
  it('+ in, - out', () => {
    expect(q('amount', '+', chf(100))).toBe(true);
    expect(q('amount', '-', chf(100))).toBe(false);
    expect(q('amount', '-', chf(-100))).toBe(true);
  });
  it("the exact amount in Swiss format, and * on the shown figure", () => {
    expect(q('amount', "1'234.50", chf(-123450))).toBe(true);
    expect(q('amount', '30.*', chf(-3018))).toBe(true);
  });
  it('a currency code, and without it', () => {
    expect(q('amount', 'USD', chf(-2000, 'USD'))).toBe(true);
    expect(q('amount', '!CHF', chf(-2000, 'CHF'))).toBe(false);
    expect(q('amount', '!CHF', chf(-2000, 'EUR'))).toBe(true);
  });
  it('= blank, and a term it cannot read', () => {
    expect(q('amount', '=', null)).toBe(true);
    expect(q('amount', '!=', null)).toBe(false);
    const c = compileHeaderQuery('amount', ">abc, <1'000", { today: TODAY });
    expect(c.bad).toEqual(['>abc']);
    expect(c.test(chf(50000))).toBe(true);
  });
});

describe('date columns', () => {
  const d = (iso: string) => iso;
  it('a day, a day without its year, a month, a year', () => {
    expect(q('date', '31.12.2026', d('2026-12-31'))).toBe(true);
    expect(q('date', '4.12.', d('2026-12-04'))).toBe(true);
    expect(q('date', '11.2026', d('2026-11-03'))).toBe(true);
    expect(q('date', '11.2026', d('2026-12-01'))).toBe(false);
    expect(q('date', '2026', d('2026-01-01'))).toBe(true);
  });
  it('compares: a month compares as a whole', () => {
    expect(q('date', '>=15.11.', d('2026-11-14'))).toBe(false);
    expect(q('date', '<=31.12.26', d('2026-12-31'))).toBe(true);
    expect(q('date', '>11.2026', d('2026-11-30'))).toBe(false);
    expect(q('date', '>11.2026', d('2026-12-01'))).toBe(true);
  });
  it('ranges with .. and with a dash', () => {
    expect(q('date', '1.12.-15.12.', d('2026-12-10'))).toBe(true);
    expect(q('date', '1.12.-15.12.', d('2026-12-20'))).toBe(false);
    expect(q('date', '1.12.2026..15.12.2026', d('2026-12-15'))).toBe(true);
  });
  it('a timestamp reads by its date; an impossible date is not understood', () => {
    expect(q('date', '4.12.2026', d('2026-12-04T10:15:00Z'))).toBe(true);
    expect(compileHeaderQuery('date', '31.13.2026', { today: TODAY }).bad).toEqual(['31.13.2026']);
  });
});

describe('the value list', () => {
  it('cycles a value: only this, without this, neither; other terms stay', () => {
    let src = '>100';
    src = cycleValue(src, '6570');
    expect(src).toBe('>100, 6570');
    expect(valueState(src, '6570')).toBe('in');
    src = cycleValue(src, '6570');
    expect(src).toBe('>100, !6570');
    expect(valueState(src, '6570')).toBe('out');
    src = cycleValue(src, '6570');
    expect(src).toBe('>100');
  });
  it('a blank value is =, a value with a comma is quoted', () => {
    expect(cycleValue('', '')).toBe('=');
    expect(cycleValue('', 'Kunz, Partner')).toBe('"Kunz, Partner"');
    expect(valueState('"Kunz, Partner"', 'Kunz, Partner')).toBe('in');
  });
  it('an empty text is inactive and passes everything', () => {
    const c = compileHeaderQuery('amount', '  ');
    expect(c.active).toBe(false);
    expect(c.test(null)).toBe(true);
  });
});

describe('number columns (quantities, days, hours)', () => {
  it('compares, ranges, the exact figure, blank and a term it cannot read', () => {
    expect(q('number', '>10', 12)).toBe(true);
    expect(q('number', '>10', -12)).toBe(false);
    expect(q('number', ">=1'000", 1000)).toBe(true);
    expect(q('number', '2..5', 3.5)).toBe(true);
    expect(q('number', '5-2', 6)).toBe(false);
    expect(q('number', '7.5', 7.5)).toBe(true);
    expect(q('number', '1*', 15)).toBe(true);
    expect(q('number', '=', null)).toBe(true);
    expect(q('number', '!=', 0)).toBe(true);
    expect(compileHeaderQuery('number', '>abc').bad).toEqual(['>abc']);
  });
});
