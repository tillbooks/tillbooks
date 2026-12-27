import { describe, expect, it } from 'vitest';

import type { Unit } from '../einheiten/model';
import { readOrder, type Known } from './sizeOrder';

const box: Unit = { unit: 'Karton', num: 12, den: 1, gtin: null, version: 'v1' };
const half: Unit = { unit: 'Halbpalette', num: 240, den: 1, gtin: null, version: 'v1' };
const pallet: Unit = { unit: 'Palette', num: 480, den: 1, gtin: null, version: 'v1', first: { num: 480, den: 1 }, changes: [{ validFrom: '2027-02-01', num: 400, den: 1 }] };
const known: Known = { units: [box, half, pallet], word: (u) => (u === 'piece' ? 'Stück' : u), stock: 'piece', today: '2026-12-24', format: 'ch' };
const read = (typed: string, more: Partial<Known> = {}) => {
  const r = readOrder(typed, { ...known, ...more });
  return r?.at !== 'order' ? r : [r.order.unit.unit, r.order.day, `${r.order.from.num}/${r.order.from.den}`, `${r.order.to.num}/${r.order.to.den}`].join(' ');
};

describe('an order for a new size', () => {
  it('reads the unit, the day and the size in any order', () => {
    for (const typed of [
      'Karton ab 01.02.2027 10', 'Karton ab 1.2.2027 neu 10 Stück', 'ab 1. Februar 2027 enthält ein Karton nur noch 10 Stück', '1 Karton = 10 Stück ab Februar', 'karton ab 1.2. 10', '10 Stück je Karton ab 2027-02-01',
      'Kartons 10, ab 1. Februar', 'Karton from 1 February 2027 holds 10', 'Ab 1.2.2027 sind 10 Stück im Karton',
    ]) expect([typed, read(typed)]).toEqual([typed, 'Karton 2027-02-01 12/1 10/1']);
    expect(read('Halbpalette ab morgen 200')).toBe('Halbpalette 2026-12-25 240/1 200/1');
    expect(read("Palette ab 1.3.2027 1'000")).toBe('Palette 2027-03-01 400/1 1000/1');
    expect(read('Karton ab 1.2.2027 2,5')).toBe('Karton 2027-02-01 12/1 5/2');
    expect(read('Karton ab 1.2.2027 1/3')).toBe('Karton 2027-02-01 12/1 1/3');
    // The first is a size here, not a lone «1» before the unit.
    expect(read('Karton ab 1.2.2027 1')).toBe('Karton 2027-02-01 12/1 1/1');
  });
  it('takes the day as this person writes it', () => {
    expect(read('Karton ab 03/02/2027 10', { format: 'us' })).toBe('Karton 2027-03-02 12/1 10/1');
  });
  it('asks for what is missing', () => {
    expect(read('Karton ab 1.2.2027')).toEqual({ at: 'what_size', unit: box, day: '2027-02-01' });
    expect(read('Karton 10')).toEqual({ at: 'what_day', unit: box, size: { num: 10, den: 1 } });
  });
  it('says why there is nothing to change', () => {
    expect(read('Karton ab heute 10')).toEqual({ at: 'past' });
    expect(read('Karton ab 1.2.2026 10')).toEqual({ at: 'past' });
    expect(read('Palette ab 1.3.2027 400')).toEqual({ at: 'already', unit: pallet, day: '2027-03-01', size: { num: 400, den: 1 } });
    expect(read('Karton ab 1.2.2027 0')).toEqual({ at: 'slip', slip: 'above_zero' });
  });
  it('says that a day does not exist', () => {
    for (const typed of ['Karton ab 31.2.2027 10', 'Karton ab 31.02.2027 8 Stück', 'Karton ab 30. Februar 8 Stück']) expect([typed, read(typed)]).toEqual([typed, { at: 'no_day' }]);
  });
  it('takes a day without its year as the next one, today included', () => {
    expect(read('Karton ab 24.12. 10 Stück')).toEqual({ at: 'past' });
    expect(read('Karton ab 23.12. 10 Stück')).toBe('Karton 2027-12-23 12/1 10/1');
  });
  it('takes no year and no day of the month for a size', () => {
    expect(read('Karton ab 1.2. 2027')).toEqual({ at: 'what_size', unit: box, day: '2027-02-01' });
    expect(read('Karton ab 01.02. 2027 10')).toBe('Karton 2027-02-01 12/1 10/1');
    for (const typed of ['Karton ab 10. Februar 27', 'Karton 27 ab 1.2.', 'Karton from February 10', 'Karton ab Februar 10', 'Karton 2028 ab 1.2.', 'Karton ab 1.2.2027 1.000', 'Karton ab 1.2.2027 1,000']) expect([typed, read(typed)]).toEqual([typed, { at: 'slip', slip: 'unclear' }]);
    // Said with the main unit, it is one.
    expect(read('Karton ab Februar 10 Stück')).toBe('Karton 2027-02-01 12/1 10/1');
    expect(read('Karton ab 1. Februar 27 Stück')).toBe('Karton 2027-02-01 12/1 27/1');
    expect(read('Karton ab 1. Februar 10')).toBe('Karton 2027-02-01 12/1 10/1');
  });
  it('is no order for one of two units that differ in capitals alone', () => {
    expect(read('Karton ab 1.2.2027 10', { units: [box, { ...box, unit: 'karton', num: 6 }] })).toBeNull();
  });
  it('is no order unless every word is understood', () => {
    for (const typed of [
      '', 'Karton', 'wie viel sind 5 Kartons ab 1.2.2027?', 'wie viel ab 1.2.2027 Karton 10', 'Preis je Karton ab 1.2.2027 10', 'Hat der Karton ab 1.2.2027 10 Stück', 'Karton Palette ab 1.2.2027 10', 'Karton ab 1.2.2027 statt 12 10', 'Karton ab 1.2.2027 10 12', 'Kartonage ab 1.2.2027 10', '1.2.2027 10',
      'Karton ab 1.2.2027 nicht 10', 'Karton ab 1.2.2027 -10', 'Karton ab 1.2.2027 bis 1.3.2027 10', '5 Karton ab 1.2.2027',
    ]) expect([typed, read(typed)]).toEqual([typed, null]);
  });
});
