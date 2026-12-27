/**
 * HOW WIDE A LIST'S COLUMNS ARE (D311, and the owner's rules of 21.11.2026): every column as wide as its content, the spare
 * room at the end of the row, nothing cut while the row has room, and nothing moves on a scroll, a sort or a filter.
 *
 *  - The widths are measured once for the rows and the columns the list has (`natural`), over every row it loaded, then held
 *    with a fixed table layout. A sort or a scroll measures nothing, and a filter moves no column while there is no spare room.
 *  - Room left over goes to the last cell of the row, which holds the row's own menu or nothing (`tables.spare_width = name`
 *    gives it to the column that names the row instead). That cell keeps no room of its own beyond the head's one tool, so a
 *    name is never cut beside an empty strip.
 *  - A column that is filtered takes of the spare room what the words of its filter need beside its name (`HELD_BY_FILTER` at
 *    the most), and gives it back with the filter. Without spare room its head cuts them, as before.
 *  - Too little room: first the air gives way, as much as is missing and no more: the room a head keeps free for the sort
 *    arrow, and the sides of the cells, the one with the ticks too, down to the 8 px of the compact density
 *    (`--data-table-air`, 1 to 0). So no name wraps
 *    and no text is cut beside a column that is wider than its head and its content. Then the long texts give what is missing, down to `LONG_TEXT`, then the elastic column (the one that names the row, or the
 *    page's `fill`) gives way down to `ELASTIC_MIN`, on more lines before it is cut (`tables.name_lines`).
 *  - In a list whose columns may leave (`leaving`, «The size decides»), those without room leave before the row takes two lines or
 *    scrolls (`columnRoom.ts`). It is decided from the widths of ALL columns chosen, read once, before any width is held; the columns
 *    drawn then hold as above.
 *  - Still too little: the table scrolls inside its frame. In every other list no column leaves the row by itself. A column of figures the
 *    edge of the frame would cut through («20.95» reads «20.9») comes whole into sight where the columns of words can give the
 *    rest of it, down to their heads (`clearOfEdge`).
 *  - A width the person dragged always holds. So a drag moves the edge under the pointer: the right edge of a column, or the
 *    left edge of one that stands after the elastic column while that one has room to give (`startAfter`, `room`).
 *
 * What the row no longer has room for after a drag is settled when the edge is let go.
 *
 * Written on the head cells directly: a table is not drawn twice for it. jsdom lays nothing out and measures 0: nothing is
 * held there.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { flushSync } from 'react-dom';

import { isWhole, kindOf, readFacts } from '../columnKind';
import { measureStill } from '../measureStill';
import { decideRoom, roomOf, type RoomColumn, type RoomState } from './columnRoom';
import { handOn, onHand, typingIn, type Typing } from './headHand';
import type { AskRoom } from './listForm';

/** The most a text column takes while the row has too little room, in px (some 40 characters). */
export const LONG_TEXT = 320;
/** The least the elastic column takes: 16 characters and the cell's padding. */
const ELASTIC_MIN = 160;
/** How much air the cells and heads of a table have (`DataTable.css`). */
export const AIR = '--data-table-air';
/** The least another text keeps, in px. */
const OTHER_MIN = 112;
/** The least a column of words keeps beside a figure the edge would cut, in px; never less than its head. */
const WORDS_LEAST = 80;
/** What a list asks for its elastic column before it says that it lacks room, in px. */
const ELASTIC_ASKS = 200;
/** The most a column grows for the words of its filter, in px. */
export const HELD_BY_FILTER = 240;

export interface ListColumnWidth {
  key: string;
  numeric: boolean;
  /** The width the person dragged it to. */
  sized: number | undefined;
  /** A number, a date, a document number, a state: never cut. */
  whole?: boolean;
  /** What it asks for without its air; undefined: it has none to give. */
  bare?: number;
}

export interface ListColumnInput {
  key: string;
  numeric: boolean;
  control: boolean;
  /** Its head is not shown: an act or a mark, unless its cells say something. */
  headless?: boolean;
  sized: number | undefined;
}

export interface ListWidthsInput {
  /** Null: a table that is no list. */
  tableRef: RefObject<HTMLTableElement | null> | null;
  frameRef: RefObject<HTMLElement | null>;
  columns: readonly ListColumnInput[];
  /** The column that gives way when there is too little room. */
  elastic: string | undefined;
  /** Where spare room goes. */
  spare: 'end' | 'name';
  /** Its cells may give their air. Not in a `NarrowList`, which says itself how close they stand. */
  airy?: boolean;
  /** The rows as loaded: other rows are measured again. */
  source: unknown;
  /** The columns' keys and what draws them: other columns are measured again. */
  layout: unknown;
  /** Told what the list asks for so that nothing in it is cut, at every look; answers the room it will have (`lib/pageRoom.ts`). */
  onAsks?: AskRoom;
  /** Columns may leave for want of room. Undefined: none ever does. */
  leaving?: Leaving | undefined;
}

export interface Leaving {
  /** The columns that never leave. */
  pinned: ReadonlySet<string>;
  /** Those of them that may stand below the name. */
  under: ReadonlySet<string>;
  /** The view that is open: another one is another table, and nothing stays from the one before. */
  view: string;
  /** The ones that filter, sort or were asked for: they do not leave now. */
  kept: ReadonlySet<string>;
}
const NOBODY: ReadonlySet<string> = new Set();
/** Somebody left a field they typed in. */
const moved = (was: Typing, now: Typing | undefined): boolean => (was.apart && now?.apart !== true) || [...was.columns].some((key) => now?.columns.has(key) !== true);
const ALL_STAND: { out: ReadonlySet<string>; under: ReadonlySet<string> } = { out: NOBODY, under: NOBODY };

export interface Fit {
  /** How much of the air stands: 1 all of it, 0 none. */
  air: number;
  /** What each column asks for with that much air. */
  asks: Map<string, number>;
  /** The width per column; the elastic one and the end take what the browser gives them (`auto`). */
  widths: Map<string, number>;
  /** The elastic column gives way, or takes the spare. */
  tight: boolean;
  /** It has room left to give: the columns after it are dragged at their left edge. */
  gives: boolean;
  /** What the cells that are no column take with that much air. */
  other: number;
  /** The table's least width. */
  min: number;
}

/**
 * What one column asks for so that nothing in it is cut: without its air, a long text and the elastic column at what they may be held to.
 * `capped`: in a list whose columns may leave, a width the person dragged counts with no more than a long text, or than its content where that is wider.
 */
export function needOf(c: ListColumnWidth, natural: ReadonlyMap<string, number>, elastic: string | undefined, capped = false): number {
  const own = natural.get(c.key) ?? 0;
  const bare = c.bare ?? own;
  if (c.sized !== undefined) return capped ? Math.min(c.sized, Math.max(LONG_TEXT, own)) : c.sized;
  return c.key === elastic ? Math.min(bare, ELASTIC_ASKS) : c.numeric || c.whole === true ? bare : Math.min(bare, LONG_TEXT);
}

/** The room in which nothing of a list is cut. */
export function roomAsked(columns: readonly ListColumnWidth[], natural: ReadonlyMap<string, number>, rest: number, elastic: string | undefined, capped = false): number {
  return Math.ceil(columns.reduce((sum, c) => sum + needOf(c, natural, elastic, capped), rest));
}

/** What stands on screen at the press of a drag: who takes the room, and every other column's width. */
export interface Pressed {
  tight: boolean;
  widths: ReadonlyMap<string, number>;
  air: number;
}

/** What each column gets in `room` px. `rest` is what the cells that are no column take (ticks, menus), `restAir`
 *  how much of it is air. */
export function fitColumns(columns: readonly ListColumnWidth[], natural: ReadonlyMap<string, number>, rest: number, room: number, elastic: string | undefined, spare: 'end' | 'name', pressed?: Pressed, restAir = 0): Fit {
  const airOf = (c: ListColumnWidth) => Math.max(0, (natural.get(c.key) ?? 0) - (c.bare ?? natural.get(c.key) ?? 0));
  const allAir = columns.reduce((sum, c) => sum + (c.sized === undefined ? airOf(c) : 0), restAir);
  const over = columns.reduce((sum, c) => sum + (c.sized ?? natural.get(c.key) ?? 0), rest) - room;
  const otherAt = (air: number) => Math.ceil(rest - restAir * (1 - air));
  const askAt = (c: ListColumnWidth, air: number) => Math.ceil((natural.get(c.key) ?? 0) - airOf(c) * (1 - air));
  let air = pressed?.air ?? (allAir === 0 ? 1 : 1 - Math.min(1, Math.max(0, over / allAir)));
  // Every width is rounded up: where the pixels of that do not fit, a little more air gives them, never the words of a column.
  if (pressed === undefined && over > 0 && allAir > 0) while (air > 0 && columns.reduce((sum, c) => sum + (c.sized ?? askAt(c, air)), otherAt(air)) > room) air = Math.max(0, air - 1 / allAir);
  const other = otherAt(air);
  const asks = new Map(columns.map((c) => [c.key, askAt(c, air)]));
  const whole = (c: ListColumnWidth) => c.sized ?? pressed?.widths.get(c.key) ?? asks.get(c.key) ?? 0;
  // Too little room: the long texts give the missing pixels, each its share, and no more than is missing.
  const missing = pressed !== undefined ? 0 : Math.max(0, columns.reduce((sum, c) => sum + whole(c), other) - room);
  const canGive = (c: ListColumnWidth) => (c.sized === undefined && !c.numeric && c.key !== elastic ? Math.max(0, whole(c) - LONG_TEXT) : 0);
  const toGive = columns.reduce((sum, c) => sum + canGive(c), 0);
  const share = toGive === 0 ? 0 : Math.min(1, missing / toGive);
  const widths = new Map(columns.map((c) => [c.key, whole(c) - Math.ceil(canGive(c) * share)]));
  const gives = columns.find((c) => c.key === elastic && c.sized === undefined);
  const sum = [...widths.values()].reduce((a, b) => a + b, other);
  const tight = gives !== undefined && (pressed?.tight ?? (sum > room || spare === 'name'));
  const leastOf = () => {
    const now = [...widths.values()].reduce((a, b) => a + b, other);
    return tight && gives !== undefined ? now - (widths.get(gives.key) as number) + Math.min(ELASTIC_MIN, widths.get(gives.key) as number) : now;
  };
  // The name at its least and still too wide: the other texts give once more, before the table scrolls.
  const still = pressed === undefined && tight ? leastOf() - room : 0;
  if (still > 0) {
    const last = columns.filter((c) => c.sized === undefined && !c.numeric && c.whole !== true && c.key !== elastic);
    const spareOf = (c: ListColumnWidth) => Math.max(0, (widths.get(c.key) as number) - OTHER_MIN);
    const all = last.reduce((a, c) => a + spareOf(c), 0);
    if (all > 0) for (const c of last) widths.set(c.key, (widths.get(c.key) as number) - Math.min(spareOf(c), Math.ceil((spareOf(c) * Math.min(still, all)) / all)));
  }
  const min = leastOf();
  return { widths, asks, air, other, tight, gives: tight && min < room, min };
}

/**
 * What the columns of words give so that no figure is cut through a digit at the edge of the frame. Only where it is enough: a
 * figure that stays cut whatever they give, or stands behind the edge already, is not worth a shorter word.
 * `least` is what a head asks for; `before` what stands before the first column (the ticks).
 */
export function clearOfEdge(columns: readonly ListColumnWidth[], widths: ReadonlyMap<string, number>, least: ReadonlyMap<string, number>, before: number, room: number, elastic: string | undefined): Map<string, number> {
  let left = before;
  for (const [i, c] of columns.entries()) {
    const right = left + (widths.get(c.key) ?? 0);
    if (right > room) {
      const lacks = Math.ceil(right - room);
      const words = columns.slice(0, i).filter((w) => w.sized === undefined && !w.numeric && w.whole !== true && w.key !== elastic);
      const spareOf = (w: ListColumnWidth) => Math.max(0, (widths.get(w.key) ?? 0) - Math.max(WORDS_LEAST, least.get(w.key) ?? 0));
      const all = words.reduce((sum, w) => sum + spareOf(w), 0);
      if (!c.numeric || left >= room || all < lacks) return new Map();
      return new Map(words.map((w) => [w.key, Math.min(spareOf(w), Math.ceil((spareOf(w) * lacks) / all))]));
    }
    left = right;
  }
  return new Map();
}

/** What each filter lacks in its head, out of the room no column asks for: the first ones first. */
export function roomForFilters(lacks: ReadonlyMap<string, number>, free: number): Map<string, number> {
  const given = new Map<string, number>();
  let left = Math.max(0, Math.floor(free));
  for (const [key, lack] of lacks) {
    const more = Math.min(left, HELD_BY_FILTER, Math.max(0, Math.ceil(lack)));
    if (more > 0) given.set(key, more);
    left -= more;
  }
  return given;
}

/** The room the words of a head's filter and its cross want beyond what they have (`HeaderFilter.css`). */
function lackOf(cell: HTMLElement): number {
  const words = cell.querySelector<HTMLElement>('.hf-active');
  if (words === null) return 0;
  const has = words.getBoundingClientRect().width;
  words.setAttribute('data-asks', '');
  const wants = words.getBoundingClientRect().width;
  words.removeAttribute('data-asks');
  return wants - has;
}

/** What the name, the arrow and the funnel of a head ask for, with the sides of its cell. */
function headOf(cell: HTMLElement): number {
  const parts = [...(cell.querySelector('.hf-cell')?.children ?? [])].filter((part) => !part.classList.contains('hf-active'));
  const { paddingLeft, paddingRight } = getComputedStyle(cell);
  return Math.ceil(parts.reduce((sum, part) => sum + part.getBoundingClientRect().width, (parseFloat(paddingLeft) || 0) + (parseFloat(paddingRight) || 0)));
}

const cellsOf = (table: HTMLTableElement | null): HTMLElement[] => Array.from(table?.tHead?.rows[0]?.cells ?? []);

export function useListWidths({ tableRef, frameRef, columns, elastic, spare, airy = true, source, layout, onAsks, leaving }: ListWidthsInput): { measuring: boolean; out: ReadonlySet<string>; under: ReadonlySet<string>; arriving: () => boolean; onTouch: (key: string) => void; short: boolean; startAfter: string | null; room: () => number; onPress: () => void; onRelease: () => void } {
  const kept = useRef<{ source: unknown; layout: unknown; turn: number; natural: Map<string, number>; bare: Map<string, number>; heads: Map<string, number>; rest: number[]; restAir: number[]; other: number; whole: ReadonlySet<string> } | null>(null);
  const [turn, setTurn] = useState(0);
  const [, setDone] = useState(0);
  const [tight, setTight] = useState(false);
  const tightNow = useRef(false);
  const airNow = useRef(1);
  /** A column has less than its content asks for: rows may wrap. */
  const [short, setShort] = useState(false);
  const fresh = kept.current !== null && kept.current.source === source && kept.current.layout === layout && kept.current.turn === turn;
  const input = useRef({ columns, elastic, spare, airy, onAsks, leaving });
  input.current = { columns, elastic, spare, airy, onAsks, leaving };
  /** The columns without room. */
  const [{ out, under }, setGone] = useState(ALL_STAND);
  const gone = useRef(ALL_STAND);
  /** What was decided last (`columnRoom.ts`); null where none may leave. */
  const state = useRef<RoomState | null>(null);
  /** The room the list will have once the menu has slid: until then it is narrower for a moment, and nothing is judged by that. */
  const willHave = useRef(0);
  const arriving = useCallback(() => (frameRef.current?.clientWidth ?? 0) < willHave.current - 1, [frameRef]);
  /** The columns whose edge the person moved, or that they asked for with «+», since the list came on screen: they stay. */
  const touched = useRef(new Set<string>());
  const elasticWidth = useCallback(() => cellsOf(tableRef?.current ?? null).find((c) => c.dataset.colKey === input.current.elastic)?.getBoundingClientRect().width ?? 0, [tableRef]);

  /** While an edge is dragged, who takes the room stays as it was at the press, so the edge stays under the pointer. */
  const press = useRef<Pressed | null>(null);

  /**
   * What the list asks for, the room it will have, and which columns have none in it. True: other columns are to be drawn, and the
   * widths are held after that. Asked whenever anything it reads may have changed; what it answers is worked out from what is true now.
   */
  const decide = useCallback((): boolean => {
    const frame = frameRef.current;
    const now = kept.current;
    // Not while an edge is dragged: neither the menu nor a column moves under the pointer.
    if (frame === null || now === null || press.current !== null || [...now.natural.values()].every((w) => w === 0)) return false;
    const { columns: asked, elastic: gives, onAsks: say, leaving: may } = input.current;
    const cols = asked.map((c): ListColumnWidth => ({ key: c.key, numeric: c.numeric, sized: c.sized, whole: now.whole.has(c.key), bare: now.bare.get(c.key) }));
    const rest = now.other - now.restAir.reduce((a, b) => a + b, 0);
    if (may === undefined) {
      // A row that stops opening while somebody types in the opened part of another: once they left the field.
      const typing = typingIn(tableRef?.current ?? null, state.current?.typing);
      if (state.current !== null && typing?.apart === true) {
        state.current = { ...state.current, typing };
        return false;
      }
      const asks = roomAsked(cols, now.natural, rest, gives);
      willHave.current = say?.(asks, asks, frame).room ?? 0;
      state.current = null;
      if (gone.current === ALL_STAND) return false;
      gone.current = ALL_STAND;
      setGone(ALL_STAND);
      return true;
    }
    const needs = cols.map((c): RoomColumn => ({ key: c.key, needs: needOf(c, now.natural, gives, true), pinned: c.key === gives || may.pinned.has(c.key), under: c.key !== gives && may.under.has(c.key) }));
    const { asks, least } = roomOf(needs, rest);
    const answer = say?.(asks, least, frame) ?? { room: frame.clientWidth, lines: false };
    willHave.current = answer.room;
    if (state.current !== null && state.current.view !== may.view) touched.current.clear();
    state.current = decideRoom(state.current, { view: may.view, columns: needs, rest, room: answer.room, lines: answer.lines, kept: new Set([...may.kept, ...touched.current]), hand: handOn(tableRef?.current ?? null), typing: typingIn(tableRef?.current ?? null, state.current?.typing) });
    const { out: noRoom, under: below } = state.current;
    const before = gone.current;
    if ((noRoom === before.out || noRoom.size + before.out.size === 0) && (below === before.under || below.size + before.under.size === 0)) return false;
    gone.current = { out: noRoom, under: below };
    setGone(gone.current);
    return true;
  }, [tableRef, frameRef]);

  /** Puts the widths on the head for the room there is now. */
  const hold = useCallback(() => {
    const table = tableRef?.current ?? null;
    const frame = frameRef.current;
    const now = kept.current;
    if (table === null || frame === null || now === null) return;
    if (now.natural.size === 0 || [...now.natural.values()].every((w) => w === 0)) return;
    const { columns: asked, elastic: gives, spare: to, airy: air } = input.current;
    const cells = cellsOf(table);
    // The columns that are drawn: one without room has no head.
    const drawn = new Set(cells.map((cell) => cell.dataset.colKey));
    const cols = asked.filter((c) => drawn.has(c.key)).map((c): ListColumnWidth => ({ key: c.key, numeric: c.numeric, sized: c.sized, whole: now.whole.has(c.key), bare: air ? now.bare.get(c.key) : undefined }));
    const fit = fitColumns(cols, now.natural, now.other, frame.clientWidth, gives, to, press.current ?? undefined, air ? now.restAir.reduce((a, b) => a + b, 0) : 0);
    let extra = 0;
    const restOf = (i: number) => (now.rest[i] ?? 0) - (now.restAir[i] ?? 0) * (1 - fit.air);
    if (press.current === null && fit.min > frame.clientWidth) {
      // It scrolls: what stands on screen is the elastic column at its least.
      const seen = new Map(cols.map((c) => [c.key, fit.tight && c.key === gives ? Math.min(ELASTIC_MIN, fit.widths.get(c.key) ?? 0) : (fit.widths.get(c.key) ?? 0)]));
      const before = cells.findIndex((cell) => cell.dataset.colKey !== undefined);
      for (const [key, less] of clearOfEdge(cols, seen, now.heads, now.rest.slice(0, Math.max(0, before)).reduce((sum, _, i) => sum + restOf(i), 0), frame.clientWidth, gives)) {
        fit.widths.set(key, (fit.widths.get(key) ?? 0) - less);
        fit.min -= less;
      }
    }
    cells.forEach((cell, i) => {
      const key = cell.dataset.colKey;
      const auto = key === undefined ? i === cells.length - 1 && !fit.tight : fit.tight && key === gives;
      cell.style.width = auto ? 'auto' : `${key === undefined ? restOf(extra++) : (fit.widths.get(key) ?? 0)}px`;
    });
    // A filter's words, out of the spare room alone. While an edge is dragged every width is the one it had at the press.
    const free = frame.clientWidth - cols.reduce((sum, c) => sum + (fit.widths.get(c.key) ?? 0), fit.other);
    if (press.current === null && free > 0) {
      const heads = new Map(cells.flatMap((cell) => (cell.dataset.colKey === undefined ? [] : [[cell.dataset.colKey, cell] as [string, HTMLElement]])));
      const lacks = new Map(cols.flatMap((c) => (c.sized !== undefined || (fit.tight && c.key === gives) ? [] : [[c.key, lackOf(heads.get(c.key) as HTMLElement)] as [string, number]])));
      for (const [key, more] of roomForFilters(lacks, free)) (heads.get(key) as HTMLElement).style.width = `${(fit.widths.get(key) ?? 0) + more}px`;
    }
    table.style.minWidth = `${fit.min}px`;
    table.style.setProperty(AIR, String(fit.air));
    // Too narrow for «+» and the way back of a filter: the way back stands there alone, nothing moves for it (`DataTable.css`).
    const end = cells.at(-1);
    table.removeAttribute('data-one-tool');
    if (end !== undefined && end.dataset.colKey === undefined && end.scrollWidth > end.clientWidth) table.setAttribute('data-one-tool', '');
    airNow.current = fit.air;
    table.setAttribute('data-held', '');
    tightNow.current = fit.gives;
    setTight(fit.gives);
    const taken = cols.reduce((sum, c) => sum + (c.key === gives && fit.tight ? 0 : (fit.widths.get(c.key) ?? 0)), fit.other);
    if (!arriving()) setShort(cols.some((c) => (c.key === gives && fit.tight ? frame.clientWidth - taken : (fit.widths.get(c.key) ?? 0)) < (fit.asks.get(c.key) ?? 0)));
  }, [tableRef, frameRef, arriving]);

  useLayoutEffect(() => {
    const table = tableRef?.current ?? null;
    if (table === null) return;
    if (!fresh) {
      const cells = cellsOf(table);
      const natural = new Map<string, number>();
      const bare = new Map<string, number>();
      const heads = new Map<string, number>();
      const rest: number[] = [];
      const restAir: number[] = [];
      let other = 0;
      measureStill(
        table,
        () => {
          // Every column at the width of its content, whatever was dragged or held.
          table.removeAttribute('data-held');
          table.style.minWidth = '';
          table.style.removeProperty(AIR);
          for (const cell of cells) cell.style.width = '';
          for (const cell of cells) {
            const width = Math.ceil(cell.getBoundingClientRect().width);
            const key = cell.dataset.colKey;
            if (key !== undefined) natural.set(key, width);
            else {
              rest.push(width);
              other += width;
            }
          }
          table.style.setProperty(AIR, '0');
          for (const cell of cells) {
            const width = Math.ceil(cell.getBoundingClientRect().width);
            if (cell.dataset.colKey !== undefined) {
              bare.set(cell.dataset.colKey, width);
              heads.set(cell.dataset.colKey, headOf(cell));
            } else restAir.push(Math.max(0, (rest[restAir.length] ?? 0) - width));
          }
        },
        // The page keeps its height until the rows have theirs again: a list near its end is not pulled up.
        () => {
          kept.current = { source, layout, turn, natural, bare, heads, rest, restAir, other, whole: new Set(readFacts(table, columns).filter((facts) => isWhole(kindOf(facts)) && (facts.part ?? 0) === 0).map((facts) => facts.key)) };
          if (!decide()) hold();
        },
      );
      // Once more, without the rows that were only drawn to be measured.
      setDone((n) => n + 1);
      return;
    }
    if (!decide()) hold();
  });

  // A narrower or wider page. The frame comes after the loading shape and may be another one later, so every drawing looks
  // whether the one on screen is the one that is watched.
  const watched = useRef<{ frame: HTMLElement; observer: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    const frame = tableRef === null ? null : frameRef.current;
    if (typeof ResizeObserver === 'undefined' || (watched.current?.frame ?? null) === frame) return;
    watched.current?.observer.disconnect();
    watched.current = null;
    if (frame === null) return;
    const observer = new ResizeObserver(() => {
      // Other columns, or a row on two lines, are drawn before this frame is painted: nobody sees the old ones at the new width.
      if (input.current.leaving !== undefined) flushSync(() => void decide());
      else decide();
      hold();
    });
    observer.observe(frame);
    watched.current = { frame, observer };
  });
  useLayoutEffect(
    () => () => {
      watched.current?.observer.disconnect();
      watched.current = null;
    },
    [],
  );

  // The hand leaves the head, or a cell that was typed in: what was only held for it goes. A panel that closes counts too.
  const leaves = tableRef !== null && (leaving !== undefined || out.size + under.size > 0);
  useEffect(() => {
    if (!leaves) return undefined;
    const again = () => {
      const was = state.current;
      const table = tableRef?.current ?? null;
      if (was === null || !((was.held.size > 0 && !handOn(table)) || (was.typing !== undefined && moved(was.typing, typingIn(table, was.typing))))) return;
      if (!decide()) hold();
    };
    return onHand(again);
  }, [leaves, tableRef, decide, hold]);

  // Text set in a font that comes later is wider or narrower.
  const isList = tableRef !== null;
  useEffect(() => {
    if (!isList || typeof document.fonts === 'undefined' || document.fonts.status === 'loaded') return undefined;
    let live = true;
    void document.fonts.ready.then(() => {
      if (live) setTurn((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [isList]);

  const onPress = useCallback(() => {
    const table = tableRef?.current ?? null;
    if (table === null) return;
    press.current = { tight: tightNow.current, air: airNow.current, widths: new Map(cellsOf(table).flatMap((cell) => (cell.dataset.colKey === undefined ? [] : [[cell.dataset.colKey, cell.getBoundingClientRect().width] as [string, number]]))) };
  }, [tableRef]);
  /** What the elastic column can still give to a drag. */
  const room = useCallback(() => Math.max(0, elasticWidth() - ELASTIC_MIN), [elasticWidth]);
  const onRelease = useCallback(() => {
    press.current = null;
    if (!decide()) hold();
  }, [decide, hold]);
  const onTouch = useCallback((key: string) => void touched.current.add(key), []);

  return { measuring: tableRef !== null && !fresh, out, under, arriving, onTouch, short: short || under.size > 0, startAfter: tight ? (elastic ?? null) : null, room, onPress, onRelease };
}
