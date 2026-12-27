/** The grid of boxes a person sizes by their corner (owner, 24.12.2026): nothing changes before the first pull, then no hole. */
import { describe, expect, it } from 'vitest';

import { columnsShown, placesOf, spanOf, widthsFor, type Box, spanAmong } from './BoxGrid';

const box = (id: string, size: Partial<Box> = {}): Box => ({ id, own: 1, ...size });

describe('BoxGrid', () => {
  it('counts the columns the page shows, only ones that part twelve evenly', () => {
    expect(columnsShown(1100, 224)).toBe(4);
    expect(columnsShown(1300, 224)).toBe(4);
    expect(columnsShown(800, 224)).toBe(3);
    expect(columnsShown(390, 224)).toBe(1);
  });

  it('gives an unpulled box the width the page shows it with, and a pulled one one of the widths its corner offers', () => {
    expect(spanOf(box('a'), 4)).toBe(3);
    expect(spanOf(box('a', { own: 2 }), 3)).toBe(8);
    expect(spanOf(box('a', { own: 'row' }), 4)).toBe(12);
    expect(spanOf(box('a', { c: 3 }), 4)).toBe(3);
    // On a wide page of two columns too, as on Insights; on a narrow one a quarter is a half.
    expect(spanOf(box('a', { c: 3 }), 2, widthsFor(1096))).toBe(3);
    expect(spanOf(box('a', { c: 3 }), 2, widthsFor(700))).toBe(6);
    expect(spanOf(box('a', { c: 9 }), 2, widthsFor(700))).toBe(12);
    expect(widthsFor(1096, 6)).toEqual([6, 9, 12]);
  });

  it('leaves the page alone until a box was pulled', () => {
    expect(placesOf([box('a'), box('b')], 4)).toBeNull();
  });

  it('closes up from the first pulled box on: every cell of every line is taken, in the same order', () => {
    const boxes = [box('a', { c: 6, r: 2 }), box('b'), box('c'), box('d'), box('e'), box('f'), box('g', { own: 'row' }), box('h', { c: 9 }), box('i')];
    const places = placesOf(boxes, 4)!;
    expect([...places.keys()]).toEqual(boxes.map((b) => b.id));
    const taken = new Set<string>();
    for (const p of places.values()) {
      for (let row = p.row; row < p.row + p.rows; row += 1) {
        for (let col = p.col; col < p.col + p.span; col += 1) {
          expect(taken.has(`${row}/${col}`)).toBe(false);
          taken.add(`${row}/${col}`);
        }
      }
    }
    const rows = Math.max(...[...places.values()].map((p) => p.row + p.rows - 1));
    expect(taken.size).toBe(rows * 12);
  });

  it('gives a low box beside a high one the room of the line', () => {
    const places = placesOf([box('a', { c: 6, r: 3 }), box('b', { c: 6 })], 4)!;
    expect(places.get('b')!.room).toBe(3);
  });

  it('puts boxes with nothing more to show on top of each other beside a high one, on either side of it', () => {
    const still = (id: string) => box(id, { still: true });
    const before = placesOf([still('a'), still('b'), box('c', { c: 6, r: 2 }), box('d', { r: 2 })], 4)!;
    expect(before.get('a')).toMatchObject({ row: 1, rows: 1, room: 1 });
    expect(before.get('b')).toMatchObject({ col: before.get('a')!.col, row: 2, rows: 1, room: 1 });
    expect(before.get('c')).toMatchObject({ row: 1, rows: 2, room: 2 });
    const both = placesOf([still('a'), still('b'), box('c', { c: 6, r: 2 }), still('d'), still('e')], 4)!;
    expect([...both.values()].map((p) => [p.row, p.rows])).toEqual([[1, 1], [2, 1], [1, 2], [1, 1], [2, 1]]);
    // Piles of two and of three never share a line: one of them would end in a hole.
    const many = placesOf([still('a'), still('b'), box('c', { c: 6, r: 3 }), still('d'), still('e'), still('f')], 4)!;
    const cells = [...many.values()].reduce((n, p) => n + p.span * p.rows, 0);
    expect(cells).toBe(12 * Math.max(...[...many.values()].map((p) => p.row + p.rows - 1)));
  });

  it('never piles boxes that are two rows high by themselves: beside a chart card pulled to three rows each stands alone', () => {
    const card = (id: string, size: Partial<Box> = {}) => box(id, { base: 2, ...size });
    const places = placesOf([card('a'), card('b'), card('c', { still: true }), card('d', { r: 3 }), card('e'), card('f')], 2, 1096)!;
    for (const p of places.values()) expect(p.rows).toBe(1);
    expect(new Set([...places.values()].map((p) => p.row)).size).toBe(3);
  });

  it('says beforehand how wide a box will stand in another grid, on the columns that grid really shows', () => {
    const grid = (id: string, c?: number) => ({ id, own: 1 as const, ...(c === undefined ? {} : { c }) });
    // Nobody pulled a box there: a column of the page, four at most, three where a fourth would be too narrow.
    expect(spanAmong('a', [grid('a')], 1096, 220, 4)).toBe(3);
    expect(spanAmong('a', [grid('a')], 867, 220, 4)).toBe(4);
    expect(spanAmong('a', [grid('a')], 2400, 220, 4)).toBe(3);
    expect(spanAmong('a', [grid('a', 3)], 400, 220, 4)).toBe(12);
    // Beside a pulled one it takes the room that is left.
    expect(spanAmong('a', [grid('b', 6), grid('a')], 1096, 220, 4)).toBe(6);
    expect(spanAmong('a', [grid('a', 9)], 1096, 220, 4)).toBe(9);
    // A quarter is offered only where it is a column of the page.
    expect(spanAmong('a', [grid('a', 3)], 900, 220, 4)).toBe(6);
    expect(spanAmong('a', [grid('a', 3)], 928, 220, 4)).toBe(3);
  });
});
