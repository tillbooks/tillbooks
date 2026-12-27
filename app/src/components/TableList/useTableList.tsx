/**
 * EVERY LIST OF THE STUDIO, IN A FEW LINES (D311, owner 22.12.2026: every table sorts, filters and lets a person set its
 * widths and columns). A page names its columns and hands over its rows; `useTableList` answers one `list`:
 *
 *     const list = useTableList({ id: 'reason-codes', columns, rows, rowKey: (r) => r.id, loads: 'all' });
 *     <SurfaceHeader title={...} {...list.count} actions={<TableGear />} />
 *     <DataTable list={list} caption={...} loading={loading} />
 *
 * What a column's `kind` settles, so that a page says only what is special: how the value is drawn, where it stands, how it
 * sorts (an amount and a date by value, a text in German order with umlauts, blanks last), what its funnel offers. The
 * column marked `name` names the row: it always shows, takes the spare width and is the row's header for a screen reader.
 *
 * The pieces are the ones every list already had: the head of D262 (`useHeaderFilter`), the widths (`columnWidths`), the
 * columns (`columnLayout`), `DataTable`. `docs/ux/tables-howto.md` says how to move a list.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { formatDate, formatMoney, useT } from '../../i18n';
import { foldLayout, publishList, turnLayout, useColumnLayout, withdrawList, type ColumnChoice, type ColumnLayoutApi, type ColumnPin, type LayoutColumn } from '../../lib/columnLayout';
import { useMaySee, type Right } from '../../lib/capabilities';
import type { KeysBefore, WidthStore } from '../../lib/columnWidths';
import { compileHeaderQuery, type HeaderValue } from '../../lib/headerQuery';
import { plainNumber } from '../../lib/plainNumber';
import type { ColumnAlign, DataTableColumn, DataTableFooterCell, FigureLine, DataTableGroup } from '../DataTable';
import { useHeaderFilter, type HeaderBucket, type HeaderColumn, type HeaderFilterState, type HeaderFilterView, type HeaderSort, type HeaderValueEntry } from '../HeaderFilter/useHeaderFilter';
import { usePref } from '../../lib/prefs';
import { HeadCurrency, SignedAmount } from '../SignedAmount';
import { isCustomColumn, useCustomColumns, type CustomFieldsOf } from './customFields';
import { editable } from './cellActs';
import { EditCell, type ColumnEdit, type ReadAgain } from './EditCell';
import { ListForm } from './listForm';
import { ALL, type TableLoads } from './loads';
import { useOpenTableView, useTableViews, type TableViewsApi, type TableViewsOf } from './tableViews';

/** What a column holds. `status` reads like `category`: a word of a short list, already in the person's language. */
export type TableKind = 'text' | 'category' | 'status' | 'date' | 'amount' | 'number' | 'account';

export interface TableColumn<Row> {
  key: string;
  /** The key it had before this list was on the shared table: the width a person set then stands under it. */
  keyBefore?: string;
  /** The column's name, already translated. */
  header: string;
  /** What the name leaves out (the span an archive covers), on hover and focus of the head. */
  tip?: string;
  /** Default `text`. */
  kind?: TableKind;
  /**
   * What the column sorts and filters by, and what it draws unless `render` says otherwise: a text or a list of texts, an ISO
   * date, a number, `{ minor, currency }`, `{ number, name }`; null, undefined and '' are blank. By default `row[key]`.
   */
  value?: (row: Row) => HeaderValue | undefined;
  /** The cell, when the value alone is not what it shows (a status with its glyph, a link). */
  render?: (row: Row) => ReactNode;
  /** Names the row: always shown, first by default, gives way when the row has too little room. One per list, two when a number and a name do. */
  name?: boolean;
  /** No one can hide it: what is typed or said there is part of what an act sends (a part payment, an own day). */
  always?: boolean;
  /** Not shown until the person turns it on in the gear. */
  hidden?: boolean;
  /**
   * Somebody read this cell, and the row can be judged without it: the column may leave the row for want of room («The size decides»,
   * in a list with `rest`). Never a credit, a payment, a due day, a person in charge, a state, a reason, a warning, a sum, or an
   * amount that is owed, paid or asked for. Every column without it is pinned: forgetting this costs room, never a fact.
   */
  plain?: boolean;
  /** In a list with `acts`: what is done there is not judged by this column. Without it the column never leaves. */
  spare?: boolean;
  /**
   * In a card, where a row has no two lines: when not even the columns that never leave fit, this one stands below the name. Only for a
   * column that is not `plain`, in a list with `rest`.
   */
  under?: boolean;
  /** The right to see it. Without it the list does not have the column: no head, no filter, no name in the gear, «+» or a view. */
  needs?: Right;
  /** Amounts and numbers: the sum of the rows shown, under the table. */
  total?: boolean;
  /**
   * The value only means something in the list's own order (a running balance, a rank): it neither sorts nor filters, and the
   * cell is empty while the list is sorted or filtered otherwise.
   */
  ownOrder?: boolean;
  /** An input or a button: no sort, no filter. */
  control?: boolean;
  /**
   * The cell is changed where it stands: what it takes, the right for it and the act that stores it (`EditCell.tsx`). Not on a
   * `name` column, whose text opens the row. Never on what is booked, counted or calculated.
   */
  edit?: ColumnEdit<Row>;
  /** `false`: its head does not sort. */
  sortable?: boolean;
  /** `false`: it sorts and has no funnel: every row has a value of its own there (a day, a name, a count). */
  filterable?: boolean;
  /** The older word for `filterable: false`. */
  sortOnly?: boolean;
  /** The words for a blank value in the funnel's list. */
  blankLabel?: string;
  /** The row's entry in the funnel's list, when it is not the value itself. */
  bucket?: (row: Row) => HeaderBucket;
  /** A word with a place in a row of words (a stage, an urgency): the list sorts by it, not by the alphabet. Null is last. */
  order?: (row: Row) => number | null;
  align?: ColumnAlign;
  /** Its place when a row stands on two lines (`DataTableColumn.line`). */
  line?: 'amount' | 'end' | 'named';
  /** The width in px the page gives it, until the person drags it. Left out: as wide as its content. */
  width?: number;
  /** This column gives way instead of the first `name` one, when the row has too little room. */
  fill?: boolean | string;
  /** The page has not read this column's values (it reads them only while it shows): no view that filters by it is counted. */
  unread?: boolean;
  /**
   * A filter of the page itself stands: `away`, the column says the same in every row, or `shown`, the filter asks about it. The
   * person turns it back in the gear or with «+»; with the filter it is over (`turnLayout`).
   */
  meanwhile?: 'away' | 'shown';
  /** Its values were asked for and did not come: the list says so above its rows and offers to read again; the column folds meanwhile. */
  readAgain?: () => void;
}

export interface TableListOptions<Row> {
  /** The list's own name, for the person's widths, columns, filters and sort. Never change it. */
  id: string;
  /** The filters' own memory, when they name things of one company only (`assets.register.<workspace>`). Left out: `id`. */
  headId?: string;
  /** What the gear calls the list when a page shows several. */
  name?: string;
  columns: readonly TableColumn<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  /** Whether every row is here (`loads.ts`): a sort over a part of the rows is a wrong answer. */
  loads: 'all' | TableLoads;
  /** The page's own search or facet, which the heads do not cover: false hides the row. The count says so. */
  keep?: (row: Row) => boolean;
  /** Groups the rows shown, after the sort and the filter. */
  group?: (rows: readonly Row[]) => DataTableGroup<Row>[];
  /**
   * A statement: lines that are no rows, before and after them, and its own foot. Nothing here sorts or filters, so each figure is
   * the engine's for the whole statement, and the words of the foot say so while a filter hides rows (`docs/ux/tables-howto.md`).
   */
  fixed?: (at: { rows: readonly Row[]; narrowed: boolean; sorted: boolean }) => FixedLines;
  /**
   * THE SWITCHES OF A LIST (docs/ux/tables-howto.md «The standard»). Left out, a list can everything: a page only says what it
   * must not, and the register says why. `sortable: false`: the order of the rows has a meaning (the lines of an order).
   */
  sortable?: boolean;
  /** `false`: an act takes every row (a run that books whole), so none may be out of sight. */
  filterable?: boolean;
  /** `false`: the columns are the form's own; the page's gear leaves the list out. */
  configurable?: boolean;
  /** Reads the rows again without a skeleton, shows them and answers them: a list whose cells change (`TableColumn.edit`) needs it. */
  again?: ReadAgain<Row>;
  /** The older word for `filterable: false`. */
  sortOnly?: boolean;
  /** `false`: a list that is another one each time it opens (the invoices of one customer): its filter and sort end with it. */
  remember?: boolean;
  /** The order the rows come in, when one column names it: its head shows a quiet arrow. */
  defaultSort?: HeaderSort;
  /** The list's own preference for its optional columns (`purchasing.columns`), which stays in force. */
  choice?: ColumnChoice;
  /**
   * Where a person finds a column that has no room («The size decides», `docs/planning/design/size-decides.md`): `page`, every row
   * leads to a page or a panel that shows each `plain` column; `opened`, every row opens below itself (`expand`), and the columns stand
   * first in the opened part. Left out: no column ever leaves for want of room.
   */
  rest?: 'page' | 'opened';
  /** The list pays, books, approves, sends or takes in, in its rows or below them: a column without `spare` never leaves. */
  acts?: boolean;
  /** The list has named views (US-G00.17): the page's gear keeps and opens them. */
  views?: TableViewsOf;
  /** The page shows the names of the views itself (`useViewNames`): tabs, a menu at the title or a column. Its gear leaves them out. */
  namesOnPage?: boolean;
  /** Every row a view can show, when `rows` leaves some out (folded behind another): the counts of the views look at these. */
  whole?: readonly Row[];
  /** The entity's custom fields as columns, hidden until the person turns one on. */
  customFields?: CustomFieldsOf<Row>;
  /** With `asked`: a column's values from the engine. */
  valuesOf?: (key: string, state: HeaderFilterState) => HeaderValueEntry[] | null;
}

/** What `fixed` answers. */
export interface FixedLines {
  first?: readonly FigureLine[];
  last?: readonly FigureLine[];
  foot?: Omit<FigureLine, 'key'>;
}

export interface TableList<Row> {
  id: string;
  /** The first column the list declares: a table without an id of its own is stored under it. */
  first: string;
  /** `TableColumn.keyBefore`, by the key now. */
  keysBefore: KeysBefore;
  /** The columns shown, in the person's order. */
  columns: DataTableColumn<Row>[];
  /** The rows shown: filtered and sorted. Every other form of the list (cards on a phone, a narrow list) draws these. */
  rows: Row[];
  groups: DataTableGroup<Row>[] | undefined;
  /** Every row loaded, whatever is filtered. */
  every: readonly Row[];
  rowKey: (row: Row) => string;
  /** The heads' state. `view.state` names only what the heads show: a filter on a hidden column waits until the column is back. */
  view: HeaderFilterView<Row>;
  /** For `SurfaceHeader`: the rows shown, and out of how many. */
  count: { count: number; countOf: number };
  /** The sums under the table, of the rows shown. */
  footer: DataTableFooterCell[] | undefined;
  /** The lines of a statement. */
  fixed: FixedLines | undefined;
  loads: TableLoads;
  /** The rest is still being read and the person sorts or filters: nothing is shown until every row is here. */
  waiting: boolean;
  /** Columns shown whose values could not all be read, by name: `DataTable` says so and offers to read them again. */
  unread: { names: string[]; retry: () => void } | null;
  layout: ColumnLayoutApi;
  /** The person chooses its columns: the gear lists them and «+» stands after the last head. */
  configurable: boolean;
  /** The columns changed in their cells (for who may) and how the rows are read again; null: none. */
  cellEdits: { edits: ReadonlyMap<string, ColumnEdit<Row>>; again: ReadAgain<Row> } | null;
  /** Where a person finds a column without room. */
  rest?: 'page' | 'opened' | undefined;
  /** Columns may leave the row for want of room; undefined: none ever does. */
  leaving: { pinned: ReadonlySet<string>; under: ReadonlySet<string>; kept: ReadonlySet<string>; view: string } | undefined;
  /** The open view's widths; undefined without one. */
  widths: WidthStore | undefined;
  /** Every row's value per shown column, for the widths of a long list. */
  values: readonly ((row: Row) => HeaderValue)[];
  /** The list's named views, for the gear; null when it has none. */
  views: TableViewsApi | null;
  /** The views are read (or there are none to read). */
  viewsReady: boolean;
  /** How many rows a view shows; null while this window does not know (a column it filters by is not read, or not here). */
  countView: (filters: Readonly<Record<string, unknown>>) => number | null;
}

const FIGURES = new Set<TableKind>(['amount', 'number']);

/** Does a head on screen say this column's filter, or its sort? */
const shownHead = <Row,>(heads: readonly HeaderColumn<Row>[], key: string, how: 'filterable' | 'sortable', naming: boolean): boolean =>
  (naming && isCustomColumn(key)) || heads.some((c) => c.key === key && c[how] !== false);
/** The state as the heads show it: a filter or a sort nobody sees and nobody can take away reaches neither the engine nor a saved view. */
function seenState<Row>(state: HeaderFilterState, heads: readonly HeaderColumn<Row>[], filters: boolean, naming: boolean): HeaderFilterState {
  const seen = (key: string, how: 'filterable' | 'sortable') => shownHead(heads, key, how, naming);
  return {
    filters: Object.fromEntries(Object.entries(state.filters).filter(([key]) => filters && seen(key, 'filterable'))),
    sort: state.sort !== null && seen(state.sort.key, 'sortable') ? state.sort : null,
  };
}

/** What a cell shows when the page draws nothing of its own. */
function drawn(kind: TableKind, value: HeaderValue): ReactNode {
  if (value === null || value === '') return null;
  if (kind === 'date') return typeof value === 'string' ? formatDate(value) : null;
  if (typeof value === 'number') return plainNumber(value);
  if (typeof value === 'string') return value;
  if ('minor' in value) return <SignedAmount minor={value.minor} currency={value.currency} plus={false} spaced />;
  if ('number' in value) return `${value.number} ${value.name}`.trim();
  return value.filter((x) => x !== '').join(', ');
}

/** A value in words, for a screen reader. */
function wordsOf(kind: TableKind, value: HeaderValue): string {
  if (value !== null && typeof value === 'object' && 'minor' in value) return formatMoney(value.minor, value.currency);
  return String(drawn(kind, value) ?? '');
}

/** The sum of a column over the rows shown: per currency for amounts. Null when no row has a value. */
function sumOf<Row>(rows: readonly Row[], valueOf: (row: Row) => HeaderValue, unit: string | undefined): ReactNode {
  const money = new Map<string, number>();
  let plain: number | null = null;
  for (const row of rows) {
    const v = valueOf(row);
    if (typeof v === 'number') plain = (plain ?? 0) + v;
    else if (v !== null && typeof v === 'object' && 'minor' in v) money.set(v.currency, (money.get(v.currency) ?? 0) + v.minor);
  }
  if (money.size > 0) {
    return [...money].map(([currency, minor]) => (
      <span key={currency} className="table-list__sum">
        {currency === unit ? formatMoney(minor, currency).slice(currency.length + 1) : formatMoney(minor, currency)}
      </span>
    ));
  }
  // Quantities carry decimals: 0.1 + 0.2 reads 0.3.
  return plain === null ? null : plainNumber(Number(plain.toFixed(6)));
}

/** The head names the currency, so the figures leave it out. On a phone no head stands: each figure says its own. */
function InHead({ unit, children }: { unit: string; children: ReactNode }) {
  return <HeadCurrency.Provider value={useContext(ListForm) === 'phone' ? null : unit}>{children}</HeadCurrency.Provider>;
}

/** The one currency of an amount column, over every row that has an amount; undefined when they differ or none has one. */
export function oneCurrency<Row>(rows: readonly Row[], valueOf: (row: Row) => HeaderValue): string | undefined {
  let one: string | undefined;
  for (const row of rows) {
    const v = valueOf(row);
    if (v === null || typeof v !== 'object' || !('minor' in v)) continue;
    if (one !== undefined && one !== v.currency) return undefined;
    one = v.currency;
  }
  return one;
}

const nothing = (cell: ReactNode): boolean => cell === null || cell === undefined || cell === false || cell === '';
const NO_KEYS: ReadonlySet<string> = new Set();
const keysOf = (lines: string): ReadonlySet<string> => (lines === '' ? NO_KEYS : new Set(lines.split('\n')));

/**
 * The columns that say nothing in any row the list can show: no value, and a cell that draws nothing («fehlt» says something).
 * While rows or a column's values are still being read nobody knows that yet: then only what was so before stays so.
 */
function useBlankColumns<Row>(columns: readonly TableColumn<Row>[], rows: readonly Row[], loads: TableLoads): ReadonlySet<string> {
  const before = useRef<ReadonlySet<string>>(NO_KEYS);
  const known = loads.complete && !loads.reading && !loads.asked;
  return useMemo(() => {
    if (rows.length === 0 || loads.asked) return NO_KEYS;
    const blank = columns.filter((c) => {
      if (c.name === true || c.always === true || c.hidden === true || c.control === true || c.ownOrder === true || c.header === '') return false;
      if ((!known || c.unread === true) && !before.current.has(c.key)) return false;
      const read = valueReader(c);
      return rows.every((row) => {
        const value = read(row);
        return (value === null || (Array.isArray(value) && value.every((x) => x === ''))) && nothing(c.render?.(row));
      });
    });
    before.current = new Set(blank.map((c) => c.key));
    return before.current;
  }, [columns, rows, known, loads.asked]);
}

export function useTableList<Row>(options: TableListOptions<Row>): TableList<Row> {
  const { id, columns: own, rows: every, rowKey, keep, group, defaultSort, choice, again, sortable = true, configurable = true } = options;
  const sortOnly = options.sortOnly === true || options.filterable === false;
  const t = useT();
  const loads = options.loads === 'all' ? ALL : options.loads;

  // The custom fields join the list's own columns; their values are read once one of them shows.
  const custom = useCustomColumns(options.customFields, every);
  const may = useMaySee();
  const all = useMemo(() => {
    const seen = own.every((c) => may(c.needs)) ? own : own.filter((c) => may(c.needs));
    return custom.columns.length === 0 ? seen : [...seen, ...custom.columns];
  }, [own, custom.columns, may]);

  // «The size decides»: which columns may leave the row for want of room (`tables.column_room`).
  const [columnRoom] = usePref<string>('tables.column_room');
  const leaves = options.rest !== undefined && columnRoom !== 'all';
  const acts = options.acts === true;
  const layoutColumns = useMemo(() => all.map((c): LayoutColumn => ({ key: c.key, label: c.header, fixed: c.name === true || c.always === true, hidden: c.hidden === true, ...(leaves ? { pin: pinOf(c, acts) } : {}) })), [all, leaves, acts]);
  const keysBefore = useMemo(() => Object.fromEntries(all.flatMap((c) => (c.keyBefore === undefined ? [] : [[c.key, c.keyBefore]]))), [all]);
  const at = useOpenTableView(id, options.views, layoutColumns);
  // Under a view the view says what shows, not the list's own preference.
  const asked = useColumnLayout(id, layoutColumns, at.columns === undefined ? { choice } : { view: at.columns });
  const { shown } = asked;
  const need = custom.need;
  useEffect(() => need(shown), [need, shown]);

  // What a filter of the page turns round, but for what the person turned back since it stands.
  const [turnedBack, setTurnedBack] = useState<ReadonlySet<string>>(NO_KEYS);
  const turnBack = useCallback((key: string) => setTurnedBack((now) => new Set([...now, key])), []);
  const standing = all.filter((c) => c.meanwhile !== undefined).map((c) => c.key).join('\n');
  useEffect(() => setTurnedBack((now) => (now.size === 0 ? now : new Set([...now].filter((key) => standing.split('\n').includes(key))))), [standing]);
  const called = all.filter((c) => c.meanwhile === 'shown' && !turnedBack.has(c.key) && !shown.includes(c.key)).map((c) => c.key).join('\n');

  const on = useMemo(() => {
    const byKey = new Map(all.map((c) => [c.key, c]));
    const also = called.split('\n');
    return asked.entries.flatMap((e) => ((e.on || also.includes(e.key)) && byKey.has(e.key) ? [byKey.get(e.key) as TableColumn<Row>] : []));
  }, [all, asked.entries, called]);

  // Only a list that filters here needs the values here: the engine answers by its own, whatever this window could read.
  const unreadFields = custom.retry !== null && !loads.asked;
  const heads = useMemo(
    () =>
      on
        // A field whose values did not all come neither sorts nor filters: a part of them gives a wrong answer.
        .filter((c) => c.header !== '' && !(unreadFields && isCustomColumn(c.key)))
        .map((c): HeaderColumn<Row> => {
          const kind = c.kind ?? 'text';
          const still = c.ownOrder === true || c.control === true;
          return {
            key: c.key,
            label: c.header,
            ...(c.tip !== undefined ? { tip: c.tip } : {}),
            kind: kind === 'status' ? 'category' : kind,
            value: valueReader(c),
            ...(c.bucket !== undefined ? { bucket: c.bucket } : {}),
            ...(c.order !== undefined ? { order: c.order } : {}),
            ...((c.align ?? (FIGURES.has(kind) ? 'end' : 'start')) === 'end' ? { align: 'end' as const } : {}),
            sortable: !still && sortable && c.sortable !== false,
            filterable: !still && c.sortOnly !== true && c.filterable !== false,
            ...(c.blankLabel !== undefined ? { blankLabel: c.blankLabel } : {}),
          };
        }),
    [on, unreadFields, sortable],
  );

  const keptRows = useMemo(() => (keep === undefined ? every : every.filter(keep)), [every, keep]);
  // The same object while it says the same, so a page that reads by it does not read again for a column that moved.
  const held = useRef<HeaderFilterState>({ filters: {}, sort: null });
  const head = useHeaderFilter(keptRows, heads, {
    id: options.headId ?? id,
    ...(at.head !== undefined ? { over: at.head } : {}),
    // A filter nobody sees is not taken away by a hand that did not mean it: it stands in the view, and for the others too.
    clears: (key) => shownHead(heads, key, 'filterable', custom.naming),
    mode: loads.asked ? 'server' : 'client',
    ...(sortOnly ? { sortOnly } : {}),
    ...(options.remember === false ? { remember: false } : {}),
    ...(defaultSort !== undefined ? { defaultSort } : {}),
    ...(options.valuesOf !== undefined ? { valuesOf: (key: string) => options.valuesOf?.(key, held.current) ?? null } : {}),
  });
  const { rows } = head;
  const seen = head.view.enabled ? seenState(head.view.state, heads, !sortOnly, custom.naming) : { filters: {}, sort: null };
  if (JSON.stringify(seen) !== JSON.stringify(held.current)) held.current = seen;
  const state = held.current;

  // S32: a column that is empty in every row is not laid open. Never one the person or the view chose, nor one that filters or sorts.
  const [emptyColumns] = usePref<string>('tables.empty_columns');
  // One that can be filled in its cell is no blank column: it is where the first value goes.
  const [editCells] = usePref<string>('tables.edit_cells');
  const editOf = useCallback((c: TableColumn<Row>) => (again !== undefined && editCells !== 'off' && c.name !== true && c.edit !== undefined && may(c.edit.needs) ? c.edit : undefined), [again !== undefined, editCells, may]);
  const cellEdits = useMemo(() => {
    const edits = new Map(own.flatMap((c) => (c.edit === undefined || c.name === true ? [] : [[c.key, c.edit] as const])));
    return again === undefined || edits.size === 0 ? null : { edits, again };
  }, [own, again]);
  const still = useMemo(() => all.filter((c) => editOf(c) === undefined), [all, editOf]);
  const blank = useBlankColumns(still, options.whole ?? every, loads);
  const free = on.filter((c) => (head.view.state.filters[c.key] ?? '').trim() === '' && head.view.state.sort?.key !== c.key && c.meanwhile !== 'shown');
  // A filter of the page says for every row what the column would: turned back by the gear or «+», never stored.
  const said = free.filter((c) => emptyColumns !== 'show' && c.meanwhile === 'away' && !turnedBack.has(c.key)).map((c) => c.key).join('\n');
  const away = free.filter((c) => emptyColumns !== 'show' && (blank.has(c.key) || c.readAgain !== undefined) && !asked.chosen.has(c.key)).map((c) => c.key).join('\n');
  const layout = useMemo(() => {
    const empty = keysOf(away);
    const turned = keysOf([said, called].filter((x) => x !== '').join('\n'));
    return turnLayout(foldLayout(asked, new Set([...empty].filter((key) => !turned.has(key)))), turned, turnBack);
  }, [asked.entries, asked.changed, asked.id, asked.write, asked.reset, away, said, called, turnBack]);
  const folded = useMemo(() => new Set([...keysOf(away), ...keysOf(said)]), [away, said]);
  const visible = useMemo(() => on.filter((c) => !folded.has(c.key)), [on, folded]);
  const view: HeaderFilterView<Row> = { ...head.view, state, columns: folded.size === 0 ? head.view.columns : head.view.columns.filter((c) => !folded.has(c.key)) };
  // A column that filters, sorts, is asked about by the page's own filter or was turned back by hand does not leave now.
  const openView = at.open?.id ?? '';
  const pinnedKeys = leaves ? asked.entries.filter((e) => e.pinned === true).map((e) => e.key).join('\n') : '';
  const underKeys = leaves ? all.filter((c) => c.under === true && c.name !== true).map((c) => c.key).join('\n') : '';
  const keptKeys = leaves ? [...new Set([...Object.keys(state.filters).filter((key) => (state.filters[key] ?? '').trim() !== ''), ...(state.sort === null ? [] : [state.sort.key]), ...all.filter((c) => c.meanwhile === 'shown').map((c) => c.key), ...turnedBack])].join('\n') : '';
  const leaving = useMemo(() => (leaves ? { pinned: keysOf(pinnedKeys), under: keysOf(underKeys), kept: keysOf(keptKeys), view: openView } : undefined), [leaves, pinnedKeys, underKeys, keptKeys, openView]);
  const sorted = state.sort !== null;
  const narrowed = view.enabled && view.activeCount > 0 && !sortOnly;
  const arranged = sorted || narrowed;

  // The same currency in every row stands once, in the head: over all rows, so a filter does not move it. A list that did not
  // read every row does not know the others' currency: each row says its own.
  const [currencyPlace] = usePref<string>('tables.currency_place');
  const units = useMemo(
    () => new Map(currencyPlace === 'row' || !loads.complete ? [] : visible.filter((c) => c.kind === 'amount').flatMap((c) => { const unit = oneCurrency(every, valueReader(c)); return unit === undefined ? [] : [[c.key, unit] as [string, string]]; })),
    [visible, every, currencyPlace, loads.complete],
  );
  const tableColumns = useMemo(() => {
    const names = visible.find((c) => c.name === true);
    const nameOf = names === undefined ? () => '' : valueReader(names);
    const spare = visible.find((c) => c.fill !== undefined && c.fill !== false) ?? names;
    return visible.map((c): DataTableColumn<Row> => {
      const kind = c.kind ?? 'text';
      const valueOf = valueReader(c);
      const unit = units.get(c.key);
      const drawValue = c.render ?? ((row: Row) => drawn(kind, valueOf(row)));
      const edit = editOf(c);
      const drawCell =
        edit === undefined
          ? drawValue
          : (row: Row) =>
              !editable(edit, row) ? (
                drawValue(row)
              ) : (
                <EditCell edit={edit} row={row} rowId={rowKey(row)} columnKey={c.key} said={wordsOf(kind, valueOf(row))} column={c.header} name={String(drawn('text', nameOf(row)) ?? '')} numeric={FIGURES.has(kind)}>
                  {drawValue(row)}
                </EditCell>
              );
      const draw = unit === undefined ? drawCell : (row: Row) => <InHead unit={unit}>{drawCell(row)}</InHead>;
      return {
        key: c.key,
        header: c.header,
        ...(c.tip !== undefined ? { tip: c.tip } : {}),
        render: c.ownOrder === true && arranged ? () => null : draw,
        ...(FIGURES.has(kind) ? { numeric: true } : {}),
        ...(unit !== undefined ? { unit } : {}),
        ...(c.control === true ? { control: true } : {}),
        ...(c.align !== undefined ? { align: c.align } : {}),
        ...(c.line !== undefined ? { line: c.line } : {}),
        ...(c.width !== undefined ? { width: `${c.width}px` } : {}),
        ...(c === names ? { rowHeader: true } : {}),
        ...(c === spare ? { fill: c.fill === undefined || c.fill === false ? true : c.fill } : {}),
      };
    });
  }, [visible, arranged, units, editOf, rowKey]);

  const values = useMemo(() => visible.map(valueReader), [visible, units]);
  const groups = useMemo(() => group?.(rows), [group, rows]);

  // The engine's own total for a list it filters; else what is loaded. A list that is cut says the rest in its note, and in
  // its count while nothing is filtered: a filter has only looked at the rows that are here.
  const whole = loads.total !== null && (loads.asked || (!narrowed && keptRows.length === every.length)) ? Math.max(loads.total, every.length) : every.length;
  const count = useMemo(() => ({ count: loads.asked ? whole : rows.length, countOf: whole }), [loads.asked, rows.length, whole]);

  const footer = useMemo((): DataTableFooterCell[] | undefined => {
    const sums = visible.filter((c) => c.total === true);
    // The sum of a page is no total: a list the engine filters says its own.
    if (sums.length === 0 || rows.length === 0 || loads.asked) return undefined;
    const label = visible.find((c) => c.total !== true);
    // Rows that are not here are in no sum of this page: then the words name the part, and never read as the whole.
    const here = { shown: plainNumber(rows.length), loaded: plainNumber(every.length) };
    const words = loads.complete
      ? rows.length === every.length
        ? t('dataTable.total')
        : t('dataTable.totalOf', { shown: here.shown, total: here.loaded })
      : rows.length !== every.length
        ? t('dataTable.totalOfLoaded', here)
        : loads.total !== null && loads.total > every.length
          ? t('dataTable.totalPartOf', { ...here, total: plainNumber(loads.total) })
          : t('dataTable.totalPart', here);
    return [
      ...(label === undefined ? [] : [{ key: label.key, content: words, words: true }]),
      ...sums.map((c) => ({ key: c.key, content: sumOf(rows, valueReader(c), units.get(c.key)) })),
    ];
  }, [visible, rows, every.length, loads.asked, loads.complete, loads.total, units, t]);

  const byField = custom.reading && !loads.asked && (isCustomColumn(state.sort?.key ?? '') || Object.keys(state.filters).some(isCustomColumn));
  const retryFields = custom.retry;
  const unread = useMemo(() => {
    const refused = on.filter((c) => (isCustomColumn(c.key) ? retryFields !== null : c.readAgain !== undefined));
    const again = new Set(refused.map((c) => (isCustomColumn(c.key) ? retryFields : c.readAgain)));
    return refused.length === 0 ? null : { names: refused.map((c) => c.header), retry: () => again.forEach((read) => read?.()) };
  }, [retryFields, on]);

  // On screen, for the page's gear.
  const views = useTableViews(at, { layout, columns: layoutColumns, head: head.view as unknown as HeaderFilterView<never>, seen: state, first: own[0]?.key ?? '', tableId: id, keysBefore });
  const viewsSig = views === null ? '' : JSON.stringify([views.list, views.open?.id ?? null, views.changed, views.waits, views.canShare, views.problem, views.removed, views.undo !== null, views.idle]);
  const name = options.name ?? '';
  const namesOnPage = options.namesOnPage === true;
  const latest = useRef({ layout, views });
  latest.current = { layout, views };
  useEffect(() => {
    if (!configurable) return undefined;
    publishList(id, { api: latest.current.layout, name, views: latest.current.views, namesOnPage });
    return undefined;
  }, [id, name, namesOnPage, layout, viewsSig, configurable]);
  useEffect(() => (configurable ? () => withdrawList(id) : undefined), [id, configurable]);

  const [amountSign] = usePref<string>('tables.amount_sign');
  const countable = options.whole ?? every;
  const countView = useMemo(() => {
    const byKey = new Map(all.map((c) => [c.key, c]));
    return (filters: Readonly<Record<string, unknown>>): number | null => {
      if (loads.asked || !loads.complete || !head.view.enabled || sortOnly) return null;
      const tests: ((row: Row) => boolean)[] = [];
      for (const [key, text] of Object.entries(filters)) {
        if (typeof text !== 'string' || text.trim() === '') continue;
        const column = byKey.get(key);
        if (column === undefined || column.unread === true || column.ownOrder === true || (isCustomColumn(key) && (unreadFields || custom.reading || !shown.includes(key)))) return null;
        const kind = column.kind ?? 'text';
        const query = compileHeaderQuery(kind === 'status' ? 'category' : kind, text, { signed: amountSign === 'signed' });
        const read = valueReader(column);
        if (query.active) tests.push((row) => query.test(read(row)));
      }
      return countable.filter((row) => tests.every((test) => test(row))).length;
    };
  }, [all, countable, loads.asked, loads.complete, head.view.enabled, sortOnly, unreadFields, custom.reading, shown, amountSign]);

  return {
    id,
    first: own[0]?.key ?? '',
    keysBefore,
    columns: tableColumns,
    rows,
    groups,
    every,
    rowKey,
    view,
    count,
    footer,
    fixed: options.fixed?.({ rows, narrowed, sorted }),
    loads,
    // A list with named views waits for them: it never flashes without its own.
    // No row so far, and more on the way: that is not an empty list yet.
    // A list whose every row is here never waits because it is read again, sorted or not: what stood stays.
    waiting: !at.ready || (loads.reading && !loads.complete && (arranged || rows.length === 0)) || byField,
    unread,
    layout,
    cellEdits,
    configurable,
    rest: options.rest,
    leaving,
    widths: at.widths,
    values,
    views,
    viewsReady: at.ready,
    countView,
  };
}

/** How a column starts in a list whose columns may leave for want of room. */
function pinOf<Row>(c: TableColumn<Row>, acts: boolean): ColumnPin {
  const stays = c.name === true || c.control === true || c.ownOrder === true || (c.fill !== undefined && c.fill !== false) || (acts && c.spare !== true);
  return stays ? 'locked' : c.plain === true && c.total !== true ? 'free' : 'pinned';
}

/** A column's value, blanks as null. */
export function valueReader<Row>(column: TableColumn<Row>): (row: Row) => HeaderValue {
  const read = column.value ?? ((row: Row) => (row as Record<string, unknown>)[column.key] as HeaderValue | undefined);
  return (row) => {
    const v = read(row);
    return v === undefined || v === '' ? null : v;
  };
}
