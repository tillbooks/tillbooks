/**
 * WHICH COLUMNS A LIST SHOWS, AND IN WHICH ORDER, per person (D311: every table lets a person choose its columns; D293:
 * with the person's view). One preference, `tables.columns`, a map `{ <table id>: { on, off } }`: the shown columns in
 * their order, the hidden ones. A list under a saved view reads and writes the view's columns instead (`ViewColumns`).
 *
 * WHAT A LIST READS. Only the columns it has now. A column in neither list (new in this version, a custom field added
 * since) keeps its default: shown or hidden as the list declares it, after the column it follows by default. The
 * columns that name the row (`fixed`) are always shown, whatever is stored.
 *
 * ONE PERSON, SEVERAL COMPANIES. The choice is the person's, and a column can exist in one company only (its custom
 * fields). So a stored column the list does not have here is not read, and every write leaves it where it stood.
 *
 * LISTS WITH A COLUMN PREFERENCE OF THEIR OWN (`purchasing.columns`, `assets.columns`, ...) keep it as the store of what
 * is shown, so Meine Einstellungen and an agent still act on it; only the order lives here (`choice`).
 *
 * A COLUMN THE LIST FOLDS (`foldLayout`, S32: it is empty in every row). It stands in the gear and behind «+» like a hidden one, and
 * is stored in neither list: the person did not choose that, so it is back with its first value. Ticked there, it is their choice.
 *
 * A COLUMN THE PAGE'S OWN FILTER TURNS ROUND (`turnLayout`): folded while it says the same in every row, or laid open while the
 * filter asks about it. The gear and «+» turn it back, and all of it is over with the filter: nothing of it is ever stored.
 *
 * PINS («The size decides», `tables.column_room`). A list whose columns may leave the row for want of room says how each one starts:
 * `free` or `pinned`; one that names the row, or that an act below the rows is judged by, is `locked`. Stored is only what the person
 * changed, beside `on` and `off` and untouched by them, so a column that comes later has its own default. Pins are the person's
 * for the list, whichever saved view is open.
 *
 * WHEN IT WRITES. At once, on every tick and every move. A full map drops the lists written longest ago.
 */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';

import { prefDef } from '../../../src/core/customization/prefDefs/index.js';
import type { TableViewsApi } from '../components/TableList/tableViews';
import { samePrefValue, usePref, usePrefsStore, type PrefsAct, type PrefValue } from './prefs';

export const COLUMNS_PREF = 'tables.columns';
const NONE: ReadonlySet<string> = new Set();

/** One list's stored choice. */
export interface StoredLayout {
  on: readonly string[];
  off: readonly string[];
  /** Columns that may leave by default and that the person pinned. */
  pinned?: readonly string[];
  /** Columns that stay by default and that the person let go. */
  unpinned?: readonly string[];
}

/** How a column starts where columns may leave: never, not by default, or free to. */
export type ColumnPin = 'locked' | 'pinned' | 'free';

/** A column as the layout needs it, in the list's default order. */
export interface LayoutColumn {
  key: string;
  label: string;
  /** Names the row: always shown. */
  fixed?: boolean;
  /** Hidden until the person turns it on. */
  hidden?: boolean;
  /** Only in a list whose columns may leave for want of room. */
  pin?: ColumnPin;
}

/** One column in the gear's list, shown or not, in the order the list draws them. */
export interface LayoutEntry {
  key: string;
  label: string;
  fixed: boolean;
  on: boolean;
  /** Not drawn because it says nothing (`foldLayout`), and nobody took it off. */
  folded?: boolean;
  /** It never leaves for want of room. Undefined: no column of this list does. */
  pinned?: boolean;
  /** The person cannot change that. */
  locked?: boolean;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === 'string' && x !== ''))] : [];
}

/** The stored choice of one list, or null when nothing usable is stored. */
export function storedLayout(all: unknown, id: string): StoredLayout | null {
  if (typeof all !== 'object' || all === null || Array.isArray(all)) return null;
  const own = (all as Record<string, unknown>)[id];
  if (typeof own !== 'object' || own === null || Array.isArray(own)) return null;
  const { on, off, pinned, unpinned } = own as { on?: unknown; off?: unknown; pinned?: unknown; unpinned?: unknown };
  const shown = strings(on);
  const hidden = strings(off).filter((key) => !shown.includes(key));
  return orNothing({ on: shown, off: hidden, ...pinsOf(strings(pinned), strings(unpinned)) });
}

/** The pins as they are stored: nothing stands for none. */
const pinsOf = (pinned: readonly string[], unpinned: readonly string[]): Pick<StoredLayout, 'pinned' | 'unpinned'> => {
  const free = unpinned.filter((key) => !pinned.includes(key));
  return { ...(pinned.length > 0 ? { pinned } : {}), ...(free.length > 0 ? { unpinned: free } : {}) };
};
const orNothing = (layout: StoredLayout): StoredLayout | null => (layout.on.length + layout.off.length + (layout.pinned?.length ?? 0) + (layout.unpinned?.length ?? 0) === 0 ? null : layout);

/** The stored choice with one pin set or taken off: only what differs from the column's default is kept. */
export function withPin(stored: StoredLayout | null, key: string, start: ColumnPin, on: boolean): StoredLayout | null {
  const less = (list: readonly string[] | undefined) => (list ?? []).filter((k) => k !== key);
  const pinned = [...less(stored?.pinned), ...(on && start === 'free' ? [key] : [])];
  const unpinned = [...less(stored?.unpinned), ...(!on && start === 'pinned' ? [key] : [])];
  return orNothing({ on: stored?.on ?? [], off: stored?.off ?? [], ...pinsOf(pinned, unpinned) });
}

/** The columns in the order the list draws them, each with whether it shows. */
export function layoutEntries(columns: readonly LayoutColumn[], stored: StoredLayout | null): LayoutEntry[] {
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const entry = (c: LayoutColumn, on: boolean): LayoutEntry => ({ key: c.key, label: c.label, fixed: c.fixed === true, on: on || c.fixed === true });
  if (stored === null) return columns.map((c) => entry(c, c.hidden !== true));
  const out: LayoutEntry[] = stored.on.flatMap((key) => (byKey.has(key) ? [entry(byKey.get(key) as LayoutColumn, true)] : []));
  // Each of the others goes after the column it follows by default: the hidden ones keep their place in the gear, a new
  // column appears where the list declares it.
  columns.forEach((c, i) => {
    if (out.some((e) => e.key === c.key)) return;
    const before = columns.slice(0, i).map((x) => x.key);
    let at = 0;
    out.forEach((e, j) => {
      if (before.includes(e.key)) at = j + 1;
    });
    out.splice(at, 0, entry(c, !stored.off.includes(c.key) && c.hidden !== true));
  });
  return out;
}

/** The columns a saved view shows, as a stored choice; null when it names none. */
export function viewLayout(columns: readonly { key: string }[], shown: readonly string[]): StoredLayout | null {
  return shown.length > 0 ? { on: strings(shown), off: columns.map((c) => c.key).filter((k) => !shown.includes(k)) } : null;
}

/** The entries as they are stored. A folded one is nobody's choice: it stands in neither. */
export function layoutOf(entries: readonly LayoutEntry[]): StoredLayout {
  return { on: entries.filter((e) => e.on).map((e) => e.key), off: entries.filter((e) => !e.on && e.folded !== true).map((e) => e.key) };
}

/**
 * What is written when the list's own columns change: the columns stored for it that it does not have here (another company's
 * custom fields) stay, each after the column it stood after. The pins stay as they are. Null: nothing is left to store.
 */
export function withUnknown(next: StoredLayout | null, stored: StoredLayout | null, columns: readonly { key: string }[]): StoredLayout | null {
  const known = new Set(columns.map((c) => c.key));
  const on = [...(next?.on ?? [])];
  (stored?.on ?? []).forEach((key, i, all) => {
    if (known.has(key)) return;
    const before = all.slice(0, i).reverse().find((k) => on.includes(k));
    on.splice(before === undefined ? 0 : on.indexOf(before) + 1, 0, key);
  });
  const off = [...(next?.off ?? []), ...(stored?.off ?? []).filter((key) => !known.has(key))];
  return orNothing({ on, off, ...pinsOf(stored?.pinned ?? [], stored?.unpinned ?? []) });
}

/**
 * What is stored after «zurücksetzen»: nothing, unless another company's columns stand in the choice. Those keep the place
 * they had among the columns both companies share, so the shared ones are written in their order by default (critic 23.12.2026:
 * the reset in one company moved the other company's own column to the front).
 */
export function resetLayout(stored: StoredLayout | null, columns: readonly LayoutColumn[]): StoredLayout | null {
  const known = new Set(columns.map((c) => c.key));
  const foreign = [...(stored?.on ?? []), ...(stored?.off ?? [])].some((key) => !known.has(key));
  const theirs = (list: readonly string[] | undefined) => (list ?? []).filter((key) => !known.has(key));
  const pins = pinsOf(theirs(stored?.pinned), theirs(stored?.unpinned));
  return foreign ? withUnknown(layoutOf(layoutEntries(columns, null)), stored === null ? null : { on: stored.on, off: stored.off, ...pins }, columns) : orNothing({ on: [], off: [], ...pins });
}

/** The stored order and choice, without the pins, as far as they speak of the columns the list has here. */
function choiceHere(stored: StoredLayout | null, columns: readonly { key: string }[]): StoredLayout | null {
  return stored !== null && columns.some((c) => stored.on.includes(c.key) || stored.off.includes(c.key)) ? { on: stored.on, off: stored.off } : null;
}

/** The entries with their pins, in a list whose columns may leave. */
export function withPins(entries: readonly LayoutEntry[], columns: readonly LayoutColumn[], stored: StoredLayout | null): LayoutEntry[] {
  const start = new Map(columns.map((c) => [c.key, c.pin]));
  return entries.map((e) => {
    const pin = start.get(e.key);
    if (pin === undefined) return e;
    return { ...e, locked: pin === 'locked', pinned: pin === 'locked' || (pin === 'free' ? stored?.pinned?.includes(e.key) === true : stored?.unpinned?.includes(e.key) !== true) };
  });
}

/** The person changed a pin of a column the list has here. */
const pinsChanged = (stored: StoredLayout | null, columns: readonly LayoutColumn[]): boolean =>
  columns.some((c) => (c.pin === 'free' && stored?.pinned?.includes(c.key) === true) || (c.pin === 'pinned' && stored?.unpinned?.includes(c.key) === true));

/** One column shown or hidden. The last shown column and a fixed one stay. */
export function toggled(entries: readonly LayoutEntry[], key: string): LayoutEntry[] {
  const shown = entries.filter((e) => e.on).length;
  return entries.map((e) => (e.key === key && !e.fixed && (!e.on || shown > 1) ? { ...e, on: !e.on, folded: false } : e));
}

/** A click on a column drawn as `drawn` says: what was asked, not a flip. On the stored choice it may stand as wished already. */
function asked(drawn: readonly LayoutEntry[], key: string): (is: readonly LayoutEntry[]) => readonly LayoutEntry[] {
  const on = drawn.find((e) => e.key === key)?.on;
  return (is) => (is.find((e) => e.key === key)?.on === on ? toggled(is, key) : is);
}

/** One column moved to the place of another. A folded one shows there: who gives it a place wants to see it. */
export function movedTo(entries: readonly LayoutEntry[], key: string, overKey: string): LayoutEntry[] {
  const from = entries.findIndex((e) => e.key === key);
  const to = entries.findIndex((e) => e.key === overKey);
  if (from < 0 || to < 0 || from === to) return [...entries];
  const out = [...entries];
  const [row] = out.splice(from, 1);
  const moved = row as LayoutEntry;
  out.splice(to, 0, moved.folded === true ? { ...moved, on: true, folded: false } : moved);
  return out;
}

function maxBytes(): number {
  const schema = prefDef(COLUMNS_PREF)?.schema;
  return schema !== undefined && schema.type === 'json' ? schema.maxBytes : 16384;
}

/** The map with one list set (null: forgotten). It moves to the end; a full map drops the lists written longest ago. */
export function withLayout(all: unknown, id: string, layout: StoredLayout | null, bytes: number = maxBytes()): Record<string, StoredLayout> {
  const out: Record<string, StoredLayout> = {};
  if (typeof all === 'object' && all !== null && !Array.isArray(all)) {
    for (const key of Object.keys(all)) {
      const own = storedLayout(all, key);
      if (own !== null && key !== id) out[key] = own;
    }
  }
  if (layout === null) return out;
  const order = Object.keys(out);
  out[id] = { on: [...layout.on], off: [...layout.off], ...pinsOf(layout.pinned ?? [], layout.unpinned ?? []) };
  while (new TextEncoder().encode(JSON.stringify(out)).length > bytes && order.length > 0) delete out[order.shift() as string];
  return out;
}

export interface ColumnLayoutApi {
  id: string;
  /** Every column in its order, shown or not. */
  entries: readonly LayoutEntry[];
  /** The keys of the shown columns, in their order. */
  shown: readonly string[];
  /** The person's own choice stands, so there is something to put back. */
  changed: boolean;
  toggle: (key: string) => void;
  /** Put a column on another's place (a drag, an arrow). */
  move: (key: string, overKey: string) => void;
  reset: () => void;
  /** The columns the person, or the open view, says something about, shown or not. */
  chosen: ReadonlySet<string>;
  /** By what to do with the stored columns, so it holds on what is read after the click too. `chosen`: the ones the store names. */
  write: (change: (entries: readonly LayoutEntry[], chosen: ReadonlySet<string>) => readonly LayoutEntry[]) => void;
  /** Set or take off a column's pin; only in a list whose columns may leave for want of room. */
  pin?: (key: string, on: boolean) => void;
  /** What shows by the person's own choice, where a filter of the page has turned a column round: a view keeps this. */
  own?: readonly string[];
}

/** The layout with some columns turned round for as long as a filter of the page stands: `back` puts one as it was. */
export function turnLayout(layout: ColumnLayoutApi, keys: ReadonlySet<string>, back: (key: string) => void): ColumnLayoutApi {
  if (keys.size === 0) return layout;
  const turn = (list: readonly LayoutEntry[]) => list.map((e) => (keys.has(e.key) ? { ...e, on: !e.on } : e));
  const entries = turn(layout.entries);
  const write: ColumnLayoutApi['write'] = (change) => layout.write((is, chosen) => turn(change(turn(is), chosen)));
  return {
    ...layout,
    entries,
    shown: entries.filter((e) => e.on).map((e) => e.key),
    own: layout.shown,
    toggle: (key) => (keys.has(key) ? back(key) : write(asked(entries, key))),
    move: (key, overKey) => {
      write((is) => movedTo(is, key, overKey));
      // Who gives a folded column a place wants to see it.
      if (keys.has(key) && entries.some((e) => e.key === key && !e.on)) back(key);
    },
    write,
  };
}

/** The layout with some shown columns folded away: drawn nowhere, and offered like a hidden one. */
export function foldLayout(layout: ColumnLayoutApi, keys: ReadonlySet<string>): ColumnLayoutApi {
  if (keys.size === 0) return layout;
  const fold = (list: readonly LayoutEntry[]) => list.map((e) => (e.on && keys.has(e.key) ? { ...e, on: false, folded: true } : e));
  const entries = fold(layout.entries);
  // A column the person placed themselves keeps its place, folded or not.
  const write: ColumnLayoutApi['write'] = (change) => layout.write((is, chosen) => change(is.map((e) => (e.on && keys.has(e.key) && !chosen.has(e.key) ? { ...e, on: false, folded: true } : e)), chosen));
  return {
    ...layout,
    entries,
    shown: entries.filter((e) => e.on).map((e) => e.key),
    toggle: (key) => write(asked(entries, key)),
    move: (key, overKey) => write((is) => movedTo(is, key, overKey)),
    write,
  };
}

/** A list's own column preference: an array of the optional columns shown, in their order. */
export interface ColumnChoice {
  pref: string;
  /** The columns that preference may name; every other column is the list's own. */
  of: readonly string[];
  /** What it named by default before its default changed: an arrangement stored over those keeps them. */
  before?: readonly string[];
}

/** The columns of the saved view a list shows (US-G00.17), with the person's own change over them. */
export interface ViewColumns {
  id: string;
  columns: readonly string[];
  /** The person's change lies over the view's. */
  changed: boolean;
  /** Null: the view's again. */
  set: (columns: readonly string[] | null) => void;
}

interface Stored {
  entries: LayoutEntry[];
  changed: boolean;
  chosen: ReadonlySet<string>;
}

/** What a list shows by the stored map `all`, and by its own preference `chosen` where it has one. */
function storedEntries(columns: readonly LayoutColumn[], all: unknown, id: string, choice: ColumnChoice | undefined, chosen: unknown): Stored {
  const stored = choiceHere(storedLayout(all, id), columns);
  // After «zurücksetzen» the shared columns stand in their order by default beside another company's: nothing was chosen here.
  const own = stored !== null && JSON.stringify(stored) === JSON.stringify(resetLayout(stored, columns)) ? null : stored;
  const spoken = new Set([...(own?.on ?? []), ...(own?.off ?? [])]);
  if (choice === undefined) return { entries: layoutEntries(columns, own), changed: own !== null, chosen: spoken };
  // The list's own preference says what shows; the order is this map's, or the preference's own when none is stored.
  // A person who arranged the list while it had other defaults stored only the arrangement: it says what they saw.
  const byDefault = samePrefValue(chosen, prefDef(choice.pref)?.default);
  const arranged = (own?.on ?? []).filter((k) => choice.of.includes(k));
  const asBefore = byDefault && choice.before !== undefined && arranged.length === choice.before.length && choice.before.every((k) => arranged.includes(k));
  const on = asBefore ? arranged : strings(chosen).filter((k) => choice.of.includes(k));
  const optional = (c: LayoutColumn) => choice.of.includes(c.key);
  const visible = columns.map((c) => (optional(c) ? { ...c, hidden: !on.includes(c.key) } : c));
  if (own === null) {
    const at = columns.findIndex(optional);
    const base = visible.filter((c) => !optional(c));
    const first = at < 0 ? base.length : columns.slice(0, at).filter((c) => !optional(c)).length;
    const byKey = new Map(visible.map((c) => [c.key, c]));
    const picked = [...on, ...visible.filter((c) => optional(c) && !on.includes(c.key)).map((c) => c.key)].flatMap((k) => (byKey.has(k) ? [byKey.get(k) as LayoutColumn] : []));
    return { entries: layoutEntries([...base.slice(0, first), ...picked, ...base.slice(first)], null), changed: false, chosen: new Set(byDefault ? [] : choice.of) };
  }
  const order = layoutEntries(columns, own).map((e) => (choice.of.includes(e.key) && !e.fixed ? { ...e, on: on.includes(e.key) } : e));
  return { entries: order, changed: true, chosen: spoken };
}

/** One list's columns. `view`: the saved view the list shows holds them in place of the preference. */
export function useColumnLayout(tableId: string, columns: readonly LayoutColumn[], options: { choice?: ColumnChoice; view?: ViewColumns } = {}): ColumnLayoutApi {
  const { choice, view } = options;
  const id = view === undefined ? tableId : `${tableId}@${view.id}`;
  const store = usePrefsStore();
  const [all, save] = usePref<PrefValue>(COLUMNS_PREF);
  // A hook is called every time or never: a list without a preference of its own reads the map twice.
  const [chosen, saveChosen, chosenMeta] = usePref<PrefValue>(choice?.pref ?? COLUMNS_PREF);
  const resetChosen = chosenMeta.reset;
  const sig = JSON.stringify([columns, choice?.of ?? null, choice === undefined ? null : chosen, view === undefined ? null : [view.columns, view.changed], storedLayout(all, id), storedLayout(all, tableId)]);

  const { entries, changed, chosen: said } = useMemo((): Stored => {
    const pins = storedLayout(all, tableId);
    if (view !== undefined) return { entries: withPins(layoutEntries(columns, viewLayout(columns, view.columns)), columns, pins), changed: view.changed, chosen: new Set(columns.map((c) => c.key)) };
    const is = storedEntries(columns, all, id, choice, chosen);
    return { ...is, entries: withPins(is.entries, columns, pins), changed: is.changed || pinsChanged(pins, columns) };
    // `sig` is everything read here, by value.
  }, [sig, id]);

  const latest = useRef({ all, chosen, entries, choice, id, columns, view });
  latest.current = { all, chosen, entries, choice, id, columns, view };
  /** Both preferences in one act; without the shared store (a control on its own in a test) each in its own. */
  const act = useCallback(
    (run: PrefsAct) => {
      if (store !== null) return void store.change(run);
      const { all: map, chosen: list } = latest.current;
      run({
        get: (key) => (key === COLUMNS_PREF ? map : list),
        set: (key, value) => void (key === COLUMNS_PREF ? save(value) : saveChosen(value)),
        reset: () => void resetChosen(),
      });
    },
    [store, save, saveChosen, resetChosen],
  );
  const write = useCallback(
    (change: (entries: readonly LayoutEntry[], chosen: ReadonlySet<string>) => readonly LayoutEntry[]) => {
      const now = latest.current;
      const { view: over, choice: own } = now;
      if (over !== undefined) return over.set(withUnknown(layoutOf(change(now.entries, NONE)), { on: over.columns, off: [] }, now.columns)?.on ?? []);
      act((at) => {
        const is = at.get(COLUMNS_PREF);
        const { entries: before, chosen: spoken } = storedEntries(now.columns, is, now.id, own, own === undefined ? null : at.get(own.pref));
        const next = change(before, spoken);
        at.set(COLUMNS_PREF, withLayout(is, now.id, withUnknown(layoutOf(next), storedLayout(is, now.id), before)) as unknown as PrefValue);
        if (own === undefined) return;
        // A folded one is still wished for.
        const named = (of: readonly LayoutEntry[]) => of.filter((e) => (e.on || e.folded === true) && own.of.includes(e.key)).map((e) => e.key);
        if (JSON.stringify(named(next)) === JSON.stringify(named(before))) return;
        // What is chosen but cannot be shown here (no margin in this company) stays chosen: the choice holds for every company.
        const elsewhere = strings(at.get(own.pref)).filter((key) => own.of.includes(key) && !before.some((e) => e.key === key));
        at.set(own.pref, [...named(next), ...elsewhere]);
      });
    },
    [act],
  );

  const pin = useCallback(
    (key: string, on: boolean) => {
      const start = latest.current.columns.find((c) => c.key === key)?.pin;
      if (start === undefined || start === 'locked') return;
      act((at) => {
        const is = at.get(COLUMNS_PREF);
        at.set(COLUMNS_PREF, withLayout(is, tableId, withPin(storedLayout(is, tableId), key, start, on)) as unknown as PrefValue);
      });
    },
    [act, tableId],
  );

  return {
    id,
    entries,
    pin,
    shown: useMemo(() => entries.filter((e) => e.on).map((e) => e.key), [entries]),
    changed: changed || (choice !== undefined && !chosenMeta.isDefault),
    toggle: useCallback((key: string) => write(asked(latest.current.entries, key)), [write]),
    move: useCallback((key: string, overKey: string) => write((is) => movedTo(is, key, overKey)), [write]),
    reset: useCallback(() => {
      const now = latest.current;
      if (now.view !== undefined) return now.view.set(null);
      act((at) => {
        const is = at.get(COLUMNS_PREF);
        at.set(COLUMNS_PREF, withLayout(is, now.id, resetLayout(storedLayout(is, now.id), now.columns)) as unknown as PrefValue);
        if (now.choice !== undefined) at.reset(now.choice.pref);
      });
    }, [act]),
    chosen: said,
    write,
  };
}

// --- the columns without room, by list -----------------------------------------------------------------------

const roomless = new Map<string, string>();
const roomListeners = new Set<() => void>();
const onRoom = (listener: () => void) => (roomListeners.add(listener), () => void roomListeners.delete(listener));

/** The table on screen says which of its columns have no room now, by key. */
export function tellRoomless(id: string, keys: readonly string[]): void {
  const now = keys.join('\n');
  if ((roomless.get(id) ?? '') === now) return;
  if (now === '') roomless.delete(id);
  else roomless.set(id, now);
  for (const listener of [...roomListeners]) listener();
}

/** The columns of a list that are on and have no room now. */
export function useRoomless(id: string): ReadonlySet<string> {
  const now = useSyncExternalStore(onRoom, () => roomless.get(id) ?? '');
  return useMemo(() => (now === '' ? NONE : new Set(now.split('\n'))), [now]);
}

// --- the lists on screen, for the page's gear ---------------------------------------------------------------

/** A list on screen that offers its columns in the page's gear. */
export interface MountedList {
  api: ColumnLayoutApi;
  /** The list's name, told only when a page shows several. */
  name: string;
  /** The list's named views (US-G00.17); null: it has none. */
  views: TableViewsApi | null;
  /** The page shows the names of the views itself (`useViewNames`), so its gear does not. */
  namesOnPage?: boolean;
}

const lists = new Map<string, MountedList>();
const listeners = new Set<() => void>();
let snapshot: readonly MountedList[] = [];

function publish(): void {
  snapshot = [...lists.values()];
  for (const listener of [...listeners]) listener();
}

export function publishList(id: string, list: MountedList): void {
  lists.set(id, list);
  publish();
}

export function withdrawList(id: string): void {
  if (lists.delete(id)) publish();
}

export function useMountedLists(): readonly MountedList[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => snapshot,
  );
}
