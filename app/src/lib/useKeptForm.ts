/**
 * A form that keeps what somebody types. `useKeptForm` names the form once, `useKept` stands where `useState` stood:
 *
 *   const kept = useKeptForm(workspaceId, 'projects.new', { on: prefill === undefined });
 *   const [name, setName] = useKept(kept, 'name', '');
 *   const [day, setDay] = useKeptBeside(kept, 'day', todayIso);
 *   ...
 *   <form {...kept.mark}> ... <KeptMark form={kept} />
 *   client.call('project_create', { ...content, idempotencyKey: kept.key() });
 *
 * The page neither empties the kept fields nor holds a key of its own: the answer reaches the entry through the client,
 * also when the page was left (`keptEntry.ts` has the rules). A value the page fills in later (a currency read from the
 * books) goes through the third entry, `seed`, never the setter: it is nobody's entry, and it never replaces one.
 *
 * `on: false` (opened with values from elsewhere) keeps nothing over a change of page; the save is still one entry with
 * one key.
 *
 * A change to a stored record: `useKeptForm(ws, 'contacts.edit', { record: { id, stored } })`. The fields start from what the
 * books hold, so only what was changed is kept; beside it lies what the books held when it was typed (`record.was`). The
 * save says what it replaces, and the engine compares (`recordSave.ts`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';

import { kept as thisWindow, type KeptEntry } from './keptEntry';
import { keptName, mendKept, sameEntry, type KeepWhere } from './keptStore';
import { personNow } from './person';
import { usePref } from './prefs';

export interface KeptForm {
  /** Something is held that differs from an empty form. */
  readonly held: boolean;
  /** A save of it may stand in the books: `open` no clear answer, `known` the engine has it otherwise. A page then proposes nothing of its own. */
  readonly doubt: 'open' | 'known' | null;
  /** Spread on the element around the fields: the guard then knows nothing in it can be lost. */
  readonly mark: { 'data-kept'?: '' };
  /** The key of every save of this entry; `as` for a second verb that may take it (the journal's draft). */
  readonly key: (as?: string) => string;
  /** May the second verb `as` take the entry now? */
  readonly offers: (as: string) => boolean;
  /** Asked at the click, before the second verb leaves: another window may have taken the entry meanwhile. */
  readonly takes: (as: string) => boolean;
  /**
   * Does a field stand that no setting asks for, because the entry holds something in it? Once it stood it stays until the
   * entry is stored or let go, also while it is emptied to be typed again.
   */
  readonly stands: (field: string, holds: boolean) => boolean;
  /** The person starts again: every field returns to its start value. */
  readonly discard: () => void;
  /** Takes back the last `discard`, while nothing new has begun; null when there is nothing to take back. */
  readonly undo: (() => void) | null;
  /** The person says that this is another entry than the one in doubt: the fields stay, the key is new. */
  readonly asNew: () => void;
  readonly entry: KeptEntry;
  /** The form of a stored record: `was` is what the books held of each value when it was first changed here; null for a new entry. */
  readonly record: { readonly was: Readonly<Record<string, string>> } | null;
}

interface FormOptions {
  /** false: the form of a stored record, which keeps nothing. */
  on?: boolean;
  sensitive?: boolean;
  /**
   * What an entry point filled in (`/payments/new?amount=...`). Such a form starts from that and is not kept half typed; a
   * save of it that may be in the books is found again by the same entry point.
   */
  prefill?: Readonly<Record<string, string | undefined>>;
  /**
   * The stored record this form changes, and what the books hold of it now, one comparable text per value. `covers`: the
   * values a kept field changes, where they do not have its name (a street changes the address).
   */
  record?: { id: string; stored: Readonly<Record<string, string>>; covers?: Readonly<Record<string, readonly string[]>> } | undefined;
  /**
   * The person let the entry go, took it back or called it a new one: what the page says about its last save goes. `unknown`:
   * a change was let go of which nobody can say whether the books hold it, so the page has to read them.
   */
  onAct?: (unknown: boolean) => void;
}

/** Nothing was shown yet. */
const blank = (value: unknown): boolean => value === '' || value === null || (typeof value === 'object' && Object.keys(value).length === 0);

export function useKeptForm(workspaceId: string | null, formName: string, options: FormOptions = {}): KeptForm {
  const { on = true, sensitive = false, prefill = {}, onAct, record } = options;
  const form = record === undefined ? formName : `${formName}/${record.id}`;
  const filled = JSON.stringify(Object.entries(prefill).filter(([, v]) => v !== undefined));
  const isFilled = filled !== '[]';
  const [pref] = usePref<KeepWhere>('forms.keep_entries');
  const where: KeepWhere = isFilled ? 'ask' : pref === 'browser' && sensitive ? 'window' : pref;
  // Read once per mount: another person is another mount (`PersonGate`).
  const [person] = useState(personNow);
  const own = on && workspaceId !== null && typeof person === 'string' ? keptName(person, workspaceId, isFilled ? `${form}?${filled}` : form) : null;
  const opened = useRef<{ own: string | null; entry: KeptEntry } | null>(null);
  if (opened.current === null || opened.current.own !== own) {
    opened.current = { own, entry: thisWindow.entry(own, where) };
  }
  const { entry } = opened.current;
  entry.where = where;

  // What the books held of each value when it was first changed here; of an untouched one what they hold now.
  const holds = record === undefined ? null : JSON.stringify(record.stored);
  const base = useRef({ entry, was: holds, held: false });
  if (base.current.entry !== entry) base.current = { entry, was: holds, held: false };
  if (record !== undefined) {
    entry.covers = record.covers ?? {};
    // Found again, or taken back: what lies beside the entry. While it is typed, this window knows it.
    const lies = base.current.held ? undefined : entry.besideOf('was');
    const known = JSON.parse(typeof lies === 'string' ? lies : (base.current.was ?? '{}')) as Record<string, string>;
    const touched = new Set(entry.typed.flatMap((name) => record.covers?.[name] ?? [name]));
    // What this form wrote there itself is nobody else's change, however late its answer comes.
    const was = Object.fromEntries(Object.entries(record.stored).map(([name, now]) => [name, touched.has(name) && !entry.owns(name, now) ? (known[name] ?? now) : now]));
    base.current = { entry, was: JSON.stringify(was), held: entry.held };
  }
  const { was } = base.current;
  const isRecord = holds !== null;

  const [, redraw] = useState(0);
  const stood = useRef({ entry, fields: new Set<string>() });
  if (stood.current.entry !== entry) stood.current = { entry, fields: new Set() };
  useEffect(() => entry.attach({ redraw: () => redraw((n) => n + 1), startOver: () => stood.current.fields.clear() }), [entry]);
  useEffect(() => {
    if (!isRecord) return;
    entry.shows('was', () => base.current.was);
  }, [entry, isRecord]);
  const { held, canUndo } = entry;
  // Whether a change to a stored record is in the books is read there, never asked of the person.
  const doubt = isRecord ? null : entry.doubt;
  const keeps = own !== null && where !== 'ask';
  const told = useRef(onAct);
  told.current = onAct;
  return useMemo(() => {
    const act = (what: () => void) => () => {
      const { isOpen } = entry;
      what();
      told.current?.(isOpen && !entry.isOpen);
    };
    return {
      held,
      doubt,
      mark: keeps ? { 'data-kept': '' as const } : {},
      key: (as = '') => (as === '' ? entry.idempotencyKey() : `${entry.idempotencyKey()}:${as}`),
      offers: (as: string) => entry.offers(as),
      takes: (as: string) => entry.takes(as),
      stands: (field: string, holds: boolean) => {
        if (holds) stood.current.fields.add(field);
        return stood.current.fields.has(field);
      },
      discard: act(() => entry.discard()),
      undo: canUndo ? act(() => entry.undo()) : null,
      asNew: act(() => entry.asNew()),
      entry,
      record: was === null ? null : { was: JSON.parse(was) as Record<string, string> },
    };
  }, [held, doubt, canUndo, keeps, entry, was]);
}

interface FieldOptions<T> {
  /** Shapes a held value on the way back, for lines that carry a key made in this window. */
  revive?: (held: T) => T;
  /**
   * Untouched it is nobody's entry, but the form shows it, so it belongs to the entry it stands beside. `anew`: its start is
   * made again with every new entry (today). `stays`: after a save it stands for the next entry (the Kasse's direction).
   */
  beside?: 'anew' | 'stays';
  /** Comes back only with an entry that was sent; of one still being typed the page proposes it again. */
  sentOnly?: boolean;
}

type Field<T> = [T, Dispatch<SetStateAction<T>>, (value: T) => void];

/** One field (or one object, or the list of lines) of a kept form. */
export function useKept<T>(form: KeptForm, name: string, initial: T | (() => T), options: FieldOptions<T> = {}): Field<T> {
  const { entry } = form;
  const { beside } = options;
  const [first] = useState<T>(initial);
  const start = useRef<T>(first);
  const open = (begin: T, tookBack = false): T => {
    if (!tookBack && options.sentOnly === true && entry.state === 'typing') entry.without(name);
    const held = mendKept(begin, entry.field(name) ?? (beside === undefined ? undefined : entry.besideOf(name)));
    if (held === undefined) return begin;
    return options.revive === undefined ? held : options.revive(held);
  };
  const [value, setValue] = useState<T>(() => open(first));
  // One cell per entry: what the form shows of the next one is never taken for this one's.
  const cell = useRef({ now: value });
  const again = useRef(initial);
  again.current = initial;
  const opens = useRef(open);
  opens.current = open;
  // Another company on a page that stays: the field shows that company's entry.
  const shown = useRef(entry);
  if (shown.current !== entry) {
    shown.current = entry;
    start.current = typeof initial === 'function' ? (initial as () => T)() : initial;
    cell.current = { now: open(start.current) };
    setValue(cell.current.now);
  }

  const show = useCallback((made: T) => {
    cell.current.now = made;
    setValue(made);
  }, []);

  const set = useCallback(
    (next: SetStateAction<T>) => {
      const made = typeof next === 'function' ? (next as (prev: T) => T)(cell.current.now) : next;
      show(made);
      entry.type(name, sameEntry(made, start.current) && !entry.sticks(name) ? undefined : made);
    },
    [entry, name, show],
  );

  const seed = useCallback(
    (made: T) => {
      // What stands beside an entry belongs to it: a new morning does not move its day.
      // Typed before the page knew the value (a slow read): nothing stands there yet.
      if (beside !== undefined && entry.held && !blank(cell.current.now)) return;
      const untouched = sameEntry(cell.current.now, start.current);
      start.current = made;
      if (!untouched) return;
      show(made);
      if (beside !== undefined && entry.held) entry.besideMoved();
    },
    [beside, entry, show],
  );

  useEffect(() => {
    const own = cell.current;
    if (beside !== undefined) entry.shows(name, () => own.now);
    return entry.attach({
      redraw: () => undefined,
      reopen: () => show(opens.current(start.current, true)),
      startOver: (stored) => {
        if (beside === 'stays' && stored) start.current = own.now;
        else if (beside !== undefined) start.current = typeof again.current === 'function' ? (again.current as () => T)() : again.current;
        show(start.current);
      },
    });
  }, [entry, name, beside, show]);

  return [value, set, seed];
}

/** A day whose start is TODAY, kept with the entry it stands beside: found again tomorrow, it is still the day the person saw. */
export const useKeptDay = (form: KeptForm, name: string, today: string | (() => string)): Field<string> => useKept<string>(form, name, today, { beside: 'anew' });
