/**
 * The board closes up (D303, point 13 of the UI audit): every line is full, the order never changes, and no card is
 * narrower than the person set it. The shapes are numbers here; invented cards only.
 */
import { describe, expect, it } from 'vitest';

import { columnsFor, layoutBoard, type Placed } from './closeUp';

interface Card {
  id: string;
  w: number;
  h: number;
}

const card = (id: string, w: number, h: number): Card => ({ id, w, h });
/** The owner's board, as it starts. */
const STARTER = [card('umsatz', 6, 2), card('ergkum', 3, 2), card('ekq', 3, 1), card('bank', 3, 1), card('er', 5, 2), card('bilanz', 3, 2), card('aufw', 4, 2), card('liq', 6, 2), card('marge', 6, 2), card('deb', 4, 2), card('mwst', 4, 2), card('kunden', 4, 2), card('persq', 6, 2), card('aufm', 6, 2)];

/** Every cell of the grid with the card on it; a cell taken twice fails at once. */
function cells(places: Map<string, Placed>, columns: number): (string | null)[][] {
  const height = Math.max(...[...places.values()].map((p) => p.row + p.rows - 1));
  const grid: (string | null)[][] = Array.from({ length: height }, () => Array.from({ length: columns }, () => null));
  for (const [id, p] of places) {
    for (let r = p.row; r < p.row + p.rows; r += 1) {
      for (let c = p.col; c < p.col + p.span; c += 1) {
        expect(grid[r - 1]![c - 1], `${id} on a taken cell`).toBeNull();
        grid[r - 1]![c - 1] = id;
      }
    }
  }
  return grid;
}

/** No hole (but for the end of a last line under half), the order kept, no card narrower than it was set. */
function check(charts: readonly Card[], columns = 12) {
  const places = layoutBoard(charts, columns);
  expect([...places.keys()]).toEqual(charts.map((c) => c.id));
  const grid = cells(places, columns);
  grid.forEach((row, i) => {
    if (!row.includes(null)) return;
    expect(i + 1, 'a hole above the last line').toBe(grid.length);
    expect(row.filter((x) => x !== null).length * 2, 'a last line of half or more is full').toBeLessThan(columns);
  });
  // Read line by line, left before right: the order of the page is the order on the screen.
  for (let i = 1; i < charts.length; i += 1) {
    const [a, b] = [places.get(charts[i - 1]!.id)!, places.get(charts[i]!.id)!];
    expect(b.col > a.col || b.row > a.row, `${charts[i]!.id} comes after ${charts[i - 1]!.id}`).toBe(true);
    expect(b.row, `${charts[i]!.id} never stands above ${charts[i - 1]!.id}`).toBeGreaterThanOrEqual(a.row);
  }
  if (columns === 12) for (const c of charts) expect(places.get(c.id)!.span, c.id).toBeGreaterThanOrEqual(c.w);
  return { places };
}

describe('layoutBoard', () => {
  it('leaves the owner\'s board as it is: every card its own width, the two key figures on top of each other', () => {
    const { places } = check(STARTER);
    for (const c of STARTER) expect(places.get(c.id)!.span).toBe(c.w);
    expect(places.get('ekq')).toMatchObject({ col: 10, row: 1, rows: 1 });
    expect(places.get('bank')).toMatchObject({ col: 10, row: 2, rows: 1 });
    expect(places.get('umsatz')).toMatchObject({ row: 1, rows: 2 });
  });

  it('closes up after a new chart of any size at the front, and after any card is removed', () => {
    for (const w of [3, 6, 9, 12]) for (const h of [1, 2, 3]) check([card('neu', w, h), ...STARTER]);
    for (const gone of STARTER) check(STARTER.filter((c) => c !== gone));
  });

  it('closes up for every board of up to three cards, in every size', () => {
    const sizes = [3, 6, 9, 12].flatMap((w) => [1, 2, 3].map((h) => ({ w, h })));
    let boards = 0;
    const grow = (cards: Card[]) => {
      if (cards.length > 0) {
        check(cards);
        boards += 1;
      }
      if (cards.length < 3) for (const s of sizes) grow([...cards, card(`c${cards.length}`, s.w, s.h)]);
    };
    grow([]);
    expect(boards).toBe(12 + 144 + 1728);
  });

  it('forty cards, the most a board holds', () => {
    check(Array.from({ length: 40 }, (_, i) => card(`c${i}`, [3, 4, 5, 6, 9, 12][(i * 7) % 6]!, 1 + ((i * 5) % 3))));
  });

  it('one small figure at the end keeps its size; an empty board is empty', () => {
    expect(layoutBoard([card('a', 12, 2), card('b', 3, 1)], 12).get('b')).toMatchObject({ col: 1, span: 3 });
    expect(layoutBoard([], 12).size).toBe(0);
  });

  it('a low card alone beside a high one has the room of the high one', () => {
    expect(layoutBoard([card('a', 9, 2), card('b', 3, 1)], 12).get('b')).toMatchObject({ room: 2, rows: 1 });
  });

  it('beside the data two stand side by side, on a phone one', () => {
    expect([1190, 700, 358].map(columnsFor)).toEqual([12, 2, 1]);
    check(STARTER, 2);
    const { places } = check(STARTER, 1);
    expect([...places.values()].every((p) => p.span === 1 && p.col === 1)).toBe(true);
  });

  describe('beside a card somebody sized the others give and take', () => {
    const loose = (id: string, w: number, h = 1) => ({ id, w, h, loose: true, min: 3 });
    const spans = (cards: Parameters<typeof layoutBoard>[0]) => [...layoutBoard(cards, 12).values()].map((p) => p.span);

    it('three quarters is three quarters, a half a half, a quarter a quarter', () => {
      for (const own of [4, 6]) {
        const others = (n: number) => Array.from({ length: n }, (_, i) => loose(`l${i}`, own));
        for (const w of [3, 6, 9]) {
          for (let at = 0; at <= 5; at += 1) {
            const cards = [...others(5).slice(0, at), card('mine', w, 1), ...others(5).slice(at)];
            const places = layoutBoard(cards, 12);
            cells(places, 12);
            expect(places.get('mine')!.span, `${w} at ${at} among ${own}`).toBe(w);
            for (const p of places.values()) expect(p.span).toBeGreaterThanOrEqual(3);
          }
        }
      }
    });

    it('nobody else is squeezed: a board of loose cards only is laid out as any other', () => {
      const plain = [card('a', 6, 1), card('b', 6, 1), card('c', 4, 1), card('d', 4, 1)];
      expect(spans(plain.map((c) => loose(c.id, c.w)))).toEqual(spans(plain));
    });

    it('a card that needs a half stays a half, and two chosen ones close up as before', () => {
      expect(layoutBoard([card('mine', 9, 1), { id: 'b', w: 6, h: 1, loose: true, min: 6 }, loose('c', 6)], 12).get('b')!.span).toBeGreaterThanOrEqual(6);
      expect(spans([card('a', 9, 1), card('b', 9, 1)])).toEqual([12, 12]);
    });

    it('a last line of chosen ones only ends where they do; a full line before it stays full', () => {
      const chosen = (id: string, w: number) => ({ ...card(id, w, 1), loose: false });
      for (const w of [3, 6, 9]) expect(layoutBoard([chosen('mine', w)], 12).get('mine')!.span).toBe(w);
      expect(spans([chosen('a', 9), chosen('b', 9)])).toEqual([12, 9]);
      // Three halves: two share a line, the third stands alone and stays a half, whoever was pulled last.
      expect(spans([chosen('a', 6), chosen('b', 6), chosen('c', 6)])).toEqual([6, 6, 6]);
      expect(spans([loose('a', 6), loose('b', 6), chosen('mine', 9)])).toEqual([6, 6, 9]);
    });
  });
});
