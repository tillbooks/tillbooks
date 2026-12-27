import { describe, expect, it } from 'vitest';

import { Typed } from './typed';

const refuse = (t: Typed, wrote: number, stood: number) => t.end(t.enter('item', { price: wrote }), { price: stood });

describe('what a typed value rests on', () => {
  it('is what the person saw, or what stood before a value refused since', () => {
    const t = new Typed();
    const seen = t.seen('item', { price: 160, cost: 160 });
    refuse(t, 160, 150);
    expect(t.stood(seen)).toEqual({ price: 150, cost: 160 });
    expect(t.stood({ ...seen, part: 'warehouse' })).toEqual({ price: 160, cost: 160 });
  });
  it('follows several refusals back to the first', () => {
    const t = new Typed();
    const seen = t.seen('item', { price: 170 });
    refuse(t, 160, 150);
    refuse(t, 170, 160);
    expect(t.stood(seen)).toEqual({ price: 150 });
  });
  it('takes a value seen after the refusal as it is: somebody else stored it', () => {
    const t = new Typed();
    refuse(t, 160, 150);
    expect(t.stood(t.seen('item', { price: 160 }))).toEqual({ price: 160 });
  });
});

describe('a value on its way', () => {
  it('stands in its row, the newest on top, and an empty one empties it', () => {
    const t = new Typed();
    const row = { price: 150, name: 'A' };
    expect(t.over('item', row)).toBe(row);
    t.enter('item', { price: 160 });
    t.enter('item', { price: null });
    expect(t.over('item', row)).toEqual({ price: null, name: 'A' });
    expect(t.over('other', row)).toBe(row);
  });
  it('stays when it is stored until a page has read it, and goes when it is refused', () => {
    const t = new Typed();
    const row = { price: 150 };
    const first = t.enter('item', { price: 160 });
    t.end(first, null);
    expect(t.over('item', row)).toEqual({ price: 160 });
    t.read(t.stored());
    expect(t.over('item', row)).toBe(row);
    refuse(t, 170, 160);
    expect(t.over('item', row)).toBe(row);
  });
});
