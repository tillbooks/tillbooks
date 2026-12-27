/** The widths of a list's columns for the room there is. Invented figures: the item list at 1211 px, 867 px of room. */
import { describe, expect, it } from 'vitest';

import { clearOfEdge, fitColumns, HELD_BY_FILTER, roomAsked, roomForFilters, type ListColumnWidth } from './useListWidths';

const BARE = new Map(Object.entries({ name: 254, sku: 121, category: 182, unit: 76, price: 94, tax: 75 }));
const col = (key: string, over: Partial<ListColumnWidth> = {}): ListColumnWidth => ({ key, numeric: false, sized: undefined, bare: BARE.get(key), ...over });
const COLUMNS = [col('name'), col('sku', { whole: true }), col('category'), col('unit'), col('price', { numeric: true }), col('tax', { whole: true })];
const NATURAL = new Map(Object.entries({ name: 270, sku: 155, category: 198, unit: 109, price: 128, tax: 109 }));
const OTHER = 88;
const fit = (room: number, columns = COLUMNS, spare: 'end' | 'name' = 'end') => fitColumns(columns, NATURAL, OTHER, room, 'name', spare);
const sum = (widths: ReadonlyMap<string, number>) => [...widths.values()].reduce((a, b) => a + b, OTHER);

describe('too little room: the air gives way before a text does (S4)', () => {
  it('a row with room keeps all of its air', () => {
    const at = fit(1200);
    expect(at.air).toBe(1);
    expect(at.widths).toEqual(NATURAL);
    expect(at.tight).toBe(false);
  });

  it('gives what is missing and no more: nothing is cut and no name wraps', () => {
    const at = fit(970);
    expect(at.air).toBeGreaterThan(0);
    expect(at.air).toBeLessThan(1);
    expect(sum(at.widths)).toBeLessThanOrEqual(970 + COLUMNS.length);
    for (const c of COLUMNS) expect(at.widths.get(c.key)).toBe(at.asks.get(c.key));
  });

  it('the pixels of the rounding are air too: no column of words is cut for them', () => {
    // Every width is rounded up; at each of these rooms the sum must still fit, so the texts keep all they ask for.
    for (let room = 900; room < 1080; room += 1) {
      const at = fit(room, COLUMNS, 'name');
      expect(sum(at.widths) - room).toBeLessThanOrEqual(0);
    }
  });

  it('at 1211 px with the navigation open only the name gives, and the categories stand whole', () => {
    const at = fit(867);
    expect(at.air).toBe(0);
    expect(at.tight).toBe(true);
    for (const key of ['sku', 'category', 'unit', 'price', 'tax']) expect(at.widths.get(key)).toBe(BARE.get(key));
    expect(at.min).toBeLessThan(867);
  });

  it('the cell of the ticks gives its air too: with a category folded away nothing scrolls and the name keeps its line', () => {
    // The invented item list at 1211 px, categories docked, one chosen: 611 px, the longest cable name asks for 161.
    const bare = { name: 254, sku: 117, stock: 79, unit: 76, price: 90 };
    const columns = Object.entries(bare).map(([key, w]) => col(key, { bare: w, whole: key !== 'name', numeric: key === 'stock' || key === 'price' }));
    const natural = new Map(Object.entries(bare).map(([key, w]) => [key, w + 16]));
    const at = fitColumns(columns, natural, OTHER, 611, 'name', 'end', undefined, 8);
    expect([at.air, at.other]).toEqual([0, OTHER - 8]);
    expect(at.min).toBeLessThanOrEqual(611);
    expect(611 - at.other - 117 - 79 - 76 - 90).toBeGreaterThanOrEqual(161);
    // With room for all of it the cell keeps it.
    expect(fitColumns(columns, natural, OTHER, 1200, 'name', 'end', undefined, 8).other).toBe(OTHER);
  });

  it('a width a person drew holds, whatever the room', () => {
    for (const room of [1200, 970, 867, 600]) expect(fit(room, COLUMNS.map((c) => (c.key === 'sku' ? { ...c, sized: 140 } : c))).widths.get('sku')).toBe(140);
  });

  it('during a drag the air stays as it was at the press', () => {
    const at = fitColumns(COLUMNS, NATURAL, OTHER, 700, 'name', 'end', { tight: true, air: 0.5, widths: NATURAL });
    expect(at.air).toBe(0.5);
    expect(at.widths).toEqual(NATURAL);
  });
});

describe('no figure is cut through a digit at the edge while words can give (S4)', () => {
  // The invented item list at 1000 px: 656 px of room, the price ends at 674.
  const widths = new Map(Object.entries({ name: 160, sku: 117, category: 112, stock: 79, unit: 76, price: 90 }));
  const columns = [...widths.keys()].map((key) => col(key, { numeric: key === 'stock' || key === 'price', whole: key === 'sku' || key === 'unit' }));
  const least = new Map([['category', 88]]);
  const at = (room: number, of = columns, heads = least) => [...clearOfEdge(of, widths, heads, 40, room, 'name')];

  it('the category gives what the price lacks, and nothing else gives', () => {
    expect(at(656)).toEqual([['category', 18]]);
    expect(at(650)).toEqual([['category', 24]]);
  });

  it('nothing gives where it would not be enough, where the figure is whole, or where the edge cuts words', () => {
    expect(at(649)).toEqual([]);
    expect(at(674)).toEqual([]);
    expect(at(584)).toEqual([]);
    expect(at(560)).toEqual([]);
  });

  it('a head keeps its words, and a width a person drew holds', () => {
    expect(at(656, columns, new Map([['category', 100]]))).toEqual([]);
    expect(at(656, columns.map((c) => (c.key === 'category' ? { ...c, sized: 112 } : c)))).toEqual([]);
  });
});

describe('spare room: a filter gets the room its words lack', () => {
  const lacks = (...of: [string, number][]) => new Map(of);

  it('what is missing and no more, out of the spare room alone', () => {
    expect([...roomForFilters(lacks(['name', 61.2], ['category', 0]), 240)]).toEqual([['name', 62]]);
    expect([...roomForFilters(lacks(['name', 61]), 0)]).toEqual([]);
    expect([...roomForFilters(lacks(['name', 61]), -40)]).toEqual([]);
  });

  it('two filters share it, the first one first, and a very long one does not take the row', () => {
    expect([...roomForFilters(lacks(['name', 100], ['category', 90]), 150)]).toEqual([['name', 100], ['category', 50]]);
    expect(roomForFilters(lacks(['name', 2000]), 900).get('name')).toBe(HELD_BY_FILTER);
  });
});

describe('what a list asks for so that nothing in it is cut', () => {
  const natural = new Map([['name', 420], ['note', 500], ['sum', 90], ['day', 400]]);
  const column = (key: string, more: Partial<ListColumnWidth> = {}): ListColumnWidth => ({ key, numeric: false, sized: undefined, ...more });

  it('its figures whole, a long text and the name at what they may be held to, without the air', () => {
    expect(roomAsked([column('name'), column('note'), column('sum', { numeric: true, bare: 74 })], natural, 40, 'name')).toBe(40 + 200 + 320 + 74);
  });

  it('a date or a number is never held to less, a dragged width counts as it is, a short name as short as it is', () => {
    expect(roomAsked([column('day', { whole: true })], natural, 0, 'name')).toBe(400);
    expect(roomAsked([column('name', { sized: 350 })], natural, 0, 'name')).toBe(350);
    expect(roomAsked([column('name', { bare: 120 })], natural, 0, 'name')).toBe(120);
  });
});
