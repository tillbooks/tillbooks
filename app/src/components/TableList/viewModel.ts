/**
 * WHAT WAITS OVER A NAMED VIEW (US-G00.17), and nothing else: state in, action, state out. `viewShelf.ts` stores and sends it,
 * `tableViews.ts` draws it; every order of change, save, answer, failure, reload and rename is tried in `viewModel.test.ts` without a page.
 *
 * 1. A change is ONE thing per part (the columns with their order, the widths, the sort, each filter column on its own): what I
 *    changed it to (`is`), what the page showed when I began to change it (`was`) and, while saves of it may still arrive, what I
 *    sent (`sent`). It is stored whole, so a reload, a rename or leaving the page takes nothing from it, and every window of mine
 *    reads the same one.
 * 2. `was` moves only when the engine holds what I sent (`told`), or when I say mine goes over what I was shown (`take`). A part
 *    without a change of mine has no `was`: it follows the view. What I sent is over with the answer to THAT save, for the parts
 *    it carried: another save, of this window or another one, may still be on its way.
 * 3. A save carries the parts I changed, each with its `was` as `expected`. Where the view holds something else than `was` by
 *    now, both of us changed it: that follows from the state (`clashes`), nothing is sent, and the page asks.
 * 4. Back to how it was is a change like any other while a save of that part may have arrived.
 */
import { samePrefValue as same } from '../../lib/prefs';

/** What a view holds of a table's look, word for word as the engine keeps it. */
export interface Kept {
  columns: unknown;
  widths: unknown;
  sort: unknown;
  filters: Readonly<Record<string, unknown>>;
}
/** `columns`, `widths`, `sort`, or `filter:<column>` ('' is no filter). */
export type Part = string;
export interface Change {
  is: unknown;
  was: unknown;
  /** By the name of the save. */
  sent?: Readonly<Record<string, unknown>>;
}
export type Changes = Readonly<Record<Part, Change>>;
export interface ViewState {
  kept: Kept;
  changes: Changes;
}
/** Which parts may go into a view: a filter on a column nobody sees does not (`TableList.view`). */
export type May = (part: Part, is: unknown) => boolean;

const FILTER = 'filter:';
export const filterPart = (column: string): Part => FILTER + column;
export const filterColumn = (part: Part): string | null => (part.startsWith(FILTER) ? part.slice(FILTER.length) : null);

export function partOf(kept: Kept, part: Part): unknown {
  const column = filterColumn(part);
  return column === null ? kept[part as 'columns' | 'widths' | 'sort'] : (kept.filters[column] ?? '');
}

export const isMap = (of: unknown): of is Record<string, unknown> => typeof of === 'object' && of !== null && !Array.isArray(of);

/** Whether something read from the browser is a change of this part, in the shape this file writes. */
export function isChange(part: Part, of: unknown): of is Change {
  if (!isMap(of) || !('was' in of) || !('is' in of) || ('sent' in of && !isMap(of.sent))) return false;
  const { is } = of;
  if (part === 'columns' || part === 'sort') return Array.isArray(is);
  if (part === 'widths') return isMap(is);
  return filterColumn(part) !== null && typeof is === 'string';
}

/** The view with some parts set. */
export function withParts(kept: Kept, parts: readonly (readonly [Part, unknown])[]): Kept {
  const out = { ...kept, filters: { ...kept.filters } };
  for (const [part, value] of parts) {
    const column = filterColumn(part);
    if (column === null) out[part as 'columns' | 'widths' | 'sort'] = value;
    else if (value === '') delete out.filters[column];
    else out.filters[column] = value;
  }
  return out;
}

const each = (changes: Changes, next: (change: Change, part: Part) => Change): Changes => Object.fromEntries(Object.entries(changes).map(([part, c]) => [part, next(c, part)]));

/** What is on screen: mine over the view. */
export const shown = ({ kept, changes }: ViewState): Kept => withParts(kept, Object.entries(changes).map(([part, c]) => [part, c.is]));

/** The changes without those that `none` says are none any more. */
const without = (changes: Changes, none: (change: Change, part: Part) => boolean): Changes => Object.fromEntries(Object.entries(changes).filter(([part, c]) => c.sent !== undefined || !none(c, part)));

/**
 * I change a part. `was`: what the page showed when I began, where that is not what the view holds now (a width drawn while an
 * answer came, an undo). Back to the view is no change, unless something I sent may still arrive.
 */
export function put({ kept, changes }: ViewState, part: Part, is: unknown, was: unknown = partOf(kept, part)): ViewState {
  const next = { ...changes, [part]: { ...(changes[part] ?? { was }), is } };
  return { kept, changes: without(next, (_, of) => of === part && same(is, partOf(kept, part))) };
}

/** Every save of these changes, by its name. */
export const allSent = (changes: Changes): string[] => Object.values(changes).flatMap((c) => Object.keys(c.sent ?? {}));

/** The engine says what the view holds, once the saves named in `over` have their end. `parts`: what it speaks of; without them, of all. */
export function told({ changes }: ViewState, kept: Kept, over: readonly string[], parts?: readonly Part[]): ViewState {
  const meant = (part: Part): boolean => parts === undefined || parts.includes(part);
  const next = each(changes, (c, part) => {
    if (!meant(part)) return c;
    const sent = Object.entries(c.sent ?? {});
    const left = sent.filter(([save]) => !over.includes(save));
    const was = sent.some(([, v]) => same(v, partOf(kept, part))) ? partOf(kept, part) : c.was;
    return { is: c.is, was, ...(left.length > 0 ? { sent: Object.fromEntries(left) } : {}) };
  });
  return { kept, changes: without(next, (c, part) => meant(part) && same(c.is, partOf(kept, part))) };
}

export const going = ({ changes }: ViewState, may: May): Part[] => Object.keys(changes).filter((part) => may(part, (changes[part] as Change).is));

/** The parts both of us changed: the view is not any more what mine was made from, nor what I want. */
export const clashes = (state: ViewState, may: May): Part[] =>
  going(state, may).filter((part) => {
    const { is, was } = state.changes[part] as Change;
    return ![is, was].some((v) => same(v, partOf(state.kept, part)));
  });

/** Mine goes over what I was shown (`seen`), not over what arrived since. */
export const take = ({ kept, changes }: ViewState, seen: Kept, may: May): ViewState => ({ kept, changes: each(changes, (c, part) => (may(part, c.is) ? { ...c, was: partOf(seen, part) } : c)) });

/** Back to the view. */
export const drop = (state: ViewState, may: May): ViewState => going(state, may).reduce((s, part) => put(s, part, partOf(s.kept, part)), state);

export interface Save {
  patch: Partial<Kept>;
  expected: Partial<Kept>;
  /** What each part was and is, for the way back. */
  went: Readonly<Record<Part, Change>>;
  state: ViewState;
}

/** The save that carries my changes, under a name of its own; null: there is none, or both of us changed a part. */
export function send(state: ViewState, may: May, save: string): Save | null {
  const parts = going(state, may);
  if (parts.length === 0 || clashes(state, may).length > 0) return null;
  const { kept, changes } = state;
  // The engine keeps the filters in one: the other columns' go along as the view has them, and are expected so.
  const keys = [...new Set(parts.map((part) => (filterColumn(part) === null ? part : 'filters')))] as (keyof Kept)[];
  const only = (of: Kept): Partial<Kept> => Object.fromEntries(keys.map((key) => [key, of[key]]));
  const mine = parts.map((part) => [part, changes[part] as Change] as const);
  return {
    patch: only(withParts(kept, mine.map(([part, c]) => [part, c.is]))),
    expected: only(kept),
    went: Object.fromEntries(mine.map(([part, { is, was }]) => [part, { is, was }])),
    state: { kept, changes: each(changes, (c, part) => (parts.includes(part) ? { ...c, sent: { ...c.sent, [save]: c.is } } : c)) },
  };
}
