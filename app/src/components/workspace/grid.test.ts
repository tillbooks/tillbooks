/** The places of the boxes, as numbers. SYNTHETIC BY CONSTRUCTION: invented boxes. */
import { describe, expect, it } from 'vitest';

import { besides, boxesOf, columnsAt, fillRoom, fixedSides, narrowed, packed, past, rowsFor, settle, type Box } from './grid';

const box = (id: string, x: number, y: number, w: number, h: number, more: Partial<Box> = {}): Box => ({ id, x, y, w, h, lv: 1, auto: true, off: false, ...more });
const at = (boxes: readonly Box[]) => Object.fromEntries(boxes.map((b) => [b.id, [b.x, b.y, b.w, b.h]]));
const overlap = (a: Box, b: Box) => a !== b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const START = [box('a', 0, 0, 8, 10), box('b', 8, 0, 4, 12), box('c', 0, 10, 4, 8), box('d', 4, 10, 4, 8)];

describe('columnsAt and rowsFor', () => {
  it('has twelve columns on a page, six beside a panel, one on a phone', () => {
    expect([1240, 900, 899, 560, 559].map(columnsAt)).toEqual([12, 12, 6, 6, 1]);
  });
  it('gives the rows a height in px needs, the gaps between them counted', () => {
    expect(rowsFor(248)).toBe(11);
    expect(rowsFor(249)).toBe(12);
    expect(rowsFor(0)).toBe(4);
  });
});

describe('settle: a box moved in makes room, and the board closes up', () => {
  it('leaves a board without a hole as it is', () => {
    expect(at(settle(START))).toEqual(at(START));
  });
  it('pushes what the carried box lands on below it and keeps the carried box in place', () => {
    const next = settle([START[0]!, START[1]!, START[2]!, { ...START[3]!, x: 0, y: 0 }], 'd');
    expect(at(next).d).toEqual([0, 0, 4, 8]);
    expect(at(next).a![1]).toBe(8);
    for (const a of next) for (const b of next) expect(overlap(a, b)).toBe(false);
  });
  it('lets every box rise and move left into free room', () => {
    expect(at(settle([box('a', 4, 20, 4, 4)]))).toEqual({ a: [0, 0, 4, 4] });
  });
  it('does not touch what it was given', () => {
    const given = [box('a', 4, 20, 4, 4)];
    settle(given);
    expect(given[0]!.x).toBe(4);
  });
});

describe('past: a step by keyboard goes past the neighbour, or nowhere', () => {
  it('trades places with the box beside it', () => {
    const next = at(past(START, 'c', 1, 0));
    expect(next.c).toEqual([4, 10, 4, 8]);
    expect(next.d).toEqual([0, 10, 4, 8]);
  });
  it('goes below the box under it, and back up', () => {
    const down = past(START, 'a', 0, 1);
    expect(at(down).a![1]).toBeGreaterThan(at(down).c![1]!);
    const up = past(START, 'c', 0, -1);
    expect(at(up).c![1]).toBe(0);
    expect(at(up).a![1]).toBe(8);
  });
  it('stays where nothing stands on that side', () => {
    expect(at(past(START, 'a', 0, -1))).toEqual(at(START));
    expect(at(past(START, 'b', 1, 0))).toEqual(at(START));
  });
  it('never makes two boxes overlap, whatever the step', () => {
    for (const id of ['a', 'b', 'c', 'd'])
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const next = past(START, id, dx, dy);
        for (const a of next) for (const b of next) expect(overlap(a, b)).toBe(false);
      }
  });
});

describe('besides: moved among the others where the board is narrow', () => {
  it('stands before or after the box it was dropped on', () => {
    const order = (boxes: readonly Box[]) => [...boxes].sort((a, b) => a.y - b.y || a.x - b.x).map((b) => b.id);
    expect(order(besides(START, 'd', { id: 'a', after: false }))[0]).toBe('d');
    const after = order(besides(START, 'a', { id: 'd', after: true }));
    expect(after.indexOf('a')).toBeGreaterThan(after.indexOf('d'));
  });
});

describe('fillRoom: a box nobody pulled leaves no hole beside or under it', () => {
  it('takes the free columns beside it and the few rows under it', () => {
    const shown = fillRoom([box('a', 0, 0, 8, 10), box('b', 8, 0, 4, 12), box('c', 0, 10, 4, 8)]);
    expect(at(shown).c).toEqual([0, 10, 8, 8]);
    expect(at(shown).b![2]).toBe(4);
  });
  it('leaves a box that was pulled at the size the person gave it', () => {
    expect(at(fillRoom([box('a', 0, 0, 5, 10, { auto: false })])).a).toEqual([0, 0, 5, 10]);
  });
  it('does not stretch a low box far beside a high one', () => {
    expect(at(fillRoom([box('a', 0, 0, 6, 4), box('b', 6, 0, 6, 40)])).a![3]).toBe(4);
    // Two fifths of its own height at most, on six columns too: 10 rows take 4 more, never 5.
    expect(at(fillRoom([box('a', 0, 0, 6, 10), box('b', 6, 0, 6, 14)])).a![3]).toBe(14);
    expect(at(fillRoom([box('a', 0, 0, 6, 10), box('b', 6, 0, 6, 15)])).a![3]).toBe(10);
    expect(at(narrowed([box('a', 0, 0, 6, 10), box('b', 6, 0, 6, 14)], 6)).a![3]).toBe(14);
  });
});

describe('narrowed: six columns and one, in reading order', () => {
  it('sets two boxes beside each other on six, and a wide one alone', () => {
    const six = at(narrowed(START, 6));
    expect(six.a!.slice(0, 3)).toEqual([0, 0, 6]);
    expect(six.b![2]).toBe(3);
    expect(six.c![2]).toBe(3);
  });
  it('leaves no hole beside a half: the one that stands alone takes the whole width', () => {
    const three = [box('a', 0, 0, 8, 10), box('b', 0, 10, 4, 9), box('c', 4, 10, 4, 9), box('d', 8, 10, 4, 9), box('e', 0, 19, 8, 5)];
    const next = at(narrowed(three, 6));
    expect(next.d).toEqual([0, 19, 6, 9]);
    expect(next.e).toEqual([0, 28, 6, 5]);
    // What a person pulled keeps its half.
    expect(at(narrowed(three.map((b) => (b.id === 'd' ? { ...b, auto: false } : b)), 6)).d![2]).toBe(3);
    // Two of different height stay beside each other: an uneven foot is no hole.
    expect(at(narrowed([box('a', 0, 0, 4, 9), box('b', 4, 0, 4, 14)], 6))).toMatchObject({ a: [0, 0, 3, 9], b: [3, 0, 3, 14] });
  });
  it('stacks them on a phone in the order they are read', () => {
    const one = narrowed(START, 1);
    expect([...one].sort((a, b) => a.y - b.y).map((b) => b.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('packed and boxesOf: what is stored is checked before it is used', () => {
  const start = [{ id: 'a', x: 0, y: 0, w: 8, h: 10, levels: 2, lv: 2 }, { id: 'b', x: 8, y: 0, w: 4, h: 12 }];
  it('comes back as it was stored', () => {
    const mine = boxesOf([box('a', 4, 3, 5, 9, { auto: false, lv: 1 }), box('b', 0, 0, 4, 12, { off: true })].map(packed), start);
    expect(at(mine)).toEqual({ a: [4, 3, 5, 9], b: [0, 0, 4, 12] });
    expect(mine[0]).toMatchObject({ auto: false, lv: 1, off: false });
    expect(mine[1]!.off).toBe(true);
  });
  it('drops an unknown box, adds one that is missing at its start, and holds every number inside the grid', () => {
    const mine = boxesOf([['gone', 0, 0, 4, 4, 1, 0], ['a', 11, -4, 90, 1e9, 9, 0]], start);
    expect(mine.map((b) => b.id)).toEqual(['a', 'b']);
    expect(mine[0]).toMatchObject({ x: 0, y: 0, w: 12, lv: 2 });
    expect(mine[1]).toMatchObject({ x: 8, w: 4, auto: true });
  });
  it('is the start for anything that is no list', () => {
    for (const bad of [null, undefined, 'x', 7, {}, [null, 3, ['a']], [['a', 'x', {}, [], null, 1, 0]]]) expect(at(boxesOf(bad, start))).toEqual({ a: [0, 0, 8, 10], b: [8, 0, 4, 12] });
  });
});

describe('fixedSides', () => {
  const four = (heights: number[], more: Partial<Box>[] = []) => [box('top', 0, 0, 12, 18), ...heights.map((h, i) => box(`q${i}`, i * 3, 18, 3, h, more[i]))];
  it('a half keeps its side and its width whatever the boxes hold, and none stands on another', () => {
    for (const heights of [[7, 7, 7, 7], [4, 12, 9, 4], [12, 4, 4, 9], [4, 4, 20, 4]]) {
      const boxes = fixedSides(four(heights));
      expect(boxes.map((b) => [b.id, b.x, b.w])).toEqual([['top', 0, 6], ['q0', 0, 3], ['q1', 3, 3], ['q2', 0, 3], ['q3', 3, 3]]);
      // No room between two on one side, no box higher than what it holds.
      expect(boxes.map((b) => [b.y, b.h])).toEqual([[0, 18], [18, heights[0]], [18, heights[1]], [18 + heights[0]!, heights[2]], [18 + heights[1]!, heights[3]]]);
      expect(boxes.some((a) => boxes.some((b) => overlap(a, b)))).toBe(false);
    }
  });
  it('one that is off leaves its place to the next, and a wide one starts below both sides', () => {
    expect(at(fixedSides(four([5, 9, 6, 4], [{}, { off: true }])))).toEqual({ top: [0, 0, 6, 18], q0: [0, 18, 3, 5], q2: [3, 18, 3, 6], q3: [0, 23, 3, 4] });
    expect(at(fixedSides([box('a', 0, 0, 3, 5), box('b', 3, 0, 3, 9), box('c', 0, 9, 8, 4), box('d', 0, 13, 3, 4)]))).toEqual({ a: [0, 0, 3, 5], b: [3, 0, 3, 9], c: [0, 9, 6, 4], d: [0, 13, 3, 4] });
  });
});
