/** The sizes by day as the tab «Einheiten» counts with them. Invented units only. */
import { describe, expect, it } from 'vitest';

import { bySize, countIn, daysAhead, decimal, nextFreeDay, past, planned, readGtin, readName, readSize, sizeOn, sizeText, smaller, type Unit } from './model';

const TODAY = '2026-12-24';
const box: Unit = { unit: 'Karton', num: 12, den: 1, gtin: null, version: 'v1', first: { num: 16, den: 1 }, changes: [{ validFrom: '2026-03-01', num: 12, den: 1 }, { validFrom: '2027-02-01', num: 10, den: 1 }] };
const pallet: Unit = { unit: 'Palette', num: 480, den: 1, gtin: null, version: 'v1' };

describe('sizes by day', () => {
  it('answers the size of a day, what is planned and what held before', () => {
    expect(sizeOn(box, '2026-02-28')).toEqual({ num: 16, den: 1 });
    expect(sizeOn(box, '2026-03-01')).toEqual({ num: 12, den: 1 });
    expect(sizeOn(box, '2027-02-01')).toEqual({ num: 10, den: 1 });
    expect(planned(box, TODAY).map((c) => c.validFrom)).toEqual(['2027-02-01']);
    expect(past(box, TODAY)).toEqual([{ num: 16, den: 1, until: '2026-02-28' }]);
    expect(past(pallet, TODAY)).toEqual([]);
  });
  it('puts the smallest first and finds the next smaller one on a day', () => {
    expect(bySize([pallet, box], TODAY).map((u) => u.unit)).toEqual(['Karton', 'Palette']);
    expect(smaller([pallet, box], pallet, TODAY, 'Palette')?.unit).toBe('Karton');
    expect(smaller([pallet, box], sizeOn(box, TODAY), TODAY, 'Karton')).toBeNull();
  });
  it('offers the first of the month after the last planned day', () => {
    expect(daysAhead([pallet, box], TODAY)).toEqual(['2027-02-01']);
    expect(nextFreeDay([pallet, box], TODAY)).toBe('2027-03-01');
    expect(nextFreeDay([pallet], TODAY)).toBe('2027-01-01');
  });
  it('counts whole ones and what is left, also with fractions', () => {
    expect(countIn({ num: 1236, den: 1 }, { num: 10, den: 1 })).toEqual({ whole: 123, rest: { num: 6, den: 1 } });
    expect(countIn({ num: 480, den: 1 }, { num: 12, den: 1 })).toEqual({ whole: 40, rest: null });
    expect(countIn({ num: 1, den: 1 }, { num: 1, den: 3 })).toEqual({ whole: 3, rest: null });
  });
});

describe('what is typed', () => {
  it('reads a size exactly', () => {
    expect(readSize("1'200")).toEqual({ num: 1200, den: 1 });
    expect(readSize('2,5')).toEqual({ num: 5, den: 2 });
    expect(readSize('1/3')).toEqual({ num: 1, den: 3 });
    expect(readSize(' ')).toEqual({ slip: 'missing' });
    expect(readSize('0')).toEqual({ slip: 'above_zero' });
    expect(readSize('0.000')).toEqual({ slip: 'above_zero' });
    for (const no of ['zwölf', '-3', '1.2345', '99999999', '1e3']) expect(readSize(no), no).toEqual({ slip: 'no_number' });
  });
  it('writes a size back as it is typed', () => {
    for (const x of ['12', "1'200", '2.5', '1/3']) expect(sizeText(readSize(x) as { num: number; den: number })).toBe(x);
    expect(decimal(1 / 3)).toEqual({ text: '0.333', exact: false });
  });
  it('reads a name as the engine does', () => {
    const taken = ['Stück', 'Karton'];
    expect(readName(' Halbe  Palette ', taken)).toEqual({ name: 'Halbe Palette' });
    expect(readName('', taken)).toEqual({ slip: 'missing' });
    expect(readName('karton', taken)).toEqual({ slip: 'taken' });
    expect(readName('x'.repeat(21), taken)).toEqual({ slip: 'too_long' });
    expect(readName('<b>', taken)).toEqual({ slip: 'not_a_name' });
    expect(readName('Bun\u034fd', taken)).toEqual({ slip: 'not_a_name' });
  });
  it('reads a bar code; nothing clears it', () => {
    expect(readGtin('2000 0000 0001 5')).toEqual({ gtin: '2000000000015' });
    expect(readGtin('')).toEqual({ gtin: null });
    expect(readGtin('12')).toEqual({ slip: 'gtin' });
  });
});

describe('a size that can be read two ways', () => {
  it('is refused, and a blank parts thousands alone', () => {
    expect(readSize("1'200")).toEqual({ num: 1200, den: 1 });
    expect(readSize('1 200')).toEqual({ num: 1200, den: 1 });
    expect(readSize('1.125')).toEqual({ num: 9, den: 8 });
    expect(readSize('0,125')).toEqual({ num: 1, den: 8 });
    for (const typed of ['1.000', '1,000', '1,200', '1.250']) expect([typed, readSize(typed)]).toEqual([typed, { slip: 'unclear' }]);
    for (const typed of ['2 1/2', '12 5', '1 2 3', "1'2"]) expect([typed, readSize(typed)]).toEqual([typed, { slip: 'no_number' }]);
  });
});
