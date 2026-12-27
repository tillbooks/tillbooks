/** `nav.narrow_page`: a list that lacks room gets the menu's, and gives it back. */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { foldsFor, roomBeside, useMenuFold } from './pageRoom';

const OPEN = 278;
const FOLDED = 80;

describe('the reckoning', () => {
  it('is the same before, while and after the menu slides', () => {
    for (const now of [278, 200, 120, 80]) {
      // A page of 1000 px beside the menu, less 66 px of its own edges.
      const has = 1000 - now - 66;
      expect(roomBeside(has, { open: OPEN, folded: FOLDED, now })).toEqual({ open: 656, folded: 854 });
      expect(foldsFor(800, has, { open: OPEN, folded: FOLDED, now })).toBe(true);
    }
  });

  it('folds only for a list that is whole beside the folded menu', () => {
    const menu = { open: OPEN, folded: FOLDED, now: OPEN };
    expect(foldsFor(656, 656, menu)).toBe(false);
    expect(foldsFor(657, 656, menu)).toBe(true);
    expect(foldsFor(854, 656, menu)).toBe(true);
    expect(foldsFor(855, 656, menu)).toBe(false);
    // Nothing is laid out yet.
    expect(foldsFor(800, 0, menu)).toBe(false);
  });
});

/** A window with one page of lists; `cap`: the page is never wider than that. */
function frame(start: { window: number; enabled?: boolean; cap?: number }) {
  const at = { window: start.window, menu: OPEN };
  const hook = renderHook(({ enabled, page, open }: { enabled: boolean; page: string; open: number }) => useMenuFold({ enabled, open, folded: FOLDED, now: () => at.menu, page }), {
    initialProps: { enabled: start.enabled ?? true, page: '/items', open: OPEN },
  });
  const has = () => Math.min(start.cap ?? Infinity, at.window - at.menu - 66);
  const lists = new Map<string, { asks: number; least?: number; has?: () => number }>();
  let changes = 0;
  /** What the browser does: the menu takes its width, then every list looks again. */
  const lay = () => {
    for (let i = 0; i < 6; i += 1) {
      act(() => {
        const menu = hook.result.current.folded ? FOLDED : OPEN;
        if (menu !== at.menu) changes += 1;
        at.menu = menu;
        window.innerWidth = at.window;
        for (const [id, list] of lists) hook.result.current.room.report(id, { has, ...list });
      });
    }
    return hook.result.current.folded;
  };
  return {
    hook,
    list: (id: string, asks: number, least?: number, own?: () => number) => (lists.set(id, { asks, ...(least === undefined ? {} : { least }), ...(own === undefined ? {} : { has: own }) }), lay()),
    changes: () => changes,
    menu: () => at.menu,
    leave: (id: string) => (lists.delete(id), act(() => hook.result.current.room.report(id, null)), lay()),
    resize: (window: number) => ((at.window = window), lay()),
    open: () => (act(() => hook.result.current.keepOpen()), lay()),
    room: (id: string, asks: number) => hook.result.current.room.settled(id, { asks, has }),
  };
}

describe('the menu', () => {
  it('folds when the list lacks room, and comes back when there is room for both', () => {
    const page = frame({ window: 1300 });
    expect(page.list('items', 800)).toBe(false);
    expect(page.resize(1000)).toBe(true);
    expect(page.resize(1143)).toBe(true);
    expect(page.resize(1144)).toBe(false);
  });

  it('stays open beside a list it could not help: the list then has two lines', () => {
    const page = frame({ window: 1000 });
    expect(page.list('items', 900)).toBe(false);
    expect(page.room('items', 900)).toBe(656);
  });

  it('a list hears what it will have, not what it has while the menu slides', () => {
    const page = frame({ window: 1000 });
    expect(page.room('items', 800)).toBe(854);
    page.list('items', 800);
    expect(page.room('items', 800)).toBe(854);
  });

  it('opened by the person it stays open on that page, until there is room for both', () => {
    const page = frame({ window: 1000 });
    page.list('items', 800);
    expect(page.open()).toBe(false);
    expect(page.room('items', 800)).toBe(656);
    expect(page.resize(990)).toBe(false);
    page.resize(1400);
    expect(page.resize(1000)).toBe(true);
    page.open();
    page.hook.rerender({ enabled: true, page: '/quotes', open: OPEN });
    expect(page.list('quotes', 800)).toBe(true);
  });

  it('opens again when the list leaves the page', () => {
    const page = frame({ window: 1000 });
    page.list('items', 800);
    expect(page.leave('items')).toBe(false);
  });

  it('one list that is helped is enough', () => {
    const page = frame({ window: 1000 });
    page.list('wide', 2000);
    expect(page.list('items', 800)).toBe(true);
  });

  it('does not swing to and fro on a page that is no wider without the menu', () => {
    const page = frame({ window: 1000, cap: 600 });
    expect(page.list('items', 700)).toBe(false);
    expect(page.list('items', 700)).toBe(false);
  });

  it('«Bleibt offen» never folds, and the person who folded it keeps it folded', () => {
    const page = frame({ window: 1000, enabled: false });
    expect(page.list('items', 800)).toBe(false);
    page.hook.rerender({ enabled: true, page: '/items', open: OPEN });
    expect(page.list('items', 800)).toBe(true);
  });
});

describe('the menu beside a list that can let columns leave', () => {
  it('folds for its pinned columns too, and not where even those do not fit', () => {
    const menu = { open: OPEN, folded: FOLDED, now: OPEN };
    expect(foldsFor(1100, 656, menu, 560)).toBe(true);
    expect(foldsFor(1100, 656, menu, 854)).toBe(true);
    expect(foldsFor(1100, 656, menu, 855)).toBe(false);
    expect(foldsFor(600, 656, menu, 560)).toBe(false);
  });

  it.each([1, 7, 60])('narrower and wider in steps of %i px it folds once and opens once each way', (step) => {
    const page = frame({ window: 1600 });
    page.list('items', 1100, 560);
    const folded = new Map<number, boolean>();
    for (let w = 1600; w >= 640; w -= step) folded.set(w, page.resize(w));
    // Folds when not every column fits beside the open menu, opens when even the pinned ones do not beside the folded one.
    expect(page.changes()).toBe(2);
    for (const [w, is] of folded) expect(is, String(w)).toBe(w < 1100 + OPEN + 66 && w >= 560 + FOLDED + 66);
    for (const w of [...folded.keys()].reverse()) expect(page.resize(w), String(w)).toBe(folded.get(w));
    expect(page.changes()).toBe(4);
  });

  it('on a page that is no wider without the menu it tries once, not at every width', () => {
    const page = frame({ window: 1600, cap: 600 });
    expect(page.list('items', 1100, 560)).toBe(false);
    for (let w = 1599; w >= 1000; w -= 1) expect(page.resize(w)).toBe(false);
    expect(page.changes()).toBe(2);
  });

  it('asks again when a pin is taken off', () => {
    const page = frame({ window: 1000 });
    expect(page.list('items', 1100, 900)).toBe(false);
    expect(page.list('items', 1100, 800)).toBe(true);
  });

  it('beside a list that can only be whole or cut, and beside one in a narrow card, it settles at every width', () => {
    const page = frame({ window: 1600 });
    page.list('items', 1100, 560);
    page.list('fixed', 900);
    page.list('card', 700, 300, () => (window.innerWidth - page.menu() - 66) / 2);
    for (let w = 1600; w >= 700; w -= 3) {
      const once = page.resize(w);
      const before = page.changes();
      expect(page.resize(w), String(w)).toBe(once);
      expect(page.changes(), String(w)).toBe(before);
    }
    expect(page.changes()).toBeLessThan(8);
  });
});
