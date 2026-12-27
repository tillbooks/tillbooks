/** What a person arranges, as data: views, pinned fields, tabs. SYNTHETIC BY CONSTRUCTION: invented names. */
import { describe, expect, it } from 'vitest';

import { arrangementNow, arranged, isStart, keepView, MAX_VIEWS, movedTab, openView, packedState, pinned, placedField, removeView, stateOf, tabsOf, viewsNow, type Catalogue } from './arrangement';

const page: Catalogue = {
  boxes: [{ id: 'one', x: 0, y: 0, w: 6, h: 8 }, { id: 'two', x: 6, y: 0, w: 6, h: 8, levels: 3 }],
  fields: ['a', 'b', 'c', 'd'],
  startFields: ['a', 'b'],
  tabs: ['first', 'second', 'third'],
  fixedTab: 'first',
};
const fresh = () => stateOf({}, page);
const wire = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;

describe('the state a page starts with', () => {
  it('is Standard with the start arrangement, whatever was stored that is not one', () => {
    for (const bad of [{}, null, 7, [], { views: 'x' }, { cur: 'v9', views: [{ id: 'start', name: 'no' }, null] }]) {
      const s = stateOf(bad, page);
      expect(s.cur).toBe('start');
      expect(isStart(s, page)).toBe(true);
      expect(arrangementNow(s, page).fields).toEqual(['a', 'b']);
    }
  });
  it('stores nothing for a page nobody arranged', () => {
    expect(packedState(fresh(), page)).toEqual({});
  });
});

describe('a change goes into the view that is open', () => {
  it('on Standard it is kept beside the start, which stays what it was', () => {
    const s = arranged(fresh(), page, (a) => ({ ...a, fields: ['b'] }));
    expect(isStart(s, page)).toBe(false);
    expect(arrangementNow(stateOf(wire(packedState(s, page)), page), page).fields).toEqual(['b']);
    expect(isStart(arranged(s, page, (a) => ({ ...a, fields: ['a', 'b'] })), page)).toBe(true);
  });
  it('in a view of its own it is stored there, and the others keep theirs', () => {
    const own = keepView(arranged(fresh(), page, (a) => ({ ...a, fields: ['c'] })), page, '  Mein   Einkauf ');
    expect(viewsNow(own)).toEqual([{ id: 'v1', name: 'Mein Einkauf' }]);
    // The arrangement was taken along; Standard is the start again.
    expect(arrangementNow(own, page).fields).toEqual(['c']);
    expect(arrangementNow(openView(own, 'start'), page).fields).toEqual(['a', 'b']);
    const changed = arranged(own, page, (a) => ({ ...a, fields: ['c', 'd'] }));
    const back = stateOf(wire(packedState(changed, page)), page);
    expect(back.cur).toBe('v1');
    expect(arrangementNow(back, page).fields).toEqual(['c', 'd']);
  });
});

describe('views', () => {
  it('a name that exists already opens nothing new: the arrangement goes into that view', () => {
    const one = keepView(fresh(), page, 'Lager');
    const again = keepView(arranged(openView(one, 'start'), page, (a) => ({ ...a, fields: ['d'] })), page, 'lager');
    expect(viewsNow(again)).toEqual([{ id: 'v1', name: 'Lager' }]);
    expect(arrangementNow(again, page).fields).toEqual(['d']);
  });
  it('holds no empty name, cuts a long one, and ends at the limit', () => {
    expect(keepView(fresh(), page, '   ')).toEqual(fresh());
    let s = keepView(fresh(), page, 'x'.repeat(90));
    expect(viewsNow(s)[0]!.name).toHaveLength(40);
    for (let i = 0; i < 20; i += 1) s = keepView(s, page, `Ansicht ${i}`);
    expect(viewsNow(s)).toHaveLength(MAX_VIEWS);
  });
  it('removing the open one leads back to Standard; an unknown one opens nothing', () => {
    const s = keepView(fresh(), page, 'Lager');
    expect(removeView(s, 'v1').cur).toBe('start');
    expect(viewsNow(removeView(s, 'v1'))).toEqual([]);
    expect(openView(s, 'v7')).toEqual(s);
  });
  it('a new view never takes the id of a removed one that undo may bring back', () => {
    const two = keepView(keepView(fresh(), page, 'A'), page, 'B');
    expect(viewsNow(keepView(removeView(two, 'v1'), page, 'C')).map((v) => v.id)).toEqual(['v2', 'v3']);
  });
});

describe('fields', () => {
  it('pin puts a field last, a second pin changes nothing, unpin takes it off', () => {
    expect(pinned(['a'], 'c', true)).toEqual(['a', 'c']);
    expect(pinned(['a', 'c'], 'c', true)).toEqual(['a', 'c']);
    expect(pinned(['a', 'c'], 'a', false)).toEqual(['c']);
  });
  it('a field is placed before another or at the end, once', () => {
    expect(placedField(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(placedField(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
    expect(placedField(['a', 'b'], 'a', 'a')).toEqual(['a', 'b']);
    expect(placedField(['a', 'b'], 'd', 'gone')).toEqual(['a', 'b', 'd']);
  });
  it('a stored field the page no longer has is dropped, twice the same stands once, and an empty first page stays empty', () => {
    const s = (f: unknown) => arrangementNow(stateOf({ start: { f } }, page), page).fields;
    expect(s(['gone', 'c', 'c', 4])).toEqual(['c']);
    expect(s([])).toEqual([]);
    expect(s('a')).toEqual(['a', 'b']);
  });
});

describe('tabs', () => {
  const none = { order: [], hidden: [] };
  it('stand in the page’s order until moved, a new one at its end, a hidden one not at all', () => {
    expect(tabsOf(none, page)).toEqual({ all: ['first', 'second', 'third'], shown: ['first', 'second', 'third'] });
    expect(tabsOf({ order: ['third'], hidden: ['second'] }, page)).toEqual({ all: ['third', 'first', 'second'], shown: ['third', 'first'] });
  });
  it('the fixed tab cannot be hidden', () => {
    expect(tabsOf({ order: [], hidden: ['first', 'second', 'third'] }, page).shown).toEqual(['first']);
  });
  it('a step passes the next tab that is shown, a hidden one between them does not count', () => {
    const t = { order: [], hidden: ['second'] };
    expect(movedTab(t, page, 'first', 1).order).toEqual(['second', 'third', 'first']);
    expect(movedTab(t, page, 'first', -1)).toEqual(t);
    expect(movedTab(none, page, 'third', -2).order).toEqual(['third', 'first', 'second']);
  });
});

it('eight full views of a page with forty fields fit in the largest preference there is', () => {
  const big: Catalogue = { boxes: Array.from({ length: 12 }, (_, i) => ({ id: `kasten-${i}`, x: 0, y: i * 10, w: 12, h: 10 })), fields: Array.from({ length: 40 }, (_, i) => `gruppe.feld_${i}`), startFields: [], tabs: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] };
  let s = stateOf({}, big);
  for (let i = 0; i < MAX_VIEWS; i += 1) s = keepView(arranged(s, big, (a) => ({ ...a, boxes: a.boxes.map((b) => ({ ...b, w: 7, auto: false })), fields: big.fields.slice(0, 20), tabs: { order: ['h', 'g'], hidden: ['b'] } })), big, `Ansicht mit einem langen Namen ${i}`);
  expect(new TextEncoder().encode(JSON.stringify(packedState(s, big))).length).toBeLessThan(16384);
});
