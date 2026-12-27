/**
 * THE COLUMN WIDTHS A PERSON DRAGGED, for every shared `DataTable` (the owner's ask of 21.12.2026: "one setting
 * system-wide, so everywhere I can filter and sort in tables I can also change the width of columns", and "whenever I
 * change something, it should be saved for me at that moment").
 *
 * WHERE THEY LIVE. Two person preferences (`src/core/customization/prefDefs/tables.ts`): `tables.column_resize`, the
 * switch (on by default; off, no handle shows and every stored width is ignored), and `tables.column_widths`, one
 * map `{ <table id>: { <column key>: <px> } }`. They follow the person to another device, and the preference verbs
 * (`prefs_set`, `prefs_reset`) read and write them like any other.
 *
 * WHAT A TABLE READS. Only its own columns: a stored width for a column the table no longer has is ignored, and
 * every width is clamped into `[MIN_COLUMN_PX, MAX_COLUMN_PX]`, so a hand-set or older value reads as "within
 * bounds". A column with no entry keeps the shared sizing rule (class j: the fill column takes the spare room, every
 * other column its content).
 *
 * WHEN IT WRITES. A drag moves the column on screen at once and writes when the pointer lets go; an arrow key steps
 * it and writes once the keys rest. Both wait `WIDTH_WRITE_DEBOUNCE_MS`, so a burst of steps is ONE write, never
 * one per pixel; Enter, Escape, a fit or a reset writes at once, and a pending write is never lost to unmounting.
 *
 * UNDER A SAVED VIEW (US-G00.17) the widths are the view's, with the person's own change over them (`WidthStore`): nothing
 * is read from or written to the preference.
 *
 * THE BOUND. The map is one preference of at most 16 KiB. A write that would pass it drops the tables written
 * longest ago (the map keeps the order of writing: the table just written moves to the end) until it fits.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { prefDef } from '../../../src/core/customization/prefDefs/index.js';
import { samePrefValue, usePref, type PrefValue } from './prefs';

/** The switch: handles on every column head, and the stored widths in force. */
export const COLUMN_RESIZE_PREF = 'tables.column_resize';
/** The widths, one map per table id. */
export const COLUMN_WIDTHS_PREF = 'tables.column_widths';

/** The narrowest any column may be, whatever its content measures (a control column, a jsdom zero). */
export const MIN_COLUMN_PX = 32;
/** The widest any column may be: a column never takes a whole screen. */
export const MAX_COLUMN_PX = 1200;
/** One arrow key on a handle. */
export const COLUMN_KEY_STEP = 8;
/** One arrow key with Shift held. */
export const COLUMN_KEY_STEP_LARGE = 40;
/** How long the keys or the pointer rest before the widths are written. */
export const WIDTH_WRITE_DEBOUNCE_MS = 400;

/** One table's widths, by column key, in whole px. */
export type TableWidths = Readonly<Record<string, number>>;
/** Every table's widths, by table id. */
export type AllTableWidths = Readonly<Record<string, TableWidths>>;

/** The byte bound of the stored map, read from the def so the two never drift. */
export function widthsMaxBytes(): number {
  const schema = prefDef(COLUMN_WIDTHS_PREF)?.schema;
  return schema !== undefined && schema.type === 'json' ? schema.maxBytes : 16384;
}

/**
 * A width a drag, a key or the store offers, held inside the column's bounds and rounded to whole px. `min` is the
 * column's content-min (its head, its figures); it is never under `MIN_COLUMN_PX` and never over `max`.
 */
export function clampColumnWidth(width: number, min: number = MIN_COLUMN_PX, max: number = MAX_COLUMN_PX): number {
  const top = Math.max(MIN_COLUMN_PX, Number.isFinite(max) ? max : MAX_COLUMN_PX);
  const floor = Math.min(top, Math.max(MIN_COLUMN_PX, Number.isFinite(min) ? Math.ceil(min) : MIN_COLUMN_PX));
  if (!Number.isFinite(width)) return floor;
  return Math.round(Math.min(top, Math.max(floor, width)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One table's stored widths, read defensively: only finite numbers, each clamped. */
export function cleanTable(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, width] of Object.entries(value)) {
    if (typeof width === 'number' && Number.isFinite(width) && width > 0) out[key] = clampColumnWidth(width);
  }
  return out;
}

/** The whole stored map, read defensively: a table with nothing readable is left out. */
export function allWidthsOf(value: unknown): AllTableWidths {
  if (!isRecord(value)) return {};
  const out: Record<string, TableWidths> = {};
  for (const [tableId, table] of Object.entries(value)) {
    const clean = cleanTable(table);
    if (Object.keys(clean).length > 0) out[tableId] = clean;
  }
  return out;
}

/** The key a column had before, by its key now: a width stored under it is that column's. */
export type KeysBefore = Readonly<Record<string, string>>;
export function withKeysNow(widths: TableWidths, keysBefore: KeysBefore = {}): Record<string, number> {
  const out = { ...widths };
  for (const [now, before] of Object.entries(keysBefore)) {
    const width = out[now] ?? out[before];
    delete out[before];
    if (width !== undefined) out[now] = width;
  }
  return out;
}

/**
 * The widths `tableId` shows: only the columns it has now (`columnKeys`), each clamped. `former` is the id the table was
 * stored under before it got a name of its own: read while nothing is stored under the new one.
 */
export function tableWidthsOf(all: unknown, tableId: string, columnKeys: readonly string[], former?: string, keysBefore?: KeysBefore): TableWidths {
  if (!isRecord(all)) return {};
  const stored = withKeysNow(cleanTable(all[tableId] ?? (former === undefined ? undefined : all[former])), keysBefore);
  const out: Record<string, number> = {};
  for (const key of columnKeys) if (stored[key] !== undefined) out[key] = stored[key];
  return out;
}

function bytesOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * The map with `tableId` set to `widths` (only those; an empty `widths` removes the table). The table moves to the
 * end; while the map passes `maxBytes`, the tables written longest ago (the first) are dropped. The table just
 * written is kept as long as it fits on its own.
 */
export function withTableWidths(all: unknown, tableId: string, widths: TableWidths, maxBytes: number = widthsMaxBytes()): AllTableWidths {
  const rest = { ...allWidthsOf(all) };
  delete rest[tableId];
  const own = cleanTable(widths);
  if (Object.keys(own).length === 0) return rest;
  const out: Record<string, TableWidths> = { ...rest, [tableId]: own };
  const order = Object.keys(rest);
  while (bytesOf(out) > maxBytes && order.length > 0) delete out[order.shift() as string];
  return bytesOf(out) > maxBytes ? rest : out;
}

/** The map without the tables named. */
export function withoutTables(all: unknown, tableIds: readonly string[]): AllTableWidths {
  const out = { ...allWidthsOf(all) };
  for (const id of tableIds) delete out[id];
  return out;
}

/** The widths of a table that shows a saved view: what stands on screen, and where a change goes. */
export interface WidthStore {
  widths: TableWidths;
  set: (widths: TableWidths) => void;
}

/** Whether any of the tables named has a stored width. */
export function hasStoredWidths(all: unknown, tableIds: readonly string[]): boolean {
  const clean = allWidthsOf(all);
  return tableIds.some((id) => clean[id] !== undefined);
}

/**
 * The id a table is stored under when its caller names none: the route, with every segment that names one record (a
 * number, an id) folded to `:id` so the widths of «Rechnung 1» and «Rechnung 2» are one table's, plus the table's
 * own key (its first column). Two tables on one route that start with the same column pass a `tableId` of their own.
 */
export function defaultTableId(pathname: string | null | undefined, ownKey: string): string {
  const path = (pathname ?? '')
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => (/\d/.test(segment) || segment.length > 24 ? ':id' : segment))
    .join('/');
  return `/${path}|${ownKey}`;
}

// --- the tables on screen, for the page gear's reset ------------------------------------------------------

const mounted = new Map<string, number>();
/** The tables on screen that show a saved view, and its widths. */
const stores = new Map<string, WidthStore>();
const mountedListeners = new Set<() => void>();
let mountedSnapshot: readonly string[] = [];
let storesSnapshot: readonly WidthStore[] = [];

function publishMounted(): void {
  mountedSnapshot = [...mounted.keys()].filter((id) => !stores.has(id));
  storesSnapshot = [...stores.values()];
  for (const listener of [...mountedListeners]) listener();
}

/** A table says it is on screen; the answer takes it off again. `over`: the widths of the saved view it shows. */
export function registerMountedTable(tableId: string, over?: WidthStore): () => void {
  mounted.set(tableId, (mounted.get(tableId) ?? 0) + 1);
  if (over !== undefined) stores.set(tableId, over);
  publishMounted();
  return () => {
    const count = (mounted.get(tableId) ?? 1) - 1;
    if (count <= 0) mounted.delete(tableId);
    else mounted.set(tableId, count);
    if (stores.get(tableId) === over) stores.delete(tableId);
    publishMounted();
  };
}

/** The ids of the resizable tables on screen now whose widths are the preference's. */
export function useMountedTables(): readonly string[] {
  return useSyncExternalStore(
    (listener) => {
      mountedListeners.add(listener);
      return () => mountedListeners.delete(listener);
    },
    () => mountedSnapshot,
    () => mountedSnapshot,
  );
}

/** The widths of the saved views on screen. */
export function useMountedStores(): readonly WidthStore[] {
  return useSyncExternalStore(
    (listener) => {
      mountedListeners.add(listener);
      return () => mountedListeners.delete(listener);
    },
    () => storesSnapshot,
    () => storesSnapshot,
  );
}

// --- the hook ---------------------------------------------------------------------------------------------

export interface ColumnWidthsApi {
  /** The switch: handles show and stored widths apply. */
  enabled: boolean;
  /** The widths in force for this table (the live drag's while one runs); empty while the switch is off. */
  widths: TableWidths;
  /** Move one column on screen; `commit` (or the debounce) writes it. */
  setWidth: (column: string, width: number) => void;
  /** Hold columns at the widths they have now, without moving them (what a drag must not push around). */
  hold: (widths: TableWidths) => void;
  /** Write what is on screen after the debounce (a drag let go, a key step). */
  commit: () => void;
  /** Write what is on screen now (Enter, Escape, a fit). */
  flush: () => void;
  /** Put a column back to the width it had when the current adjustment began, unwritten (Escape on a drag). */
  revert: (column: string, width: number | undefined) => void;
  /** Forget this table's widths. */
  reset: () => void;
}

/**
 * One table's widths: read from the person's preference, moved by a drag or a key, written debounced. `columnKeys`
 * are the table's columns now; a width stored for another one (a column the person hides, a custom field of another
 * company) is not read and stays stored. `former`, `keysBefore`: see `tableWidthsOf`. `over`: the saved view the
 * table shows holds the widths in place of the preference.
 */
export function useColumnWidths(tableId: string, columnKeys: readonly string[], former?: string, over?: WidthStore, keysBefore?: KeysBefore): ColumnWidthsApi {
  const [enabled] = usePref<boolean>(COLUMN_RESIZE_PREF);
  const [pref, savePref] = usePref<PrefValue>(COLUMN_WIDTHS_PREF);
  const stored = over === undefined ? pref : { [tableId]: over.widths };
  const keysSig = columnKeys.join('\u0000');
  const saved = tableWidthsOf(stored, tableId, columnKeys, former, keysBefore);
  // The widths on screen while an adjustment is unwritten; null once the store holds them.
  const [draft, setDraft] = useState<TableWidths | null>(null);
  // The map holds every table's widths, so a change is made on what is stored by then. `now`: the open view's widths.
  const save = (id: string, change: (all: unknown) => AllTableWidths, now: unknown) =>
    over === undefined ? void savePref((all) => change(all) as PrefValue) : over.set(change(now)[id] ?? {});
  const at = { stored, tableId, former, keys: columnKeys, keysBefore, saved, save, viewed: over !== undefined };
  // `from`: the table and the columns the unwritten adjustment was made on. It is written there, also when the list shows others by then.
  const latest = useRef({ draft, at, from: at });
  latest.current.at = at;
  // Columns a drag only holds where they stand: a width stored in the preference wins over it.
  const held = useRef(new Set<string>());
  const base = () => latest.current.draft ?? latest.current.at.saved;
  const drawDraft = (next: TableWidths | null) => {
    if (latest.current.draft === null) latest.current.from = latest.current.at;
    if (next === null) held.current = new Set();
    latest.current.draft = next;
    setDraft(next);
  };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const write = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    const { draft: pending, at: now, from } = latest.current;
    if (pending === null) return;
    const { tableId: id, former: old, keys, keysBefore: before } = from;
    // Drawn and put back: nothing was changed, whatever came meanwhile.
    if (samePrefValue(pending, from.saved)) return drawDraft(null);
    // A saved view is written as it is seen; in the preference only what the person moved.
    const moved = from.viewed ? keys : keys.filter((key) => pending[key] !== from.saved[key]);
    const kept = from.viewed ? new Set<string>() : held.current;
    drawDraft(null);
    from.save(
      id,
      (stored) => {
        const known = allWidthsOf(stored);
        // The first width written under the new id takes the old one's along.
        const all = old === undefined || known[old] === undefined ? known : { ...withoutTables(known, [old]), [id]: known[id] ?? known[old] };
        const own: Record<string, number> = { ...withKeysNow(allWidthsOf(all)[id] ?? {}, before) };
        for (const key of moved) {
          const width = pending[key];
          if (kept.has(key) && own[key] !== undefined) continue;
          if (width === undefined) delete own[key];
          else own[key] = width;
        }
        return withTableWidths(all, id, own);
      },
      (now.tableId === id ? now : from).stored,
    );
  }, []);

  const setWidth = useCallback((column: string, width: number) => {
    drawDraft({ ...base(), [column]: clampColumnWidth(width) });
    held.current.delete(column);
  }, []);

  const hold = useCallback((widths: TableWidths) => {
    const next: Record<string, number> = { ...base() };
    const now = Object.entries(widths).filter(([key]) => next[key] === undefined);
    for (const [key, width] of now) next[key] = clampColumnWidth(width);
    drawDraft(next);
    for (const [key] of now) held.current.add(key);
  }, []);

  const commit = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(write, WIDTH_WRITE_DEBOUNCE_MS);
  }, [write]);

  const revert = useCallback((column: string, width: number | undefined) => {
    const next = { ...base() };
    if (width === undefined) delete next[column];
    else next[column] = width;
    // Back where the adjustment began: nothing is left to write.
    const { draft: drawn, at: now, from } = latest.current;
    drawDraft(samePrefValue(next, (drawn === null ? now : from).saved) ? null : next);
  }, []);

  const reset = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    drawDraft(null);
    const { stored: is, tableId: id, former: old, save: put } = latest.current.at;
    put(id, (all) => withoutTables(all, old === undefined ? [id] : [id, old]), is);
  }, []);

  // A write still waiting when the table leaves the screen (a click into a row right after a drag), or when it shows other
  // columns or another view, is made now.
  useEffect(() => () => write(), [write, tableId, keysSig]);

  const on = enabled !== false;
  return { enabled: on, widths: on ? (draft ?? saved) : {}, setWidth, hold, commit, flush: write, revert, reset };
}
