/**
 * WHERE THE BOXES OF A WORKSPACE STAND (D324): twelve columns, rows of 8 px with a gap of 16 px, as on the approved item page.
 *
 *  - A box that is moved or pulled keeps its place, what it lands on goes below it, everything else rises and moves left
 *    into free room, so the board never keeps a hole.
 *  - A box nobody pulled (`auto`) takes the room beside it and, for a short stretch, under it; a pulled one never does.
 *  - Six columns and one are derived from the stored twelve in reading order. They are never stored.
 *
 * PURE: no DOM and no change to what it is given, so the shapes are tested as numbers.
 */

export interface Box {
  id: string;
  /** From 0, in columns and in rows. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** How much the box shows, from 1 to its `levels`. */
  lv: number;
  /** Nobody pulled it: it may take free room. */
  auto: boolean;
  off: boolean;
}

/** A box as the page starts with it. */
export interface BoxStart {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  lv?: number;
  /** How many steps of content it has (1 when it always shows the same). */
  levels?: number;
}

export type Columns = 12 | 6 | 1;

export const ROW = 8;
export const GAP = 16;
export const MIN_W = 2;
export const MIN_ROWS = 4;
/** No stored number may run away: a board this long holds hundreds of boxes. */
const MAX_ROWS = 2000;

const clamp = (v: number, least: number, most: number): number => Math.max(least, Math.min(most, v));

export const columnsAt = (width: number): Columns => (width >= 900 ? 12 : width >= 560 ? 6 : 1);
/** The rows a height in px needs. */
export const rowsFor = (px: number): number => Math.max(MIN_ROWS, Math.ceil((px + GAP) / (ROW + GAP)));

export const reading = (a: Pick<Box, 'x' | 'y'>, b: Pick<Box, 'x' | 'y'>): number => a.y - b.y || a.x - b.x;
const meets = (a: Box, b: Box): boolean => a !== b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const sharesRow = (a: Box, b: Box): boolean => a.y < b.y + b.h && b.y < a.y + a.h;
const sharesColumn = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w;

/** The board after a change: nothing overlaps, no hole stays. `held` is the box in the hand; it stands where it is. */
export function settle(boxes: readonly Box[], held?: string): Box[] {
  const all = boxes.map((b) => ({ ...b }));
  const shown = all.filter((b) => !b.off);
  const fixed = shown.find((b) => b.id === held);
  const placed: Box[] = fixed === undefined ? [] : [fixed];
  for (const b of shown.filter((x) => x !== fixed).sort(reading)) {
    for (let hit = placed.find((p) => meets(b, p)); hit !== undefined; hit = placed.find((p) => meets(b, p))) b.y = hit.y + hit.h;
    placed.push(b);
  }
  const free = (b: Box): boolean => !placed.some((p) => meets(b, p));
  /** Every box one way as far as it can go, the first ones first. */
  const slide = (axis: 'x' | 'y'): boolean => {
    let went = false;
    for (const b of [...placed].sort(reading)) {
      if (b === fixed) continue;
      while (b[axis] > 0) {
        b[axis] -= 1;
        if (!free(b)) {
          b[axis] += 1;
          break;
        }
        went = true;
      }
    }
    return went;
  };
  slide('y');
  for (let n = 0; n < 4 && slide('x'); n += 1) slide('y');
  return all;
}

/** One step by keyboard: past the nearest box on that side. Where none stands, nothing moves. */
export function past(boxes: readonly Box[], id: string, dx: -1 | 0 | 1, dy: -1 | 0 | 1): Box[] {
  const all = boxes.map((b) => ({ ...b }));
  const me = all.find((b) => b.id === id);
  if (me === undefined || me.off) return all;
  const others = all.filter((b) => b !== me && !b.off);
  if (dy !== 0) {
    const column = others.filter((b) => sharesColumn(me, b));
    const next = dy > 0 ? column.filter((b) => b.y >= me.y + me.h).sort((a, b) => a.y - b.y)[0] : column.filter((b) => b.y + b.h <= me.y).sort((a, b) => b.y - a.y)[0];
    if (next === undefined) return all;
    if (dy < 0) {
      me.y = next.y;
      return settle(settle(all, id));
    }
    me.y = next.y + next.h;
    return settle(all);
  }
  const line = others.filter((b) => sharesRow(me, b));
  const next = dx > 0 ? line.filter((b) => b.x >= me.x + me.w).sort((a, b) => a.x - b.x)[0] : line.filter((b) => b.x + b.w <= me.x).sort((a, b) => b.x - a.x)[0];
  if (next === undefined) return all;
  if (dx > 0) {
    const from = me.x;
    me.x = clamp(next.x + next.w - me.w, 0, 12 - me.w);
    next.x = from;
  } else {
    me.x = next.x;
    next.x = clamp(me.x + me.w, 0, 12 - next.w);
  }
  // Side by side at the height of the higher one, so the two trade places instead of one falling below.
  me.y = next.y = Math.min(me.y, next.y);
  return settle(settle(all, id));
}

/** Dropped beside another box where the board is narrow: before it or after it in reading order. */
export function besides(boxes: readonly Box[], id: string, to: { id: string; after: boolean }): Box[] {
  const target = boxes.find((b) => b.id === to.id);
  if (target === undefined || to.id === id) return [...boxes];
  const next = boxes.map((b) => (b.id === id ? { ...b, x: Math.min(target.x, 12 - b.w), y: to.after ? target.y + target.h : target.y } : b));
  return settle(settle(next, id));
}

/**
 * Boxes that stand side by side end on one line when little is missing: one nobody pulled grows down to the box under it or
 * to the foot of the board, by two fifths of its own height at most. More would be a box that is mostly empty.
 */
function evenFeet(boxes: readonly Box[]): Box[] {
  const foot = Math.max(0, ...boxes.map((b) => b.y + b.h));
  return boxes.map((b) => {
    if (!b.auto) return b;
    const under = boxes.filter((q) => q !== b && q.y >= b.y + b.h && sharesColumn(b, q)).map((q) => q.y);
    const more = (under.length > 0 ? Math.min(...under) : foot) - (b.y + b.h);
    return more > 0 && more <= Math.floor(b.h * 0.4) ? { ...b, h: b.h + more } : b;
  });
}

/** The board as it is drawn on twelve columns: the free room given to the boxes nobody pulled. */
export function fillRoom(boxes: readonly Box[]): Box[] {
  const out = boxes.filter((b) => !b.off).map((b) => ({ ...b }));
  for (const b of [...out].sort(reading)) {
    if (!b.auto) continue;
    const right = out.filter((q) => q !== b && q.x >= b.x + b.w && sharesRow(b, q)).map((q) => q.x);
    b.w = Math.max(b.w, Math.min(12, ...right) - b.x);
  }
  return evenFeet(out);
}

/** Each at the first place that is free, in the order given. */
function firstFit(boxes: readonly Box[], columns: 6 | 1, widthOf: (b: Box) => number): Box[] {
  const out: Box[] = [];
  for (const b of boxes) {
    const w = widthOf(b);
    let spot: Box | undefined;
    for (let y = 0; spot === undefined; y += 1)
      for (let x = 0; x + w <= columns && spot === undefined; x += w) {
        const here = { ...b, x, y, w };
        if (!out.some((p) => meets(here, p))) spot = here;
      }
    out.push(spot);
  }
  return out;
}

/** How much of six columns stands empty above the foot of the board. */
const empty = (boxes: readonly Box[]): number => 6 * Math.max(0, ...boxes.map((b) => b.y + b.h)) - boxes.reduce((sum, b) => sum + b.w * b.h, 0);

/**
 * Six columns or one, in reading order. On six a box from seven columns on takes the whole width, any other a half; a half
 * that would stand beside nothing takes the whole width too, unless someone pulled it.
 */
export function narrowed(boxes: readonly Box[], columns: 6 | 1): Box[] {
  const shown = boxes.filter((b) => !b.off).sort(reading);
  if (columns === 1) return firstFit(shown, 1, () => 1);
  const whole = new Set(shown.filter((b) => b.w >= 7).map((b) => b.id));
  const lay = (ids: ReadonlySet<string>): Box[] => evenFeet(firstFit(shown, 6, (b) => (ids.has(b.id) ? 6 : 3)));
  let now = lay(whole);
  for (;;) {
    // The one that closes most of what is empty; less than half of its own size is no hole but an uneven foot.
    const best = shown
      .filter((b) => b.auto && !whole.has(b.id))
      .map((b) => ({ id: b.id, next: lay(new Set([...whole, b.id])), least: b.h * 1.5 }))
      .map((c) => ({ ...c, gain: empty(now) - empty(c.next) }))
      .filter((c) => c.gain >= c.least)
      // As good as each other: the last one read, so what stands above keeps its place.
      .reduce<{ id: string; next: Box[]; gain: number } | undefined>((top, c) => (top === undefined || c.gain >= top.gain ? c : top), undefined);
    if (best === undefined) return now;
    whole.add(best.id);
    now = best.next;
  }
}

/**
 * Six columns for a page whose boxes answer one question after the other: a half always stands on the same side, whatever the
 * boxes hold (the first left, the second right, and so on), each under the one above it on its side.
 */
export function fixedSides(boxes: readonly Box[]): Box[] {
  const foot = [0, 0];
  let n = 0;
  return boxes.filter((b) => !b.off).sort(reading).map((b) => {
    if (b.w >= 7) {
      const y = Math.max(...foot);
      foot.fill(y + b.h);
      n = 0;
      return { ...b, x: 0, y, w: 6 };
    }
    const side = n % 2;
    n += 1;
    const y = foot[side]!;
    foot[side] = y + b.h;
    return { ...b, x: side * 3, y, w: 3 };
  });
}

/** A box as it is stored: a short row, so eight views fit in one preference. */
export type PackedBox = readonly [id: string, x: number, y: number, w: number, h: number, lv: number, flags: number];
export const packed = (b: Box): PackedBox => [b.id, b.x, b.y, b.w, b.h, b.lv, (b.auto ? 1 : 0) | (b.off ? 2 : 0)];

export const startBox = (s: BoxStart): Box => ({ id: s.id, x: s.x, y: s.y, w: s.w, h: s.h, lv: s.lv ?? 1, auto: true, off: false });

/** The stored boxes, checked against the page's own: an unknown one is dropped, a missing or damaged one is at its start. */
export function boxesOf(stored: unknown, start: readonly BoxStart[]): Box[] {
  const rows = Array.isArray(stored) ? (stored as unknown[]).filter((r): r is unknown[] => Array.isArray(r)) : [];
  return start.map((s) => {
    const row = rows.find((r) => r[0] === s.id);
    const n = row?.slice(1, 7);
    if (n === undefined || n.length < 6 || !n.every((v): v is number => typeof v === 'number' && Number.isInteger(v))) return startBox(s);
    const [x, y, w, h, lv, flags] = n as [number, number, number, number, number, number];
    const wide = clamp(w, MIN_W, 12);
    return { id: s.id, x: clamp(x, 0, 12 - wide), y: clamp(y, 0, MAX_ROWS), w: wide, h: clamp(h, MIN_ROWS, MAX_ROWS), lv: clamp(lv, 1, s.levels ?? 1), auto: (flags & 1) === 1, off: (flags & 2) === 2 };
  });
}
