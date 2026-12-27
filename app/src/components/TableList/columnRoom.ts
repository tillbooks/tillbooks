/**
 * WHICH COLUMNS OF A LIST HAVE ROOM («The size decides», the owner's pick of 24.12.2026; `tables.column_room`). The person puts the
 * columns in their order and pins some. The pinned ones always stand; the others stand from the first one on, as many as fit, and the
 * first that does not fit ends it. Pull the list wider and the next ones appear.
 *
 * It only counts. Which columns may leave at all is said where a column is declared (`TableColumn.plain`): one that nobody read is pinned.
 * Twice a table that chose for itself lost what mattered in a row: `docs/planning/design/size-decides.md`, `docs/ux/lists-critique.md`.
 */

import type { Typing } from './headHand';

/** What a column needs beyond its width to come back: rows of another height can add or take a scroll bar. */
export const COMES_BACK = 20;

export interface RoomColumn {
  key: string;
  /** What it needs so that nothing in it is cut, in px. */
  needs: number;
  /** It never leaves. */
  pinned: boolean;
  /** Pinned, and it may stand below the name when not even the pinned ones fit (a card, which has no two lines). */
  under?: boolean;
  /** It may leave, but not now: it filters, sorts, is typed in, was asked for or dragged. It counts first, and not in what the list needs at least. */
  kept?: boolean;
}

/** The keys of the columns without room. `columns` in the person's order, `rest` what the cells take that are no column, `out` those without room so far. */
export function withoutRoom(columns: readonly RoomColumn[], rest: number, room: number, out: ReadonlySet<string>): string[] {
  let left = room - columns.reduce((sum, c) => (c.pinned || c.kept === true ? sum + c.needs : sum), rest);
  let ended = false;
  return columns.flatMap((c) => {
    if (c.pinned || c.kept === true) return [];
    ended ||= c.needs + (out.has(c.key) ? COMES_BACK : 0) > left;
    if (ended) return [c.key];
    left -= c.needs;
    return [];
  });
}

/** What the list asks for with every column, and at least: with the pinned ones alone. */
export function roomOf(columns: readonly RoomColumn[], rest: number): { asks: number; least: number } {
  const sum = (of: readonly RoomColumn[]) => Math.ceil(of.reduce((all, c) => all + c.needs, rest));
  return { asks: sum(columns), least: sum(columns.filter((c) => c.pinned)) };
}

/** What was decided last: only what the next answer needs. */
export interface RoomState {
  view: string;
  /** Without room. */
  out: ReadonlySet<string>;
  /** Below the name. */
  under: ReadonlySet<string>;
  /** Those that filtered, sorted or were asked for then. */
  kept: ReadonlySet<string>;
  /** Not kept any more, but the hand is still on the head. */
  held: ReadonlySet<string>;
  typing: Typing | undefined;
}
export interface RoomFacts {
  view: string;
  columns: readonly RoomColumn[];
  rest: number;
  room: number;
  /** The row stands on two lines, with every column. */
  lines: boolean;
  /** The columns that filter, sort or were asked for now, and those the person touched. */
  kept: ReadonlySet<string>;
  /** The hand is on the head (`headHand.ts`). */
  hand: boolean;
  /** Where somebody types now (`headHand.ts`). */
  typing?: Typing | undefined;
}

/** The pinned ones that go below the name, in their order, until the others fit. */
function belowName(columns: readonly RoomColumn[], rest: number, room: number, was: ReadonlySet<string>): string[] {
  let needs = columns.reduce((sum, c) => (c.pinned || c.kept === true ? sum + c.needs : sum), rest);
  return columns.flatMap((c) => {
    if (c.under !== true || !c.pinned || c.kept === true || needs + (was.has(c.key) ? COMES_BACK : 0) <= room) return [];
    needs -= c.needs;
    return [c.key];
  });
}

/** The same set while it says the same. */
const setOf = (keys: readonly string[], was: ReadonlySet<string> | undefined): ReadonlySet<string> => (was !== undefined && keys.length === was.size && keys.every((key) => was.has(key)) ? was : new Set(keys));

/**
 * Which columns stand now (R5): with the hand off the head, those a fresh start would draw, but for the 20 px. With the hand on it, what
 * was kept and on screen since it came stays. What is typed in never moves. Nothing is carried over from another view. Asked twice with
 * the same, it answers the same.
 */
export function decideRoom(was: RoomState | null, now: RoomFacts): RoomState {
  const same = was !== null && was.view === now.view ? was : null;
  const held = new Set(now.hand && same !== null ? [...same.held, ...same.kept] : []);
  const columns = now.columns.map((c) => ({ ...c, kept: now.kept.has(c.key) || held.has(c.key) || now.typing?.columns.has(c.key) === true }));
  // Also when the row goes on two lines meanwhile: they take every column once the field is left.
  const waits = now.typing?.apart === true;
  const fits = now.lines ? [] : belowName(columns, now.rest, now.room, same?.under ?? new Set());
  const under = waits ? columns.filter((c) => fits.includes(c.key) || same?.under.has(c.key) === true).map((c) => c.key) : fits;
  const row = columns.filter((c) => !under.includes(c.key));
  // Below the name stands a pinned one: no free one takes its room.
  let out = now.lines ? [] : under.length > 0 ? row.filter((c) => !c.pinned && !c.kept).map((c) => c.key) : withoutRoom(row, now.rest, now.room, same?.out ?? new Set());
  if (waits) out = columns.filter((c) => !c.pinned && !c.kept && (out.includes(c.key) || same?.out.has(c.key) === true)).map((c) => c.key);
  return { view: now.view, out: setOf(out, was?.out), under: setOf(under, was?.under), kept: new Set(now.kept), held, typing: now.typing };
}
