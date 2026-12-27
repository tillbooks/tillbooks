/** Where the band stands on the board (`insights.data_open = band`): grid lines only, invented shapes. */
import { describe, expect, it } from 'vitest';

import type { Placed } from './closeUp';
import { bandLine } from './bandLine';

const at = (col: number, span: number, row: number, rows: number): Placed => ({ col, span, row, rows, room: rows });

describe('bandLine', () => {
  const board = new Map<string, Placed>([
    ['a', at(1, 6, 1, 2)],
    ['b', at(7, 6, 1, 2)],
    ['c', at(1, 4, 3, 1)],
    ['d', at(5, 4, 3, 1)],
    ['e', at(9, 4, 3, 1)],
  ]);

  it('takes the line under the opened box and moves what stood below down by one, nothing sideways', () => {
    const band = bandLine(board, 'a', 12)!;
    expect(band.row).toBe(3);
    expect(band.after).toBe('b');
    expect(band.places.get('a')).toEqual(at(1, 6, 1, 2));
    expect(band.places.get('b')).toEqual(at(7, 6, 1, 2));
    expect(band.places.get('c')).toEqual(at(1, 4, 4, 1));
    expect(band.places.get('e')).toEqual(at(9, 4, 4, 1));
  });

  it('says which top corner of the band meets its box', () => {
    expect(bandLine(board, 'a', 12)!.joined).toBe('start');
    expect(bandLine(board, 'b', 12)!.joined).toBe('end');
    expect(bandLine(board, 'd', 12)!.joined).toBe('middle');
    expect(bandLine(new Map([['x', at(1, 12, 1, 1)]]), 'x', 12)!.joined).toBe('both');
    expect(bandLine(new Map([['x', at(1, 1, 1, 1)]]), 'x', 1)!.joined).toBe('both');
  });

  it('never cuts a higher neighbour in two: the band stands under it, apart from the low box', () => {
    const piled = new Map<string, Placed>([
      ['high', at(1, 8, 1, 2)],
      ['low1', at(9, 4, 1, 1)],
      ['low2', at(9, 4, 2, 1)],
      ['next', at(1, 12, 3, 1)],
    ]);
    const band = bandLine(piled, 'low1', 12)!;
    expect(band.row).toBe(3);
    expect(band.joined).toBe('none');
    expect(band.after).toBe('low2');
    expect(band.places.get('next')!.row).toBe(4);
    expect(band.places.get('low2')!.row).toBe(2);
  });

  it('the last line: the band is the new last line', () => {
    const band = bandLine(board, 'e', 12)!;
    expect(band.row).toBe(4);
    expect(band.after).toBe('e');
    expect([...band.places.values()].every((p, i) => p.row === [...board.values()][i]!.row)).toBe(true);
  });

  it('answers nothing for a box that is not on the board', () => {
    expect(bandLine(board, 'gone', 12)).toBeNull();
  });
});
