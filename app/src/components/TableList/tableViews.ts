/**
 * THE NAMED VIEWS OF A TABLE (US-G00.17): the columns in their order, their widths, the sort and the filters of the heads
 * under a name. `useTableList` with `views: { kind }` calls both halves; the page's gear draws them (`TableViewsMenu`).
 *
 * WHERE A VIEW LIVES. In the engine's `saved_view`, with the table's id and the entity kind whose reading right decides who
 * sees it. Which view is open is the person's (`tables.open_view`).
 *
 * HOW A CHANGE REACHES IT. While a view is open, its columns, widths, sort and filters stand in for the list's own memory, and
 * what the person changes lies over it, part by part (`viewModel.ts` has the rules, `viewShelf.ts` keeps and sends it). A view of
 * one's own takes a change in once the hand rests or the view is left (`tables.view_changes`: `at_once`). Over a shared view, with
 * `on_top`, after a save that failed, and where somebody changed the same part meanwhile, the change stays where it is until the
 * person takes it over or drops it.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { UNSAFE_LocationContext } from 'react-router-dom';

import { useOptionalWorkspaceId } from '../../app/workspace';
import { CAP, useCan, useCapabilities } from '../../lib/capabilities';
import { type Err } from '../../lib/client';
import { useOptionalClient } from '../../lib/client-context';
import { layoutEntries, viewLayout, withUnknown, type ColumnLayoutApi, type LayoutColumn, type ViewColumns } from '../../lib/columnLayout';
import { COLUMN_WIDTHS_PREF, allWidthsOf, cleanTable, defaultTableId, withKeysNow, type KeysBefore, type WidthStore } from '../../lib/columnWidths';
import { samePrefValue as same, usePref, type PrefValue } from '../../lib/prefs';
import type { HeadStore, HeaderFilterState, HeaderFilterView, HeaderSort } from '../HeaderFilter/useHeaderFilter';
import { clashes, filterPart, going, partOf, shown, type Kept, type May, type Part } from './viewModel';
import { shelfOf, type TableView, type ViewShelf } from './viewShelf';

export type { TableView } from './viewShelf';

export const OPEN_VIEW_PREF = 'tables.open_view';
export const VIEW_CHANGES_PREF = 'tables.view_changes';
/** How long the hand rests before a view of one's own takes a change in. */
export const VIEW_SAVE_MS = 700;
export const MAX_VIEW_NAME = 60;
const OPEN_VIEW_BYTES = 16384;

export interface TableViewsOf {
  /** The entity kind the rows are: its reading right decides who may see and keep views of the list. */
  kind: string;
}

/** Why a name was not kept. */
export type NameProblem = 'empty' | 'taken';

export interface TableViewsApi {
  list: readonly TableView[];
  open: TableView | null;
  /** The open view is not as it is kept: a dot stands at its name. */
  changed: boolean;
  /** The change waits for the person: take it into the view, or drop it. */
  waits: boolean;
  /** No view is open and the columns are not the page's: «Standard» says so, and `drop` puts them back. */
  moved: boolean;
  canShare: boolean;
  /** The person may change the open view itself. */
  canTake: boolean;
  problem: Err | null;
  show: (id: string | null) => void;
  /** Null: kept and open. */
  keep: (name: string) => Promise<NameProblem | Err | null>;
  /** `was`: the name that stood there when the person began. Another one by now is said, not written over. */
  rename: (id: string, name: string, was: string) => Promise<NameProblem | Err | null>;
  share: (id: string, on: boolean) => void;
  openFirst: (id: string, on: boolean) => void;
  remove: (id: string) => void;
  /** The view that can be had back. `waits`: a change of the person's lay over it when somebody removed it; it is offered until they say. `mine`: the person removed it. */
  removed: { id: string; name: string; waits: boolean; mine: boolean } | null;
  restore: () => void;
  setAside: () => void;
  take: () => void;
  drop: () => void;
  /** Takes back the last change the open view took in, on this visit. */
  undo: (() => void) | null;
  /** The view filters a column that is not here (taken off, or not for this person), so its rows are not narrowed by it. */
  idle: boolean;
}

const NONE: readonly TableView[] = [];

/** What this screen draws of a view: an agent may have written more, or what this version does not know. */
const columnsOf = (columns: unknown): string[] => (Array.isArray(columns) ? columns.filter((x): x is string => typeof x === 'string') : []);
function sortOf(sort: unknown): HeaderSort | null {
  const first = Array.isArray(sort) ? (sort[0] as { key?: unknown; dir?: unknown } | null | undefined) : undefined;
  return typeof first?.key === 'string' && (first.dir === 'asc' || first.dir === 'desc') ? { key: first.key, dir: first.dir } : null;
}
function headOf({ filters, sort }: Kept): HeaderFilterState {
  return { filters: Object.fromEntries(Object.entries(filters).filter((f): f is [string, string] => typeof f[1] === 'string' && f[1] !== '')), sort: sortOf(sort) };
}

/** What the person set, as the engine keeps it: word for word the view's own where both draw the same. */
function setTo(kept: Kept, part: 'columns' | 'widths' | 'sort', value: unknown, columns: readonly LayoutColumn[]): readonly [Part, unknown] {
  const drawn = (of: unknown): unknown =>
    part === 'columns' ? layoutEntries(columns, viewLayout(columns, columnsOf(of))).flatMap((e) => (e.on ? [e.key] : [])) : part === 'widths' ? cleanTable(of) : sortOf(of);
  return [part, same(drawn(value), drawn(kept[part])) ? kept[part] : value];
}

/** A name as an eye reads it, the engine's own rule (`nameWord` in `views.ts`). */
const nameWord = (name: string): string =>
  name.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('de-CH');

/** `{ <company>/<table>: <view> }`: '' is the table as the page brings it. A full map drops the tables chosen longest ago. */
export function withOpenView(all: unknown, key: string, id: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof all === 'object' && all !== null && !Array.isArray(all)) for (const [k, v] of Object.entries(all)) if (typeof v === 'string' && k !== key) out[k] = v;
  if (id === null) return out;
  const order = Object.keys(out);
  out[key] = id;
  while (new TextEncoder().encode(JSON.stringify(out)).length > OPEN_VIEW_BYTES && order.length > 0) delete out[order.shift() as string];
  return out;
}

export interface OpenTableView {
  /** Null: the list names no kind, or there is nobody to ask. */
  shelf: ViewShelf | null;
  views: readonly TableView[];
  open: TableView | null;
  /** The views are read, or need not be. */
  ready: boolean;
  setOpen: (id: string | null) => void;
  /** The open view's columns, widths and heads, with the person's changes over them; undefined without one. */
  columns: ViewColumns | undefined;
  widths: WidthStore | undefined;
  head: HeadStore | undefined;
}

const silent = () => () => undefined;

/** The first half: which view the list shows, and what stands in it. */
export function useOpenTableView(tableId: string, of: TableViewsOf | undefined, layoutColumns: readonly LayoutColumn[]): OpenTableView {
  const client = useOptionalClient();
  const workspaceId = useOptionalWorkspaceId();
  const { whoami, status } = useCapabilities();
  const person = whoami?.actor ?? '';
  const kind = of?.kind;
  const [memory, , { status: prefs }] = usePref<string>('tables.filter_memory');
  // Where a change waits, and which view opens, are the person's settings: before they are read nothing is stored or drawn.
  const known = status !== 'loading' && prefs !== 'idle' && prefs !== 'loading';
  const shelf = useMemo(
    () => (kind === undefined || client === null || workspaceId === null || !known ? null : shelfOf(client, { workspaceId, entityKind: kind, tableId }, person)),
    [kind, client, workspaceId, tableId, person, known],
  );
  useSyncExternalStore(shelf?.subscribe ?? silent, shelf?.getVersion ?? (() => 0));
  if (shelf !== null) shelf.headsIn = memory === 'session' ? 'session' : 'local';
  useEffect(() => void shelf?.read(), [shelf]);

  const views = shelf?.views ?? NONE;
  const key = `${workspaceId ?? ''}/${tableId}`;
  const [chosen, saveChosen] = usePref<PrefValue>(OPEN_VIEW_PREF);
  const wanted = (chosen as Record<string, unknown> | null)?.[key];
  const first = views.find((v) => v.first && !v.shared) ?? views.find((v) => v.first);
  const open = (wanted === undefined ? first : views.find((v) => v.id === wanted)) ?? null;
  const latest = useRef({ layoutColumns });
  latest.current = { layoutColumns };
  const setOpen = useCallback((id: string | null) => void saveChosen((now) => withOpenView(now, key, id ?? '') as PrefValue), [saveChosen, key]);
  // The open view is gone: the screen shows «Standard», and not the next first one.
  const id = open?.id ?? null;
  const before = useRef({ shelf, id });
  useEffect(() => {
    const was = before.current;
    // Another company, another person, or a list not read yet: nothing is gone.
    if (was.shelf === shelf && shelf?.views != null && was.id !== null && !views.some((v) => v.id === was.id)) setOpen(null);
    before.current = { shelf, id };
  }, [shelf, id, views, setOpen]);

  const changes = shelf === null || open === null ? undefined : shelf.state(open).changes;
  const over = useMemo((): Pick<OpenTableView, 'columns' | 'widths' | 'head'> => {
    if (shelf === null || open === null || changes === undefined) return { columns: undefined, widths: undefined, head: undefined };
    const now = shown({ kept: open.kept, changes });
    // Asked when the person acts: the view may have moved since this was drawn.
    const kept = () => shelf.views?.find((v) => v.id === open.id) ?? open;
    // `was`: what the page showed when the person began, where that is not now (a width is drawn, and an answer comes).
    const put = (part: 'columns' | 'widths' | 'sort', value: unknown, was?: unknown) => shelf.put(open.id, [[...setTo(kept().kept, part, value, latest.current.layoutColumns), was]]);
    return {
      columns: { id: open.id, columns: columnsOf(now.columns), changed: changes.columns !== undefined, set: (next) => put('columns', next ?? kept().kept.columns) },
      widths: { widths: cleanTable(now.widths), set: (next) => put('widths', next, now.widths) },
      head: {
        id: open.id,
        state: headOf(now),
        set: (next) => {
          const is = headOf(shown(shelf.state(kept())));
          const to = typeof next === 'function' ? next(is) : next;
          const texts = [...new Set([...Object.keys(is.filters), ...Object.keys(to.filters)])].filter((k) => (is.filters[k] ?? '') !== (to.filters[k] ?? ''));
          shelf.put(open.id, [
            ...texts.map((k) => [filterPart(k), to.filters[k] ?? ''] as const),
            setTo(kept().kept, 'sort', to.sort === null ? [] : [to.sort], []),
          ]);
        },
      },
    };
  }, [shelf, open, changes]);
  // Who the person is has to be known first: what waits over a view is theirs.
  const ready = shelf === null ? kind === undefined || client === null || workspaceId === null : shelf.views !== null;
  return { shelf, views, open, ready, setOpen, ...over };
}

/** The second half: what is on screen against what the open view keeps, and every act on the views. */
export function useTableViews(
  at: OpenTableView,
  now: { layout: ColumnLayoutApi; columns: readonly LayoutColumn[]; head: HeaderFilterView<never>; seen: HeaderFilterState; first: string; tableId: string; keysBefore: KeysBefore },
): TableViewsApi | null {
  const { shelf, views, open, setOpen } = at;
  const { layout, columns, head, seen, tableId } = now;
  const canShare = useCan(CAP.manageSavedViews);
  const [mode] = usePref<string>(VIEW_CHANGES_PREF);
  const [allWidths] = usePref<PrefValue>(COLUMN_WIDTHS_PREF);
  const [problem, setProblem] = useState<Err | null>(null);
  const path = useContext(UNSAFE_LocationContext)?.location?.pathname;

  // Only what the heads show goes into a view (`seenState` in `useTableList`), and what the person cleared.
  const may: May = (part, is) =>
    part === 'columns' || part === 'widths' || is === '' || (part === 'sort' ? sortOf(is) === null || seen.sort !== null : Object.keys(seen.filters).some((k) => filterPart(k) === part));
  const id = open?.id ?? null;
  const state = shelf === null || open === null ? null : shelf.state(open);
  const changed = state !== null && going(state, may).length > 0;
  const clash = state !== null && clashes(state, may).length > 0;
  const failed = id === null ? undefined : shelf?.failed[id];
  /** A change to this view goes in by itself: a view of one's own, changed in this window, whose last save did not fail. */
  const atOnce = (of: string | null): boolean => {
    const view = shelf?.views?.find((v) => v.id === of);
    return shelf !== null && view !== undefined && !view.shared && mode !== 'on_top' && shelf.failed[view.id] === undefined && shelf.due.has(view.id);
  };
  const waits = changed && (clash || !atOnce(id));
  const canTake = open !== null && (!open.shared || canShare);

  const latest = useRef({ open, columns, layout, head, seen, may, allWidths, views });
  latest.current = { open, columns, layout, head, seen, may, allWidths, views };

  const here = useRef({ may, atOnce });
  // A view of one's own takes a change in once the hand rests.
  const stamp = changed && !waits ? `${id}|${shelf?.puts}` : '';
  useEffect(() => {
    if (stamp === '' || shelf === null || id === null) return undefined;
    const timer = setTimeout(() => void shelf.save(id, here.current.may), VIEW_SAVE_MS);
    return () => clearTimeout(timer);
  }, [stamp, shelf, id]);
  // Left before that, it takes it in on the way, with what the table still says on its own leaving (a width just drawn).
  useEffect(
    () => () => {
      const left = here.current;
      void Promise.resolve().then(() => (left.atOnce(id) && id !== null ? shelf?.save(id, left.may) : undefined));
    },
    [id, shelf],
  );
  // After the one above: what is said here is of the view that is left until it is.
  useEffect(() => {
    here.current = { may, atOnce };
  });

  if (shelf === null) return null;

  const nameProblem = (name: string, but?: string): NameProblem | null => {
    const word = nameWord(name);
    if (word === '') return 'empty';
    return word === 'standard' || latest.current.views.some((v) => v.id !== but && nameWord(v.name) === word) ? 'taken' : null;
  };
  // Somebody shared a view by that name since the list was read: said at the field, as when this screen knew it.
  const said = (wrong: Err | null): NameProblem | Err | null => (wrong?.error === 'view_name_taken' ? 'taken' : wrong);
  /** An act on the view itself. What went wrong is said in the gear; with a new name at its field. */
  const act = async (of: string, patch: { name?: string; shared?: boolean; isDefault?: boolean }, was?: string): Promise<Err | null> => {
    const wrong = await shelf.act(of, patch, was);
    setProblem(patch.name === undefined ? wrong : null);
    return wrong;
  };
  const { removed } = shelf;
  const filtered = Object.keys(head.state.filters).filter((k) => (head.state.filters[k] ?? '').trim() !== '');
  return {
    list: views,
    open,
    changed,
    waits,
    moved: open === null && layout.changed,
    canShare,
    canTake,
    problem: clash ? ({ ok: false, error: 'view_changed_since' } as Err) : changed && failed !== undefined ? failed : problem,
    show: (to) => {
      setProblem(null);
      setOpen(to);
    },
    keep: async (name) => {
      const wrong = nameProblem(name);
      if (wrong !== null) return wrong;
      const from = latest.current;
      const look = from.open === null ? null : shown(shelf.state(from.open));
      const over = look === null ? null : columnsOf(look.columns);
      const stored = allWidthsOf(from.allWidths);
      const made = await shelf.create({
        name: name.trim(),
        shared: false,
        first: false,
        kept: {
          // A column the view names and this list does not have here (another version, a field of another company) stays in it.
          columns: withUnknown({ on: from.layout.own ?? from.layout.shown, off: [] }, over === null ? null : { on: over, off: [] }, from.columns)?.on ?? [],
          widths: look === null ? withKeysNow(stored[tableId] ?? stored[defaultTableId(path, now.first)] ?? {}, now.keysBefore) : cleanTable(look.widths),
          sort: from.seen.sort === null ? [] : [from.seen.sort],
          filters: from.seen.filters,
        },
      });
      if ('error' in made) return said(made);
      // What went into it has a name now, and nothing else: not a filter on a column nobody sees, not what was changed since.
      if (from.open !== null && look !== null) shelf.drop(from.open.id, (part, is) => from.may(part, is) && same(is, partOf(look, part)));
      else {
        // Without a view the table keeps its columns and widths, and is unfiltered again.
        const { filters, sort } = latest.current.head.state;
        latest.current.head.replaceState({ filters: Object.fromEntries(Object.entries(filters).filter(([k, text]) => from.seen.filters[k] !== text)), sort: same(sort, from.seen.sort) ? null : sort });
      }
      setOpen(made.id);
      if (removed !== null && !removed.waits) shelf.setAside(removed.view.id);
      setProblem(null);
      return null;
    },
    rename: async (of, name, was) => nameProblem(name, of) ?? said(await act(of, { name: name.trim() }, was)),
    // A view taken back from the others opens first for nobody.
    share: (of, shared) => void act(of, { shared, isDefault: false }),
    openFirst: (of, first) => void act(of, { isDefault: first }),
    remove: (of) => void shelf.remove(of).then(setProblem),
    removed: removed === null ? null : { id: removed.view.id, name: removed.view.name, waits: removed.waits, mine: removed.mine },
    restore: () =>
      void shelf.restore(canShare).then((made) => {
        const wrong = made !== null && 'error' in made ? made : null;
        setProblem(wrong);
        if (made !== null && wrong === null) setOpen((made as TableView).id);
      }),
    setAside: () => removed !== null && shelf.setAside(removed.view.id),
    take: () => void (open !== null && shelf.take(open.id, open.kept, latest.current.may)),
    drop: () => (open === null ? layout.reset() : shelf.drop(open.id, latest.current.may)),
    undo: open !== null && canTake && shelf.steps.some((s) => s.id === open.id) ? () => void shelf.undo(open.id, latest.current.may) : null,
    idle: open !== null && filtered.some((k) => !head.enabled || head.sortOnly || !head.columns.some((c) => c.key === k)),
  };
}
