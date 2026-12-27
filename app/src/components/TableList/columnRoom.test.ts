import { describe, expect, it } from 'vitest';

import { COMES_BACK, decideRoom, roomOf, withoutRoom, type RoomColumn, type RoomFacts, type RoomState } from './columnRoom';

const NONE = new Set<string>();
const col = (key: string, needs: number, pinned = false, kept = false): RoomColumn => ({ key, needs, pinned, kept });

/** The same lists at every run. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a * 1664525 + 1013904223) % 4294967296;
    return a / 4294967296;
  };
}

describe('which columns have room', () => {
  const list = [col('name', 200, true), col('category', 100), col('unit', 60), col('stock', 80, true), col('turnover', 120)];

  it('the pinned ones stand, the others from the first on, also where one stands after a pinned one', () => {
    expect(withoutRoom(list, 40, 600, NONE)).toEqual([]);
    expect(withoutRoom(list, 40, 599, NONE)).toEqual(['turnover']);
    expect(withoutRoom(list, 40, 479, NONE)).toEqual(['unit', 'turnover']);
    expect(withoutRoom(list, 40, 300, NONE)).toEqual(['category', 'unit', 'turnover']);
    expect(roomOf(list, 40)).toEqual({ asks: 600, least: 320 });
  });

  it('the first that does not fit ends it: a narrower one behind it does not jump the queue', () => {
    expect(withoutRoom([col('name', 200, true), col('wide', 300), col('small', 40)], 0, 300, NONE)).toEqual(['wide', 'small']);
  });

  it('one that is kept counts first, and not in what the list needs at least', () => {
    const kept = list.map((c) => (c.key === 'turnover' ? { ...c, kept: true } : c));
    expect(withoutRoom(kept, 40, 599, NONE)).toEqual(['unit']);
    expect(withoutRoom(kept, 40, 100, NONE)).toEqual(['category', 'unit']);
    expect(roomOf(kept, 40).least).toBe(320);
  });

  it('a column comes back only with some room to spare', () => {
    const out = new Set(['turnover']);
    expect(withoutRoom(list, 40, 600 + COMES_BACK - 1, out)).toEqual(['turnover']);
    expect(withoutRoom(list, 40, 600 + COMES_BACK, out)).toEqual([]);
  });

  it('200 lists at every width: pinned never out, no gap in the order, wider never takes one away, one leave and one return each', () => {
    const next = random(7);
    for (let n = 0; n < 200; n += 1) {
      const columns = Array.from({ length: 2 + Math.floor(next() * 10) }, (_, i) => col(`c${i}`, 40 + Math.floor(next() * 300), i === 0 || next() < 0.3, next() < 0.1));
      const rest = Math.floor(next() * 80);
      const { asks, least } = roomOf(columns, rest);
      const free = columns.filter((c) => !c.pinned && c.kept !== true).map((c) => c.key);
      let before: string[] | null = null;
      let held: ReadonlySet<string> = NONE;
      const moves = new Map<string, number>();
      const step = (width: number) => {
        const now = new Set(withoutRoom(columns, rest, width, held));
        for (const key of free) if (now.has(key) !== held.has(key)) moves.set(key, (moves.get(key) ?? 0) + 1);
        held = now;
      };
      for (let width = 200; width <= 2000; width += 1) {
        const out = withoutRoom(columns, rest, width, NONE);
        expect(out).toEqual(free.slice(free.length - out.length));
        if (before !== null) expect(out.length).toBeLessThanOrEqual(before.length);
        if (width >= asks) expect(out).toEqual([]);
        before = out;
      }
      expect(least).toBeLessThanOrEqual(asks);
      for (let width = 5000; width >= 200; width -= 1) step(width);
      for (let width = 200; width <= 5000; width += 1) step(width);
      for (const key of free) expect(moves.get(key) ?? 0, key).toBeLessThanOrEqual(2);
      expect(held.size).toBe(0);
    }
  });
});

describe('R5: the hand decides, not a memory', () => {
  it('a walk of 2000 steps over 20 lists: hand off, it is what a fresh start draws, but for the 20 px; hand on, nothing kept leaves', () => {
    const next = random(11);
    const some = (keys: readonly string[], share: number) => new Set(keys.filter(() => next() < share));
    let differs = 0;
    for (let n = 0; n < 20; n += 1) {
      const columns = Array.from({ length: 3 + Math.floor(next() * 8) }, (_, i) => col(`c${i}`, 40 + Math.floor(next() * 200), i === 0 || next() < 0.3));
      const keys = columns.map((c) => c.key);
      let now: RoomFacts = { view: 'a', columns, rest: 40, room: 700, lines: false, kept: NONE, hand: false };
      let state: RoomState | null = null;
      for (let i = 0; i < 100; i += 1) {
        const before = state;
        const kind = Math.floor(next() * 8);
        if (kind <= 1) now = { ...now, kept: some(keys, kind * 0.3) };
        else if (kind === 2) now = { ...now, hand: !now.hand };
        else if (kind === 3) now = { ...now, room: 200 + Math.floor(next() * 1200) };
        else if (kind === 4) now = { ...now, view: next() < 0.5 ? 'a' : 'b', kept: some(keys, 0.2) };
        else if (kind === 5) now = { ...now, columns: now.columns.map((c) => ({ ...c, needs: Math.max(40, c.needs + Math.floor(next() * 21) - 10) })) };
        else if (kind === 6) now = { ...now, lines: !now.lines && next() < 0.3 };
        // «Immer alle»: nothing is remembered.
        else state = null;
        const same = state?.view === now.view ? state : null;
        state = decideRoom(state, now);
        expect(decideRoom(state, now).out).toBe(state.out);
        for (const key of now.kept) expect(state.out.has(key)).toBe(false);
        const fresh = decideRoom(null, now).out;
        if (!now.hand) {
          // One by one from the last: whatever is out beyond a fresh start lacks less than the 20 px.
          expect(state.held.size).toBe(0);
          for (const key of fresh) expect(state.out.has(key)).toBe(true);
          if (state.out.size > fresh.size) {
            differs += 1;
            expect(decideRoom(state, { ...now, room: now.room + COMES_BACK * columns.length }).out.size).toBeLessThanOrEqual(fresh.size);
          }
          if (same === null) expect([...state.out]).toEqual([...fresh]);
        } else if (same !== null) for (const key of [...same.kept, ...same.held]) expect(state.out.has(key)).toBe(false);
        expect(before === null || state.out !== before.out || state.out.size === before.out.size).toBe(true);
      }
    }
    // The 20 px did come up, so the comparison is not empty.
    expect(differs).toBeGreaterThan(0);
  });
});
