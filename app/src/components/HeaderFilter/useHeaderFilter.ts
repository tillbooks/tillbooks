/**
 * D262, THE SHARED COLUMN HEAD (the owner's pick B «Menü am Kopf», 04.12.2026): the state behind every list's sort and
 * filter. A list hands over its rows and its columns (what each column reads of a row, and what kind of value that
 * is); it gets back the rows to show and a `view` the head renders. Generic over the row: Bank's lines, Pendenzen's
 * items and any `DataTable` use the same hook, so every list sorts and filters the same way.
 *
 * - Filters: one text per column in the shared signs (`lib/headerQuery.ts`); every column narrows, a column's value
 *   counts are taken under the OTHER columns' filters (the mockup's rule).
 * - Sort: one column at a time; a click cycles first, second, back to the list's own order (`tables.sort_cycle`).
 *   Blanks sort last both ways; ties keep the list's own order.
 * - Memory (`tables.filter_memory`): the filters and the sort of a list stay when the person comes back (`remember`,
 *   the browser's storage under the list's id) or until the window closes (`session`).
 * - `tables.header_filter = off`: the head shows names only and the hook passes the rows through untouched.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { usePref } from '../../lib/prefs';
import { compileHeaderQuery, cycleValue, isoDay, valueState, type HeaderKind, type HeaderQuery, type HeaderValue } from '../../lib/headerQuery';

/** One entry of a column's value list. */
export interface HeaderBucket {
  /** What a click writes into the filter (an account number, a month `12.2026`, a name; '' is "blank"). */
  key: string;
  label: ReactNode;
  /** The label in plain words (a tooltip, the search of the list). */
  text: string;
  order: string | number;
}

export interface HeaderColumn<R> {
  key: string;
  label: string;
  /** What the name leaves out (the span an archive covers), on hover and focus of the name. */
  tip?: string;
  kind: HeaderKind;
  /** What the filter and the sort read of a row. */
  value: (row: R) => HeaderValue;
  /** The row's entry in the value list; by default derived from `value`. */
  bucket?: (row: R) => HeaderBucket;
  /** A word with a place in a row of words (a stage, an urgency): the sort and the value list follow it, null is last. */
  order?: (row: R) => number | null;
  /** Where the head cell sits in the host's grid (`bz-c bz-c--date`); a `DataTable` passes none. */
  className?: string;
  /** A figure column: its menu opens towards the left edge of the cell. */
  align?: 'end';
  /** False: the name does not sort (a running balance, a rank). Default true. */
  sortable?: boolean;
  /** False: no funnel (an input cell, an action column). Default true. */
  filterable?: boolean;
  /**
   * The filter in words when it is a choice from the list and not something typed (`kind:invoice` reads "Rechnung"):
   * the head shows the words and the menu's field stays free. Null: show the text as it was typed.
   */
  chosenText?: (src: string) => string | null;
  /** An amount column's own quick list, term and words; default the shared one (in and out, the bands, foreign). */
  quick?: readonly (readonly [string, string])[];
  /** The words for the blank value in the value list, as the rows say it ("Konto wählen"); default "Leer". */
  blankLabel?: string;
}

export type HeaderSortDir = 'asc' | 'desc';
export interface HeaderSort {
  key: string;
  dir: HeaderSortDir;
}
export interface HeaderFilterState {
  filters: Readonly<Record<string, string>>;
  sort: HeaderSort | null;
}

export interface HeaderValueEntry {
  bucket: HeaderBucket;
  /** Rows with this value under the other columns' filters. */
  count: number;
  state: 'in' | 'out' | '';
}

export interface HeaderFilterView<R> {
  /** `tables.header_filter`: false shows names only. */
  enabled: boolean;
  /** `client`: the hook filters and sorts the rows; `server`: the host hands `state` to its list verb. */
  mode: 'client' | 'server';
  /** The list sorts only (its actions act on the whole set, so a filter would mislead). */
  sortOnly: boolean;
  /** The list's own order, shown as a quiet arrow while no column sorts it (null: an order no column names). */
  defaultSort: HeaderSort | null;
  /** Loads a saved view (or any stored state) into the head. */
  replaceState: (state: HeaderFilterState) => void;
  columns: readonly HeaderColumn<R>[];
  state: HeaderFilterState;
  filterOf: (key: string) => string;
  queryOf: (key: string) => HeaderQuery;
  setFilter: (key: string, src: string) => void;
  /** A click on a value in the list: only this, without this, neither. */
  cycleValueOf: (key: string, valueKey: string) => void;
  setSort: (key: string, dir: HeaderSortDir | null) => void;
  /** A click on a column's name. */
  cycleSort: (key: string) => void;
  /** The direction the next click on a column's name gives (null: back to the list's own order). */
  nextSort: (key: string) => HeaderSortDir | null;
  clearAll: () => void;
  /** Brings back what the last `clearAll` cleared, while it is offered. */
  undoClear: (() => void) | null;
  /** Columns with a filter (one that parses or not). */
  activeCount: number;
  /** Every term that did not parse, across the columns. */
  bad: string[];
  /** The value list of a column (not for amounts: they get the quick list). */
  valuesOf: (key: string) => HeaderValueEntry[];
  /** How many rows a filter text would leave under the other columns' filters (the amount quick list); null when
   *  the rows are the server's (a paged list cannot count what it has not loaded). */
  countWith: (key: string, src: string) => number | null;
  /** Rows before and after the filters. */
  total: number;
  shown: number;
  signed: boolean;
  /** Filters and sorts any subset of the rows (Pendenzen applies it inside each of its sections). */
  apply: (rows: readonly R[]) => R[];
}

export interface HeaderFilterOptions<R = unknown> {
  /** The list's own name, the key of its memory (`bank.open`, `attention`); with the workspace where it differs. */
  id: string;
  today?: Date;
  /**
   * `server`: the list pages or caps, so the host passes `view.state` to its list verb and shows the rows it gets
   * back; the hook neither filters nor sorts. Default `client`.
   */
  mode?: 'client' | 'server';
  /** Server mode: the value list of a column from the list verb (null: from the rows loaded). */
  valuesOf?: (key: string, state: HeaderFilterState) => HeaderValueEntry[] | null;
  /** Server mode: how many rows a filter text would leave, where the list verb says so (null: not known). */
  countOf?: (key: string, src: string, state: HeaderFilterState) => number | null;
  /** The list sorts only (F21, F33: an action acts on the whole set). */
  sortOnly?: boolean;
  /** Rows a filter never hides, at their place in the order: the one somebody has open, one that has something to say. A stable function. */
  keep?: (row: R) => boolean;
  /** The list's own order when it is one column's (Bank: the date, newest first); the head shows it quietly. */
  defaultSort?: HeaderSort;
  /**
   * `false`: a list that is another one each time it opens (the bookings behind a value) starts without a filter and
   * leaves none behind, whatever `tables.filter_memory` says.
   */
  remember?: boolean;
  /** Which filters «clear all» takes: those of the heads on screen, where the list can hide a column with its filter. All without it. */
  clears?: (key: string) => boolean;
  /** The list shows a saved view (US-G00.17), which holds the filters and the sort in place of this list's own memory. */
  over?: HeadStore;
}

/** Where the filters and the sort are when they are not the list's own. */
export interface HeadStore {
  id: string;
  state: HeaderFilterState;
  set: (next: HeaderFilterState | ((now: HeaderFilterState) => HeaderFilterState)) => void;
}

const EMPTY: HeaderFilterState = { filters: {}, sort: null };
const STORE_PREFIX = 'till.head.';
const MONTHS_DE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

function storageOf(memory: string): Storage | null {
  if (memory === 'none') return null;
  try {
    return memory === 'session' ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

function readState(memory: string, id: string): HeaderFilterState {
  const raw = storageOf(memory)?.getItem(STORE_PREFIX + id) ?? null;
  if (raw === null) return EMPTY;
  try {
    const parsed = JSON.parse(raw) as Partial<HeaderFilterState>;
    const filters: Record<string, string> = {};
    if (parsed.filters !== undefined && typeof parsed.filters === 'object' && parsed.filters !== null) {
      for (const [k, v] of Object.entries(parsed.filters)) if (typeof v === 'string' && v !== '') filters[k] = v;
    }
    const s = parsed.sort;
    const sort = s !== null && s !== undefined && typeof s.key === 'string' && (s.dir === 'asc' || s.dir === 'desc') ? { key: s.key, dir: s.dir } : null;
    return { filters, sort };
  } catch {
    return EMPTY;
  }
}

function writeState(memory: string, id: string, state: HeaderFilterState): void {
  const store = storageOf(memory);
  if (store === null) return;
  try {
    if (Object.keys(state.filters).length === 0 && state.sort === null) store.removeItem(STORE_PREFIX + id);
    else store.setItem(STORE_PREFIX + id, JSON.stringify(state));
  } catch {
    // A full or a refused storage keeps the state for this visit only.
  }
}

/** The first text of a value: what a text column sorts and lists by. */
function firstText(v: HeaderValue): string | null {
  if (v === null) return null;
  if (typeof v === 'string') return v === '' ? null : v;
  if (Array.isArray(v)) {
    const s = (v as readonly string[]).find((x) => x !== '');
    return s ?? null;
  }
  return null;
}

/** The default value-list entry of a row. */
export function defaultBucket(kind: HeaderKind, v: HeaderValue): HeaderBucket {
  if (kind === 'date') {
    const day = typeof v === 'string' ? isoDay(v) : null;
    if (day === null) return { key: '', label: '', text: '', order: Number.MAX_SAFE_INTEGER };
    const d = new Date(day * 86400000);
    const month = d.getUTCMonth() + 1;
    const year = d.getUTCFullYear();
    const text = `${MONTHS_DE[month - 1]} ${year}`;
    return { key: `${String(month).padStart(2, '0')}.${year}`, label: text, text, order: -(year * 12 + month) };
  }
  if (kind === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v)) return { key: '', label: '', text: '', order: Number.MAX_SAFE_INTEGER };
    return { key: String(v), label: String(v), text: String(v), order: v };
  }
  if (kind === 'account') {
    const a = v !== null && typeof v === 'object' && 'number' in v ? v : null;
    if (a === null || a.number === '') return { key: '', label: '', text: '', order: Number.MAX_SAFE_INTEGER };
    const text = a.name === '' ? a.number : `${a.number} ${a.name}`;
    return { key: a.number, label: text, text, order: Number(a.number) || 0 };
  }
  const s = firstText(v);
  return s === null ? { key: '', label: '', text: '', order: '￿' } : { key: s, label: s, text: s, order: s.toLocaleLowerCase('de-CH') };
}

type SortKey = string | number | null;
function sortKeyOf(kind: HeaderKind, v: HeaderValue, signed: boolean): SortKey {
  if (kind === 'date') return typeof v === 'string' ? isoDay(v) : null;
  if (kind === 'number') return typeof v === 'number' && Number.isFinite(v) ? v : null;
  if (kind === 'amount') {
    const a = v !== null && typeof v === 'object' && 'minor' in v ? v : null;
    return a === null ? null : signed ? a.minor : Math.abs(a.minor);
  }
  if (kind === 'account') {
    const a = v !== null && typeof v === 'object' && 'number' in v ? v : null;
    if (a === null || a.number === '') return null;
    const n = Number(a.number);
    return Number.isFinite(n) ? n : a.number;
  }
  return firstText(v);
}

/** One collator for every comparison: `localeCompare` with options builds one per call, a second for 5'000 rows. */
const KEY_ORDER = new Intl.Collator('de-CH', { numeric: true, sensitivity: 'base' });
const BUCKET_ORDER = new Intl.Collator('de-CH', { numeric: true });

export function compareKeys(x: SortKey, y: SortKey, dir: HeaderSortDir): number {
  // Blanks last, both ways.
  if (x === null || y === null) return (x === null ? 1 : 0) - (y === null ? 1 : 0);
  const r = typeof x === 'number' && typeof y === 'number' ? x - y : KEY_ORDER.compare(String(x), String(y));
  return dir === 'desc' ? -r : r;
}

export function useHeaderFilter<R>(rows: readonly R[], columns: readonly HeaderColumn<R>[], options: HeaderFilterOptions<R>): { rows: R[]; view: HeaderFilterView<R> } {
  const [headPref] = usePref<string>('tables.header_filter');
  const [amountSign] = usePref<string>('tables.amount_sign');
  // D262 round 3: the sort reads its own choice (the sign by default), the filter keeps `tables.amount_sign`.
  const [amountSort] = usePref<string>('tables.amount_sort');
  const sortSigned = amountSort !== 'size';
  const [cycle] = usePref<string>('tables.sort_cycle');
  const [memoryPref] = usePref<string>('tables.filter_memory');
  const memory = options.remember === false ? 'none' : memoryPref;
  const enabled = headPref !== 'off';
  const signed = amountSign === 'signed';
  const first: HeaderSortDir = cycle === 'desc_asc_off' ? 'desc' : 'asc';
  const today = options.today;
  const mode = options.mode ?? 'client';
  const sortOnly = options.sortOnly === true;
  const keep = options.keep;

  const { over } = options;
  const [own, setOwn] = useState<HeaderFilterState>(() => readState(memory, options.id));
  const state = over?.state ?? own;
  const setState = over?.set ?? setOwn;
  const [cleared, setCleared] = useState<HeaderFilterState['filters'] | null>(null);
  const loadedFor = useRef(`${memory}|${options.id}`);
  useEffect(() => {
    const at = `${memory}|${options.id}`;
    if (loadedFor.current === at) return;
    loadedFor.current = at;
    setOwn(readState(memory, options.id));
  }, [memory, options.id]);
  useEffect(() => {
    if (loadedFor.current === `${memory}|${options.id}`) writeState(memory, options.id, own);
  }, [own, memory, options.id]);
  useEffect(() => {
    if (cleared === null) return undefined;
    const timer = window.setTimeout(() => setCleared(null), 8000);
    return () => window.clearTimeout(timer);
  }, [cleared]);

  // «Rückgängig» of a cleared filter belongs to the view it was cleared in.
  const overId = over?.id;
  useEffect(() => setCleared(null), [overId]);

  const queries = useMemo(() => {
    const out = new Map<string, HeaderQuery>();
    for (const c of columns) if (c.filterable !== false) out.set(c.key, compileHeaderQuery(c.kind, state.filters[c.key] ?? '', { signed, ...(today !== undefined ? { today } : {}) }));
    return out;
  }, [columns, state.filters, signed, today]);

  const passes = useCallback(
    (row: R, skip: string | null) => columns.every((c) => {
      if (c.key === skip) return true;
      const q = queries.get(c.key);
      return q === undefined || !q.active || q.test(c.value(row));
    }),
    [columns, queries],
  );

  const sortRows = useCallback(
    (list: R[]): R[] => {
      const s = state.sort;
      const col = s === null ? undefined : columns.find((c) => c.key === s.key);
      // A sort kept from before the column stopped sorting does nothing: no head could take it away.
      if (s === null || col === undefined || col.sortable === false) return list;
      const keyed = list.map((row, i) => ({ row, i, k: col.order !== undefined ? col.order(row) : sortKeyOf(col.kind, col.value(row), sortSigned) }));
      keyed.sort((a, b) => compareKeys(a.k, b.k, s.dir) || a.i - b.i);
      return keyed.map((x) => x.row);
    },
    [state.sort, columns, sortSigned],
  );

  const apply = useCallback(
    (list: readonly R[]): R[] => (enabled && mode === 'client' ? sortRows(sortOnly ? [...list] : list.filter((r) => keep?.(r) === true || passes(r, null))) : [...list]),
    [enabled, mode, sortOnly, sortRows, passes, keep],
  );
  const shownRows = useMemo(() => apply(rows), [apply, rows]);

  const setFilter = useCallback((key: string, src: string) => {
    setState((s) => {
      const filters = { ...s.filters };
      if (src.trim() === '') delete filters[key];
      else filters[key] = src;
      return { ...s, filters };
    });
  }, [setState]);
  const setSort = useCallback((key: string, dir: HeaderSortDir | null) => setState((s) => ({ ...s, sort: dir === null ? null : { key, dir } })), [setState]);
  const nextSort = useCallback(
    (key: string): HeaderSortDir | null => {
      const s = state.sort;
      if (s === null || s.key !== key) return first;
      return s.dir === first ? (first === 'asc' ? 'desc' : 'asc') : null;
    },
    [state.sort, first],
  );

  const view: HeaderFilterView<R> = {
    enabled,
    mode,
    sortOnly,
    defaultSort: options.defaultSort ?? null,
    replaceState: (next) => setState({ filters: { ...next.filters }, sort: next.sort }),
    columns,
    state,
    filterOf: (key) => state.filters[key] ?? '',
    queryOf: (key) => queries.get(key) ?? compileHeaderQuery('text', ''),
    setFilter,
    cycleValueOf: (key, valueKey) => setFilter(key, cycleValue(state.filters[key] ?? '', valueKey)),
    setSort,
    cycleSort: (key) => setSort(key, nextSort(key)),
    nextSort,
    clearAll: () => {
      const goes = (key: string) => options.clears?.(key) ?? true;
      const pick = (filters: Record<string, string>, which: boolean) => Object.fromEntries(Object.entries(filters).filter(([key]) => goes(key) === which));
      setCleared(pick(state.filters, true));
      setState((s) => ({ ...s, filters: pick(s.filters, false) }));
    },
    undoClear:
      cleared === null
        ? null
        : () => {
            // What was cleared, over what is there by now: the sort was never taken, and another filter came since.
            setState((s) => ({ ...s, filters: { ...s.filters, ...cleared } }));
            setCleared(null);
          },
    activeCount: columns.filter((c) => (state.filters[c.key] ?? '').trim() !== '').length,
    bad: columns.flatMap((c) => queries.get(c.key)?.bad ?? []),
    valuesOf: (key) => {
      const fromServer = mode === 'server' ? (options.valuesOf?.(key, state) ?? null) : null;
      if (fromServer !== null) return fromServer;
      const col = columns.find((c) => c.key === key);
      if (col === undefined) return [];
      const place = col.order;
      const plainBucket = col.bucket ?? ((row: R) => defaultBucket(col.kind, col.value(row)));
      const bucketOf = place === undefined ? plainBucket : (row: R) => ({ ...plainBucket(row), order: place(row) ?? Number.MAX_SAFE_INTEGER });
      const map = new Map<string, HeaderValueEntry>();
      const src = state.filters[key] ?? '';
      for (const row of rows) {
        const b = bucketOf(row);
        let e = map.get(b.key);
        if (e === undefined) {
          e = { bucket: b, count: 0, state: valueState(src, b.key) };
          map.set(b.key, e);
        }
        if (passes(row, key)) e.count += 1;
      }
      return [...map.values()]
        .filter((e) => e.count > 0 || e.state !== '')
        .sort((a, b) => {
          const x = a.bucket.order;
          const y = b.bucket.order;
          return typeof x === 'number' && typeof y === 'number' ? x - y : BUCKET_ORDER.compare(String(x), String(y));
        });
    },
    countWith: (key, src) => {
      if (mode === 'server') return options.countOf?.(key, src, state) ?? null;
      const col = columns.find((c) => c.key === key);
      if (col === undefined) return 0;
      const q = compileHeaderQuery(col.kind, src, { signed, ...(today !== undefined ? { today } : {}) });
      return rows.filter((r) => passes(r, key) && (!q.active || q.test(col.value(r)))).length;
    },
    total: rows.length,
    shown: shownRows.length,
    signed,
    apply,
  };
  return { rows: shownRows, view };
}
