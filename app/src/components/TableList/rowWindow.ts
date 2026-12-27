/**
 * A LONG LIST DRAWS THE ROWS ON SCREEN (D311). Measured on 22.12.2026 with 5'000 rows: the sort itself takes some 20 ms,
 * drawing every row again two seconds, and scrolling them stutters. So from `WINDOW_FROM` rows on, the table draws the rows
 * on screen and a screenful to either side; empty space of the same height stands for the others. Shorter lists are drawn
 * whole, as before. `tables.long_lists = all` draws every row of every list.
 *
 * ONLY WHERE THE ROWS HAVE ONE HEIGHT (critic 23.12.2026). The height of a row that was never drawn is the height of the others,
 * or nobody knows where a row stands. So a list whose cells are short of room (their texts may wrap), or in which one row was
 * seen higher than another, draws every row, as a shorter list does, until it loads other rows. Heads of groups have a height
 * of their own, and a row that is open below itself is always drawn and measured.
 *
 * WHAT STAYS WHOLE. The sort, the filter, the count, the total, the ticks and every export work on the list's rows, never
 * on what is drawn. A row in use is always drawn, wherever the person scrolls: the focused one, one that is open below
 * itself, the current one of a page. The table tells a screen reader how many rows there are and which one each is.
 * Printing, find in page (Ctrl+F, Cmd+F) and select all (Ctrl+A) draw every row first; the next sort or filter goes back.
 *
 * WHAT IS LOST. A find or a print started from the browser's own menu: a print still gets every row (`beforeprint`), a find
 * only sees the rows drawn. From `WINDOW_FROM` rows on, and not with `tables.long_lists = all`.
 *
 * WIDTHS. A column is as wide as its longest entry, drawn or not: the widest rows of each column (`widestRows`) are drawn
 * once, measured and taken away before anything shows (`useListWidths`), so nothing moves on a scroll.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';

import type { HeaderValue } from '../../lib/headerQuery';
import { inkOf } from '../columnKind';
import { scrollerOf } from '../measureStill';

/** From this many rows on a list draws the rows on screen only. */
export const WINDOW_FROM = 300;
/** At least this many rows are drawn beyond each edge of the screen. */
const BEYOND_MIN = 16;
/** A body row's height until one is measured (`--t-row-h` and its line). */
const ROW_GUESS = 37;
/** Rows this far apart in height are not of one height, in px (a border more or less is). */
const SAME = 1.5;
/** A height once read holds until the rows are this much higher or lower, in px: a row is never of the same fraction twice. */
const MOVED = 0.5;
/** The rows' own part: the fixed lines of a statement stand in parts of their own around it. */
const bodyOf = (table: HTMLTableElement | null): HTMLTableSectionElement | undefined => Array.from(table?.tBodies ?? []).find((body) => body.dataset.fixed === undefined);
/** So many drawings in a row may follow from one event; one more, and every row is drawn. */
const TURNS = 6;
/** Rows drawn once per column to find its width. */
const WIDEST = 6;

/** Rows `from` to `to` (exclusive) that are drawn, after `before` px of rows that are not. */
export interface RowSegment {
  from: number;
  to: number;
  before: number;
}

/** Where each row starts: `offsets[i]` is the height of the rows before row i, the last entry the height of all. */
export function rowOffsets(count: number, heightOf: (index: number) => number): Float64Array {
  const out = new Float64Array(count + 1);
  for (let i = 0; i < count; i += 1) out[i + 1] = (out[i] as number) + heightOf(i);
  return out;
}

/** The row at a height. */
export function rowAt(offsets: Float64Array, y: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((offsets[mid] as number) <= y) lo = mid;
    else hi = mid - 1;
  }
  return Math.max(0, lo);
}

/** The drawn rows, the pinned ones among them, with the space between them; `after` is the space below the last. */
export function segmentsOf(offsets: Float64Array, from: number, to: number, pinned: readonly number[]): { segments: RowSegment[]; after: number } {
  const count = offsets.length - 1;
  const a = Math.max(0, Math.min(from, count));
  const b = Math.max(a, Math.min(to, count));
  const parts: [number, number][] = [...pinned.filter((i) => i >= 0 && i < count && (i < a || i >= b)).map((i): [number, number] => [i, i + 1]), ...(b > a ? [[a, b] as [number, number]] : [])].sort((x, y) => x[0] - y[0]);
  const segments: RowSegment[] = [];
  let at = 0;
  for (const [start, end] of parts) {
    const last = segments[segments.length - 1];
    if (start < at) continue;
    if (last !== undefined && start === at) last.to = end;
    else segments.push({ from: start, to: end, before: (offsets[start] as number) - (offsets[at] as number) });
    at = end;
  }
  return { segments, after: (offsets[count] as number) - (offsets[at] as number) };
}

/** What a value reads as, near enough to compare how much room two of them take. */
function textOf(value: HeaderValue): string {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if ('minor' in value) return `${value.minor}${value.currency}`;
  if ('number' in value) return `${value.number} ${value.name}`;
  return value.join(', ');
}

/**
 * The rows with the widest entries of each column: drawn once, they give the column its width. The number of characters
 * finds the few that can be the widest, their ink says which are: «400» is wider than «111», and a column one pixel short
 * would wrap or cut a name beside free room.
 */
export function widestRows<Row>(rows: readonly Row[], values: readonly ((row: Row) => HeaderValue)[], each: number = WIDEST, ink: (text: string) => number = inkOf()): Row[] {
  const out = new Set<Row>();
  for (const value of values) {
    const texts = rows.map((row) => textOf(value(row)));
    const least = (texts.map((text) => text.length).sort((x, y) => y - x)[Math.min(each, texts.length) - 1] ?? 0) * 0.9;
    const wide = texts.flatMap((text, i) => (text.length > 0 && text.length >= least ? [{ i, size: ink(text) }] : []));
    wide.sort((x, y) => y.size - x.size);
    for (const { i } of wide.slice(0, each)) out.add(rows[i] as Row);
  }
  return [...out];
}

export interface RowWindowInput {
  /** The list is long, and the person draws long lists by what is on screen. */
  on: boolean;
  /** Every line of the body in its order: a group's head or a row (`keyOf` is stable per line). */
  keys: readonly string[];
  /** Lines that are always drawn. */
  pinned: readonly string[];
  tableRef: RefObject<HTMLTableElement | null>;
  /** The columns are being measured: this drawing shows nothing yet. */
  measuring: boolean;
  /** The rows as loaded: a list that draws every row does so until they are others. */
  source: unknown;
  /** A cell is short of room: rows may be of several heights. */
  wraps: boolean;
  /** The list is narrower than it will be in a moment (the menu slides): heights seen now say nothing. */
  arriving?: () => boolean;
}

export interface RowWindow {
  /** False: every row is drawn. */
  on: boolean;
  segments: readonly RowSegment[];
  after: number;
  /** The widest rows are drawn too, to be measured. */
  probing: boolean;
  /** Runs a measurement with the widest rows drawn (a double click that fits a column). */
  measured: <T>(read: () => T) => T;
  /** Where a line starts in the body, drawn or not (`useKeptPlace`); null: no such line. */
  topOf: (line: string) => number | null;
}

/** The line a node belongs to. */
const lineOf = (node: EventTarget | null): string | null => (node instanceof Element ? (node.closest('[data-line]')?.getAttribute('data-line') ?? null) : null);

export function useRowWindow({ on, keys, pinned, tableRef, measuring, source, wraps, arriving }: RowWindowInput): RowWindow {
  /** The one height of the rows, the one of the heads, and the rows that are open below themselves. */
  const size = useRef<{ row: number; head: number; open: Map<string, number> }>({ row: ROW_GUESS, head: ROW_GUESS, open: new Map() });
  /** The heights in `size` were read from rows, not guessed. */
  const read = useRef({ row: false, head: false });
  const [, setTurn] = useState(0);
  /** Drawings of this effect's own since the last event from outside. */
  const turns = useRef(0);
  /** The loaded rows that turned out to have several heights. */
  const [uneven, setUneven] = useState<{ source: unknown } | null>(null);
  const [range, setRange] = useState<{ from: number; to: number }>({ from: 0, to: 60 });
  const [focused, setFocused] = useState<string | null>(null);
  /** Printing, or a find in the page: every row is drawn until the rows change. */
  const [whole, setWhole] = useState<readonly string[] | null>(null);
  const [probing, setProbing] = useState(false);
  const active = on && whole !== keys && !wraps && (uneven === null || uneven.source !== source);

  const indexOf = useMemo(() => new Map(on ? keys.map((key, i) => [key, i]) : []), [on, keys]);
  const offsets = rowOffsets(active ? keys.length : 0, (i) => size.current.open.get(keys[i] as string) ?? ((keys[i] as string).startsWith('g:') ? size.current.head : size.current.row));
  const pins = active ? [...pinned, ...(focused === null ? [] : [focused])].flatMap((key) => (indexOf.has(key) ? [indexOf.get(key) as number] : [])) : [];
  const { segments, after } = segmentsOf(offsets, range.from, range.to, pins);

  const latest = useRef({ offsets, range, indexOf });
  latest.current = { offsets, range, indexOf };
  const topOf = useCallback((line: string): number | null => {
    const index = latest.current.indexOf.get(line);
    return index === undefined ? null : (latest.current.offsets[index] ?? null);
  }, []);
  /** The rows the screen needs, when the drawn ones do not cover it. */
  const wanted = useCallback((): { from: number; to: number } | null => {
    const body = bodyOf(tableRef.current);
    if (body === undefined) return null;
    const { offsets: at, range: now } = latest.current;
    const count = at.length - 1;
    if (count <= 0) return null;
    const scroller = scrollerOf(body);
    const port = scroller?.getBoundingClientRect();
    const top = (port?.top ?? 0) - body.getBoundingClientRect().top;
    const height = port?.height || window.innerHeight;
    const first = rowAt(at, Math.max(0, top));
    const last = rowAt(at, Math.max(0, top + height));
    const beyond = Math.max(BEYOND_MIN, last - first + 1);
    const near = Math.ceil(beyond / 3);
    if (now.from <= Math.max(0, first - near) && Math.min(now.to, count) >= Math.min(count, last + 1 + near) && now.to - now.from < (last - first + 1) + 4 * beyond) return null;
    return { from: Math.max(0, first - beyond), to: Math.min(count, last + 1 + beyond) };
  }, [tableRef]);

  // After every drawing: the heights the rows really have, and whether the screen is covered.
  useLayoutEffect(() => {
    const table = tableRef.current;
    if (table === null) return;
    // Once the rows wrapped, the list stays whole: a page that gets wider and narrower does not swing between the two.
    if (on && wraps && !measuring && uneven?.source !== source) setUneven({ source });
    if (!active || measuring || probing || arriving?.() === true) return;
    const body = bodyOf(table);
    if (body === undefined) return;
    const now = { row: 0, head: 0, open: new Map<string, number>() };
    const parts = new Map<string, number[]>();
    for (const tr of Array.from(body.rows)) {
      const key = tr.dataset.line;
      if (key !== undefined) parts.set(key, [...(parts.get(key) ?? []), tr.getBoundingClientRect().height]);
    }
    let same = true;
    // The mean of the drawn rows: their fractions differ, and 5'000 times a tenth of a pixel is a screen.
    const seen = { row: { sum: 0, n: 0 }, head: { sum: 0, n: 0 } };
    for (const [key, heights] of parts) {
      const kind = key.startsWith('g:') ? 'head' : 'row';
      const [own = 0, ...below] = heights;
      if (own <= 0) continue;
      if (now[kind] === 0) now[kind] = own;
      else if (Math.abs(now[kind] - own) >= SAME) same = false;
      seen[kind].sum += own;
      seen[kind].n += 1;
      if (below.length > 0) now.open.set(key, heights.reduce((sum, h) => sum + h, 0));
    }
    // jsdom lays nothing out.
    if (now.row === 0 && now.head === 0) return;
    const before = size.current;
    const settled = (kind: 'row' | 'head'): number => {
      const { sum, n } = seen[kind];
      if (n === 0 || (read.current[kind] && Math.abs(sum / n - before[kind]) < MOVED)) return before[kind];
      read.current[kind] = true;
      return sum / n;
    };
    const known = { row: settled('row'), head: settled('head'), open: now.open };
    const changed = known.row !== before.row || known.head !== before.head || known.open.size !== before.open.size || [...known.open].some(([key, h]) => Math.abs((before.open.get(key) ?? 0) - h) >= 0.5);
    // Two heights, or a drawing that brings about the next without an end: every row is drawn.
    if (!same || turns.current > TURNS) {
      setUneven({ source });
      return;
    }
    size.current = known;
    const next = wanted();
    if (next === null && !changed) {
      turns.current = 0;
      return;
    }
    turns.current += 1;
    // The heights as they are: the list is as tall as its rows before anybody drags to its end.
    if (changed) setTurn((n) => n + 1);
    if (next !== null) setRange(next);
  });

  useEffect(() => {
    if (!active) return undefined;
    // The table is read when something happens, never when this starts: the rows are here while the loading shape still
    // stands in for the table, and a table can come and go under a list that stays.
    // Before the frame is painted, so no empty band shows where the rows come.
    const follow = (event?: Event) => {
      if (event?.target instanceof Element && !event.target.contains(tableRef.current)) return;
      const next = wanted();
      if (next !== null) flushSync(() => setRange(next));
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Node && tableRef.current?.contains(event.target) === true) setFocused(lineOf(event.target));
    };
    document.addEventListener('scroll', follow, { capture: true, passive: true });
    window.addEventListener('resize', follow);
    document.addEventListener('focusin', onFocus);
    return () => {
      document.removeEventListener('scroll', follow, { capture: true });
      window.removeEventListener('resize', follow);
      document.removeEventListener('focusin', onFocus);
    };
  }, [active, tableRef, wanted]);

  // Print, find in page, select all: every row.
  useEffect(() => {
    if (!on) return undefined;
    const drawAll = () => flushSync(() => setWhole(keys));
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      const typing = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]') !== null;
      if (key === 'f' || (key === 'a' && !typing)) drawAll();
    };
    const back = () => setWhole(null);
    window.addEventListener('beforeprint', drawAll);
    window.addEventListener('afterprint', back);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('beforeprint', drawAll);
      window.removeEventListener('afterprint', back);
      window.removeEventListener('keydown', onKey);
    };
  }, [on, keys]);

  const measured = useCallback(
    <T,>(read: () => T): T => {
      if (!active) return read();
      flushSync(() => setProbing(true));
      const out = read();
      flushSync(() => setProbing(false));
      return out;
    },
    [active],
  );

  return { on: active, segments, after, probing: active && probing, measured, topOf };
}
