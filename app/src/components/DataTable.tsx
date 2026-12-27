/**
 * TO BUILD OR MOVE A LIST (D311: every table sorts, filters and lets a person set its widths and columns):
 *
 *     const columns = useMemo<TableColumn<Row>[]>(() => [
 *       { key: 'number', header: ..., name: true },                    // names the row: always shown, takes the spare width
 *       { key: 'date', header: ..., kind: 'date' },                      // text, category, status, date, amount, number, account
 *       { key: 'amount', header: ..., kind: 'amount', total: true, value: (r) => ({ minor: r.minor, currency: r.currency }) },
 *     ], [t]);
 *     const list = useTableList({ id: 'x', columns, rows, rowKey, loads: 'all' });   // from components/TableList
 *     <SurfaceHeader title={...} {...list.count} actions={<TableGear />} />
 *     <DataTable list={list} caption={...} loading={loading} />
 *
 * DOES THE VERB ANSWER EVERY ROW? A sort over a part of the rows is a wrong answer that looks right, so `loads` is mandatory:
 * `'all'` when it does; `useAllRows(read)` when it pages (reads every page, and shows no sorted answer before the last);
 * `cut({ truncated, total })` or `cutAt(rows.length, limit)` when it stops at a ceiling (the list says so above its rows);
 * `asked(total)` when it sorts and filters itself (`list.view.state` goes into its input). Ticks: `useTablePick`, an act
 * takes `pick.rows`. The whole page: docs/ux/tables-howto.md. A main list without `list` fails test/style/tables-everywhere.
 *
 * DataTable: the one ledger/list table for the Studio (D118 B2), so sixty surfaces stop hand-rolling
 * a `<table>` and its overflow, sticky header, density and five states, and the per-surface CSS that
 * duplicates all of it can be deleted as each surface adopts this.
 *
 * What it settles, each because a surface got it differently:
 *
 *   - **A table frame owns the horizontal overflow.** The `<table>` lives inside a frame that
 *     scrolls sideways (thin, tokenised, gutter reserved), so a wide ledger never shoves the page
 *     body sideways. Journal rendered its table with no frame at all; this makes the frame the rule.
 *     A frame that overflows SAYS so (K-19, D137): its scrollbar is always drawn and a soft edge sits
 *     on each side that has more to show, because a cut-off column that looks like the table's end is
 *     not scrolling.
 *   - **The header sticks.** `thead th` is `position: sticky`, so the column labels stay while a long
 *     ledger scrolls under them.
 *   - **The row is a number, not its content** (K-20). Every row is `--t-row-h` (36px Komfortabel,
 *     32px Kompakt) with `--t-cell-pad-x` sides, the head strip `--t-row-head-h`, and a cell that holds
 *     a control drops its vertical padding so the control never grows the row. Numeric type reads
 *     `--t-font-table`, all keyed off the root `data-density`.
 *   - **Money right-aligns with tabular figures and never wraps** (K-18). A `numeric` column aligns to
 *     the end, carries the shared `.t-num` class, and holds its value, sign and currency on one line.
 *     Text left-aligns. Nothing centres, per the design law.
 *   - **Heads are quiet** (K-23): 12px, weight 500, dim ink, sentence case, right-aligned over money.
 *   - **Selection is the pill on every cell** (K-24): `--t-accent-soft` on each cell of a selected or
 *     current row, its words in ink (S17). No side bar, no ring, no hole.
 *   - **One opener and one overflow per row** (K-21). `rowHref` makes the leading cell a real link
 *     and the whole row its click target; `onRowClick` keeps the row itself as the control (a drawer
 *     opener). `rowActions` puts every other verb behind ONE trailing overflow, destructive last.
 *   - **All five states live here.** loading, empty, error and the data itself; permission-denied is
 *     the caller's (it hides the surface, not the table). The loading state is the table's own shape
 *     (K-34): the head strip and the rows at the height they will take, invisible for the first 200ms
 *     and, once shown, kept at least 300ms.
 *
 * Sorting is optional and CONTROLLED: pass `sort` and `onSortChange` and the sortable headers become
 * buttons that report `aria-sort`.
 *
 * The identifying column is the ROW HEADER: its body cell is a `<th scope="row">`, so a screen reader
 * announces the row's own value (the invoice number, the contact name) alongside each column header
 * rather than the column name alone. It defaults to the first identifying column; a column opts in or
 * out explicitly with `rowHeader` (see `DataTableColumn.rowHeader`).
 *
 * Every column a person can see is RESIZABLE (the owner's ask of 21.12.2026, `tables.column_resize`, on by
 * default): a handle on the right edge of its head drags it, a double-click fits it to its content, the arrow keys
 * step it. The width is saved for the person at once, per table (`tableId`, `tables.column_widths`), and a sized
 * column holds exactly that width, its cells ending in an ellipsis; the fill column keeps the spare room until the
 * person sizes it too. The page gear's «Spaltenbreiten zurücksetzen» forgets the widths of the tables on screen.
 */
import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Link, UNSAFE_LocationContext } from 'react-router-dom';

import { EmptyState } from './states/EmptyState';
import { ErrorBanner } from './states/ErrorBanner';
import { SKELETON_DELAY_MS, useRevealAfterDelay, useSkeletonHold } from './states/useSkeletonTiming';
import { MOTION_TOKENS, motionMs, prefersReducedMotion } from '../lib/motion';
import { OverflowMenu, type OverflowMenuItem } from './OverflowMenu';
import { Tooltip } from './Tooltip';
import { SortNeutralGlyph, SortUpGlyph, SortDownGlyph, ChevronRightGlyph } from './icons';
import { useAgentSees } from '../app/agent/store';
import { useT } from '../i18n';
import { usePref } from '../lib/prefs';
import { AddColumn, useColumnsToAdd } from './TableList/AddColumn';
import { HeadCell, HeadTools, HeaderFilterEmpty, type MoreFilter } from './HeaderFilter/HeaderFilter';
import { EditsOfList } from './TableList/EditCell';
import { ListAsks, ListForm, type RoomAnswer } from './TableList/listForm';
import type { HeaderFilterView } from './HeaderFilter/useHeaderFilter';
import { WINDOW_FROM, useRowWindow, widestRows } from './TableList/rowWindow';
import { focusInCell } from './TableList/headHand';
import { useListWidths } from './TableList/useListWidths';
import { TableNote, UnreadNote } from './TableList/TableNote';
import type { TablePick } from './TableList/useTablePick';
import type { TableList } from './TableList/useTableList';
import type { Err } from '../lib/client';
import { defaultTableId, registerMountedTable, useColumnWidths } from '../lib/columnWidths';
import { FILL_MIN_DEFAULT } from '../lib/fillColumns';
import { tellRoomless } from '../lib/columnLayout';
import { useListRoom } from '../lib/pageRoom';
import { ColumnResizeHandle } from './ColumnResizeHandle';
import { useKeptPlace } from './useKeptPlace';
import './DataTable.css';

/** Where a column's content sits. No `center`: text left-aligns, money right-aligns (design law). */
export type ColumnAlign = 'start' | 'end';

export interface DataTableColumn<Row> {
  /** Stable identifier, used as the React key, the sort key and `aria-sort`'s column. */
  key: string;
  /** The column label, already humanized and translated by the caller. */
  header: string;
  /** What the name leaves out (the span an archive covers), on hover and focus of the head. */
  tip?: string;
  /** The cell content for a row. */
  render: (row: Row) => ReactNode;
  /**
   * Money or number column: aligns to the end and carries the shared `.t-num` tabular, density-aware
   * class, and never wraps (K-18). Overrides `align` to `'end'` unless `align` is given explicitly.
   */
  numeric?: boolean;
  /** What every figure of the column is in (CHF), once in its head. */
  unit?: string;
  /** The cell is an input or a button: a list never clips it. */
  control?: boolean;
  /** Explicit alignment; defaults to `'end'` for a numeric column, `'start'` otherwise. */
  align?: ColumnAlign;
  /** Make the header a sort control. Requires `sort`/`onSortChange` to do anything. */
  sortable?: boolean;
  /** Hide the header text visually (still read by assistive tech), for an actions column. */
  headerHidden?: boolean;
  /**
   * Make this column the ROW HEADER: its body cell renders as `<th scope="row">` instead of `<td>`,
   * so a screen reader announces the row's identifying value (the invoice number, the contact name)
   * alongside each column header, not just the column name. Exactly one column is the row header per
   * table. When no column opts in with `true`, the first identifying column (the first that is not
   * `numeric` and not `headerHidden`) is used by default; pass `false` on that column to suppress the
   * default without moving it elsewhere.
   */
  rowHeader?: boolean;
  /** An optional fixed column width (any CSS length). */
  width?: string;
  /** A second line under the column's name, in the dim ink (the first day of a week). */
  sub?: string;
  /**
   * The table's ONE text column (class j, 25.11.2026): the table fills its panel, this column takes the
   * spare width as `minmax(content-min, 1fr)` and ends its one line in an ellipsis, and every other
   * column is max-content on one line. `true` keeps the default minimum (`--data-table-fill-min`,
   * 16ch); a CSS length sets this column's own minimum. Give it to one column per table at most.
   */
  fill?: boolean | string;
  /**
   * The column that names the row, when no column is a `fill`: it takes the spare width and wraps before it is cut. Left out,
   * the first column that holds texts does.
   */
  name?: boolean;
  /**
   * Where it stands when a row takes two lines (`NarrowList measured`): `amount` at the end of the first line, `end` at the end
   * of the second, where all of them read as one («12 Stück»). Left out: the second line, a figure with the name of its column
   * before it; `named` gives that name to a value that is no plain figure («MWST 8.1%»).
   */
  line?: 'amount' | 'end' | 'named';
}

/** The cell attributes of a `fill` column: the marker and, when the caller set one, its own minimum. */
function fillProps(column: { fill?: boolean | string }): { 'data-fill'?: ''; style?: CSSProperties } {
  if (column.fill === undefined || column.fill === false) return {};
  return typeof column.fill === 'string'
    ? { 'data-fill': '', style: { '--data-table-fill-min': column.fill } as CSSProperties }
    : { 'data-fill': '' };
}

function isFill(column: { fill?: boolean | string }): boolean {
  return column.fill !== undefined && column.fill !== false;
}

/**
 * The cell attributes of one column: a width the person set (`data-sized` and `--data-table-col-w`, which replace the
 * fill rule for that column), else the column's own fill attributes.
 */
function sizeProps(
  column: { fill?: boolean | string },
  width: number | undefined,
  spare: boolean,
  inList: boolean,
): { 'data-fill'?: ''; 'data-sized'?: ''; style?: CSSProperties } {
  if (inList && width === undefined) return {};
  if (width === undefined) return spare && !isFill(column) ? { 'data-fill': '' } : fillProps(column);
  return { 'data-sized': '', style: { '--data-table-col-w': `${width}px` } as CSSProperties };
}

/** The current sort, owned by the caller. */
export interface SortState {
  key: string;
  direction: 'asc' | 'desc';
}

/**
 * One cell of the optional totals row, addressed by the COLUMN key it sits under. It inherits that
 * column's alignment and its `.t-num` tabular class, so a column total lands under its column the
 * same way the data does: a sum in the `amount` column right-aligns with tabular figures, a label
 * in the leading text column left-aligns. A column with no footer cell renders an empty foot cell.
 */
export interface DataTableFooterCell {
  /** The key of the column this cell sits under; it inherits that column's alignment and numeric. */
  key: string;
  /** The cell content, e.g. a formatted column total or a `Total` label. */
  content: ReactNode;
  /** The words of the sums, not a sum: where their column has no room they stand under the first one that has no sum. */
  words?: boolean;
}

/**
 * A group of rows under a spanning header, for the optional grouped/tree mode. A caller passes
 * `groups` INSTEAD of the flat `rows`: the two are mutually exclusive, and when both are given the
 * grouped model wins. A tree (chart of accounts, project phases) is flattened into an ordered list
 * of groups, each carrying its `depth` for indentation, so the render stays a flat table body.
 */
export interface DataTableGroup<Row> {
  /** Stable identifier: the React key, and the key the collapse state is tracked by. */
  key: string;
  /** The group header content, spanning every column in one `<td>`. Already localized. */
  header: ReactNode;
  /** Beside the header and outside its button (a help), in a group with `figures`. */
  aside?: ReactNode;
  /** The rows in this group. May be empty (an empty group still shows its header). */
  rows: Row[];
  /** Nesting depth for a tree, 0 at the top. Indents the header and its rows. Defaults to 0. */
  depth?: number;
  /** Never folds, though the table's groups do: its head is no button. */
  fixed?: boolean;
  /** The group's sum, drawn in the column it sums while that column shows; the header then ends before it. */
  sum?: { key: string; content: ReactNode };
  /** A statement's subtotals, one per column, by its key: the header then ends before the first of them. Takes the place of `sum`. */
  figures?: Readonly<Record<string, ReactNode>>;
}

/** A line of a statement that is no row (an opening balance, the total): its words, and a figure under each column that has one. */
export interface FigureLine {
  key: string;
  words: ReactNode;
  figures: Readonly<Record<string, ReactNode>>;
}

/**
 * Checkbox selection (K-14, K-24): a leading column of real checkboxes, each in a `.check-cell`
 * label so the target is the dense-band size while the box stays native. A selected row wears the
 * selection pill on every cell. The caller owns the selected set.
 */
export interface DataTableSelection<Row> {
  /** Whether the row is selected. Drives its checkbox and its selected treatment. */
  isSelected: (row: Row) => boolean;
  /** Toggle one row. */
  onToggle: (row: Row) => void;
  /** The row checkbox's accessible name, e.g. "Rechnung RE-001 auswählen". */
  label: (row: Row) => string;
  /** A row that cannot be selected right now (blocked, already batched): its checkbox is disabled. */
  isDisabled?: (row: Row) => boolean;
  /**
   * The header cell's name: the select-all checkbox's label when `onToggleAll` is given, else the
   * column's visually hidden header text. Required, because a checkbox column needs a name.
   */
  allLabel: string;
  /**
   * Select or clear every selectable row. Given, the header holds a select-all checkbox that reads
   * checked when all are selected and mixed when some are.
   */
  onToggleAll?: (next: boolean) => void;
}

/**
 * A table takes its columns and rows itself, or a `list` of `useTableList` (D311): every list of the Studio, with its
 * sort, filter, widths and columns. `rows`, `groups`, `footer`, `headerFilter` and `tableId` then come from the list.
 */
export type DataTableProps<Row> = OwnDataTableProps<Row> | ListDataTableProps<Row>;

/** A table that brings its own columns and rows. */
export type OwnDataTableProps<Row> = TableProps<Row> & { list?: undefined; columns: DataTableColumn<Row>[]; rowKey: (row: Row) => string };

/** A table that shows a `list` of `useTableList`. */
export type ListDataTableProps<Row> = TableProps<Row> & { list: TableList<Row>; columns?: undefined; rowKey?: undefined; rows?: undefined; groups?: undefined; headerFilter?: undefined; tableId?: undefined; selection?: undefined };

interface TableProps<Row> {
  /**
   * The rows to render in the flat model. Empty (with `loading` false and no `error`) shows the
   * empty state. Ignored when `groups` is given (the grouped model is used instead). Optional so a
   * grouped caller can omit it; a flat caller passes it exactly as before.
   */
  rows?: Row[];
  /**
   * The optional grouped/tree model: a list of groups, each a spanning header over its own rows.
   * Pass this INSTEAD of `rows`. When present it drives the body and `rows` is ignored. Absent, the
   * flat `rows` path is used unchanged.
   */
  groups?: DataTableGroup<Row>[];
  /**
   * Make each group header a WCAG disclosure (a button reporting `aria-expanded`) that collapses and
   * expands its rows. Only meaningful with `groups`. Collapse state is held internally; seed the
   * initially-collapsed groups with `defaultCollapsedGroups`.
   */
  collapsibleGroups?: boolean;
  /** Group keys collapsed on first render (uncontrolled). Ignored unless `collapsibleGroups`. */
  defaultCollapsedGroups?: string[];
  /** With `list`: the ticks of `useTablePick`, which act on the ticked rows a filter does not hide. */
  pick?: TablePick<Row>;
  /**
   * A visually-hidden `<caption>` naming the table for assistive tech. Recommended: a bare grid of
   * numbers with no name is hard to place by screen reader.
   */
  caption?: string;
  /** The read is in flight: render the table's own loading shape. The caller owns the read. */
  loading?: boolean;
  /** The read failed: render the shared error banner with an optional retry. */
  error?: Err;
  /** Retry handler for the error state. */
  onRetry?: () => void;
  /**
   * What to show when there are no rows. A ReactNode for full control, or omit for the shared
   * `EmptyState` with its default copy. Not shown while loading or on error.
   */
  emptyState?: ReactNode;
  /** The current sort. Pass with `onSortChange` to enable sortable headers. */
  sort?: SortState | null;
  /** Called when a sortable header is activated. Toggles direction on the active column. */
  onSortChange?: (next: SortState) => void;
  /**
   * Open a row in place (a DetailDrawer). The row itself becomes the control: focusable, named by
   * `rowLabel`, opened by click, Enter and Space. For a row that opens another ROUTE, use `rowHref`.
   */
  onRowClick?: (row: Row) => void;
  /** The accessible name for a clickable row. Required in spirit whenever `onRowClick` is set. */
  rowLabel?: (row: Row) => string;
  /**
   * The route a row opens (K-21). The leading cell's content becomes a real link (the Tab stop, in
   * the text ink at weight 500), and a click anywhere else on the row follows it. Takes precedence
   * over `onRowClick` on the same row. Return undefined for a row that opens nothing.
   */
  rowHref?: (row: Row) => string | undefined;
  /** What the opened route is told of where it was opened from: `useBackHere(…)` gives it its way back. */
  rowState?: unknown;
  /**
   * The one row the view is currently showing (a master/detail pane, a focused period). It wears the
   * selection pill and reports `aria-current`. At most one row should answer true.
   */
  isRowCurrent?: (row: Row) => boolean;
  /** Checkbox selection: a leading checkbox column and the selection pill (K-14, K-24). */
  selection?: DataTableSelection<Row>;
  /**
   * The bar for the ticked rows (S2 of the Zugriff pick, 23.12.2026): while given, it stands in the head strip in place of
   * the column names, beside the select-all box, so the acts on several rows need no strip of their own and no row moves.
   * The heads keep their names for assistive tech and their widths; their controls rest until the bar goes.
   */
  headBar?: ReactNode;
  /**
   * Every verb a row offers besides opening it (K-21), behind ONE trailing overflow. Destructive
   * items (`danger`) are moved last, below a separator. An empty list renders no trigger.
   */
  rowActions?: (row: Row) => OverflowMenuItem[];
  /** The overflow trigger's accessible name per row, e.g. "Aktionen für RE-001". Required with `rowActions`. */
  rowActionsLabel?: (row: Row) => string;
  /**
   * A per-row class hook for row-level state (overdue, matched/unmatched). Its return is JOINED with
   * the base row class, never replaces it; a falsy return adds nothing. The consumer owns the class
   * and its `--t-*` state styles. Selection is NOT a class: use `selection` or `isRowCurrent`, which
   * paint the one selection treatment.
   * Example: `rowClassName={(r) => (r.overdue ? 'ledger-row--overdue' : undefined)}`.
   */
  rowClassName?: (row: Row, index: number) => string | undefined;
  /**
   * D187 (the owner's pick "Arbeitsflächen B"): a row opens IN PLACE to show its detail (a stock item's
   * movements, a search hit's context) in a full-width row under it. One row is open at a time; a click
   * on the row or its chevron toggles it. `label` names the chevron per row ("Bewegungen von X").
   * Uncontrolled unless `openKey` and `onOpenChange` are passed.
   */
  expand?: {
    /** Which rows open; absent, every row does. */
    canExpand?: (row: Row) => boolean;
    render: (row: Row) => ReactNode;
    label: (row: Row) => string;
    /** The row's own name where `label` is a sentence about it (round 2412-3: the agent's line on top names the opened row). */
    name?: (row: Row) => string;
    openKey?: string | null;
    onOpenChange?: (key: string | null) => void;
    /** The chevron stands before the first column instead of after the last. */
    lead?: boolean;
    /** False: something in the row opens it (a mark in a cell), not the row itself. */
    byRow?: boolean;
  };
  /**
   * A record being added, over the rows: one full-width cell under the head (its name field, its type). While it is
   * given the table is drawn even without rows, and no search or filter hides it.
   */
  newRow?: ReactNode;
  /**
   * D262: the shared column head. Given a `useHeaderFilter` view, each column whose key the view names renders the
   * head cell (the name that sorts, the funnel), and the last head cell holds the tools (clear-all, the signs). The
   * caller passes the view's filtered rows as `rows`. With `tables.header_filter = off` the names stay plain.
   */
  headerFilter?: HeaderFilterView<Row>;
  /** The filters no head covers, behind «Weitere Filter» in the last head cell. */
  moreFilters?: readonly MoreFilter[];
  /**
   * Where the person's column widths for this table are saved (`tables.column_widths`). Defaults to the route
   * (record ids folded) plus the first column's key; pass one when two tables on one route start with the same
   * column, or when one table shows on several routes and should share its widths.
   */
  tableId?: string;
  /** A «+» after the last head shows a column the list has and does not show. A configurable `list` has it by itself. */
  addColumn?: boolean;
  /** The «signs of a filter» after the heads. Off where the page says them elsewhere (its three dots). */
  signs?: boolean;
  /** False: no tools column beside the heads. For a list with one funnel, whose own cross in the head is the way back. */
  tools?: boolean;
  /** Said under the heads when nothing passes, in place of the head filter's own words (a page with its own search). */
  noMatch?: ReactNode;
  /**
   * The quiet list of the owner's pick «Fällige Tage» (25.12.2026): the funnel of a head comes with the pointer or the focus, the
   * whole row opens and carries no chevron, a group's head is a plain line, the spare room goes to the name, and the opened row
   * brings its own columns (`--data-table-frame-w` wide, without a side of its own).
   */
  plain?: boolean;
  /** Number of placeholder rows to show while the read is in flight. */
  skeletonRows?: number;
  /**
   * An optional totals row rendered in a real `<tfoot>`, one cell per column, each addressed by the
   * column key so it inherits that column's alignment and tabular class (see `DataTableFooterCell`).
   * Ledger tables (Journal, OpenItems, Reports, Fx) use it for a column-total row. When omitted, no
   * `<tfoot>` is rendered, so existing tables are unchanged.
   */
  footer?: DataTableFooterCell[];
}

function alignOf<Row>(column: DataTableColumn<Row>): ColumnAlign {
  return column.align ?? (column.numeric ? 'end' : 'start');
}

/**
 * The key of the column that owns the row header, or undefined when none qualifies. A column that
 * opts in with `rowHeader: true` wins; otherwise the first identifying column (not `numeric`, not
 * `headerHidden`, not explicitly opted out with `rowHeader: false`) is the default. A table of only
 * numbers or hidden columns gets no row header rather than a forced one on an unidentifying cell.
 */
function rowHeaderKeyOf<Row>(columns: DataTableColumn<Row>[]): string | undefined {
  const explicit = columns.find((column) => column.rowHeader === true);
  if (explicit !== undefined) return explicit.key;
  const auto = columns.find(
    (column) => column.rowHeader !== false && !column.numeric && !column.headerHidden,
  );
  return auto?.key;
}

/** The next sort when a header is activated: flip direction on the active column, else ascending. */
function nextSort(current: SortState | null | undefined, key: string): SortState {
  if (current != null && current.key === key) {
    return { key, direction: current.direction === 'asc' ? 'desc' : 'asc' };
  }
  return { key, direction: 'asc' };
}

/** Destructive verbs last, in their given order, so the separator falls between the two piles. */
function dangerLast(items: OverflowMenuItem[]): OverflowMenuItem[] {
  return [...items.filter((item) => item.danger !== true), ...items.filter((item) => item.danger === true)];
}

/** Interactive elements that own their own click: a row click that lands on one is theirs. */
const INTERACTIVE = 'a, button, input, select, textarea, label, summary, [role="button"], [role="menu"], [role="menuitem"], [contenteditable="true"]';

/** The checkbox and overflow cells own their clicks: a press there never also opens the row. */
function stopRowClick(event: MouseEvent<HTMLElement>): void {
  event.stopPropagation();
}

/** How far from the end of the row a press beside «…» still belongs to «…» and opens nothing, in px. */
const NEAR_ACTIONS = 64;

/** The cell of «…» also takes the room the columns leave: a press out there is a press on the row, which its hover promises. */
function stopNearActions(event: MouseEvent<HTMLElement>): void {
  const cell = event.currentTarget;
  if (event.target === cell && event.clientX < cell.getBoundingClientRect().right - NEAR_ACTIONS) return;
  event.stopPropagation();
}

const blankCell = (cell: ReactNode): boolean => cell === null || cell === undefined || cell === '' || cell === false;
const headOf = (column: { header: string; unit?: string }): string => (column.unit === undefined ? column.header : `${column.header} ${column.unit}`);

/** The columns that have no room in the row, first in its opened part: name and value, by the same cell («The size decides», R9). */
function Rest<Row>({ columns, row }: { columns: readonly DataTableColumn<Row>[]; row: Row }) {
  const said = columns.map((column) => ({ column, value: column.render(row) })).filter(({ value }) => !blankCell(value));
  return said.length === 0 ? null : (
    <dl className="data-table-rest">
      {said.map(({ column, value }) => (
        <div key={column.key} data-rest={column.key} onFocusCapture={focusInCell}>
          <dt>{headOf(column)}</dt>
          <dd className={column.numeric ? 't-num' : undefined}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Set or clear a boolean data attribute without a React render (scroll-rate updates). */
function flag(node: HTMLElement, name: string, on: boolean): void {
  if (on) node.setAttribute(name, '');
  else node.removeAttribute(name);
}

/** The table, and where cells can be changed the line that takes a change back: it stays while the rows are read again. */
export function DataTable<Row>(props: DataTableProps<Row>) {
  const list = props.list;
  if (list === undefined || list.cellEdits === null) return <Table {...props} />;
  return (
    <EditsOfList {...list.cellEdits} rowKey={list.rowKey}>
      <Table {...props} />
    </EditsOfList>
  );
}

function Table<Row>({
  list,
  pick,
  columns: ownColumns,
  rows: ownRows,
  groups: ownGroups,
  collapsibleGroups = false,
  defaultCollapsedGroups,
  rowKey: ownRowKey,
  caption,
  loading: ownLoading = false,
  error,
  onRetry,
  emptyState,
  sort,
  onSortChange,
  onRowClick,
  rowLabel,
  rowHref,
  rowState,
  isRowCurrent,
  selection: ownSelection,
  headBar,
  rowActions,
  rowActionsLabel,
  rowClassName,
  skeletonRows = 5,
  footer: ownFooter,
  expand,
  newRow,
  headerFilter: ownHeaderFilter,
  moreFilters,
  tableId: ownTableId,
  addColumn: ownAddColumn,
  signs = true,
  tools = true,
  noMatch,
  plain = false,
}: DataTableProps<Row>) {
  const toAdd = useColumnsToAdd(list?.layout).length > 0;
  const addColumn = toAdd && (ownAddColumn ?? list?.configurable ?? false);
  const everyColumn = list?.columns ?? ownColumns ?? NO_COLUMNS;
  const rows = list?.rows ?? ownRows ?? [];
  const groups = list !== undefined ? list.groups : ownGroups;
  const rowKey = (list?.rowKey ?? ownRowKey) as (row: Row) => string;
  const loading = ownLoading || list?.waiting === true;
  const selection = pick?.selection ?? ownSelection;
  // Collapse state for the grouped disclosure is held here, not by the caller: it is presentational
  // and every consumer wanted the same behaviour. Seeded once from `defaultCollapsedGroups`.
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(defaultCollapsedGroups ?? []),
  );
  const headerFilter = list?.view ?? ownHeaderFilter;
  // Under a saved view what a person sets is kept for that view (`<list>@<view>`).
  const tableId = list?.layout.id ?? ownTableId;
  const [ownOpenKey, setOwnOpenKey] = useState<string | null>(null);
  const domId = useId();
  const t = useT();
  // Round 2412-3 (owner, 24.12.2026): the agent of the page sees how many rows are ticked, as one name in its line on top.
  const ticked = selection === undefined ? 0 : (groups !== undefined ? groups.flatMap((group) => group.rows) : rows).filter((row) => selection.isSelected(row) && selection.isDisabled?.(row) !== true).length;
  useAgentSees('marks', ticked === 0 ? null : t('agentPanel.marks', { count: ticked }));
  // The person's column widths (`tables.column_resize`, `tables.column_widths`). Outside a router (a component
  // test) the route is empty and the id is the first column's key.
  const routeLocation = useContext(UNSAFE_LocationContext)?.location;
  const unnamed = defaultTableId(routeLocation?.pathname, (list?.first ?? everyColumn[0]?.key) ?? '');
  const storeId = tableId ?? unnamed;
  // A list that moved onto `useTableList` got an id; the widths a person set before stand under the one it had without.
  const former = list === undefined || list.widths !== undefined || unnamed === storeId ? undefined : unnamed;
  const resize = useColumnWidths(storeId, everyColumn.map((column) => column.key), former, list?.widths, list?.keysBefore);
  const headRow = useRef<HTMLTableRowElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  /** The column that names the row, as the page says it. */
  const nameOf = (everyColumn.find(isFill) ?? everyColumn.find((column) => column.name === true))?.key;
  const asked = everyColumn.map((column) => ({
    key: column.key,
    numeric: column.numeric === true,
    control: column.control === true,
    headless: column.headerHidden === true,
    sized: resize.widths[column.key] ?? (list !== undefined && column.width !== undefined ? parseFloat(column.width) : undefined),
  }));
  // A `list` holds its columns by itself (`TableList/useListWidths.ts`), and a long one draws the rows on screen only
  // (`TableList/rowWindow.ts`).
  const [spareWidth] = usePref<string>('tables.spare_width');
  // Cells that stand closer (`NarrowList`) are other widths.
  // What the widths depend on: closer cells, and a phone's larger icons.
  const listForm = useContext(ListForm);
  const listAsks = useContext(ListAsks);
  /** On two lines in a list of any columns: each cell says its place. */
  const places = listAsks !== null && listForm === 'lines';
  const cells = listForm === 'close' || listForm === 'phone' ? listForm : 'wide';
  const reads = list?.values;
  const columnsNow = useMemo(() => ({ reads, cells }), [reads, cells]);
  // A list that is cut says so: to the `NarrowList` around it, else to the frame, whose menu can give it room.
  const { report, settled } = useListRoom();
  const sayRoom = useCallback(
    (asks: number, least: number, frame: HTMLElement): RoomAnswer => {
      if (listAsks !== null) return listAsks(asks, least, frame);
      // A list in a dialog or in a panel at the side has none of the page's room.
      if (listForm !== null || frame.closest('aside, dialog, [role=dialog]') !== null) return { room: frame.clientWidth, lines: false };
      const now = { asks, least, has: () => frame.clientWidth };
      const will = settled(now);
      report(now);
      return { room: will, lines: false };
    },
    [listAsks, listForm, report, settled],
  );
  // `rest: 'opened'`: asked of the rows here, not promised. One that does not open, and every column stays.
  const opens = list?.rest !== 'opened' || (expand !== undefined && list.every.every((row) => rowHref?.(row) === undefined && expand.canExpand?.(row) !== false));
  const { measuring, out, under, arriving, onTouch, startAfter, room, onPress, onRelease, short } = useListWidths({
    tableRef: list === undefined ? null : tableRef,
    frameRef,
    columns: list === undefined ? NO_COLUMNS : asked,
    elastic: nameOf ?? rowHeaderKeyOf(everyColumn) ?? everyColumn.find((column) => !column.numeric)?.key,
    spare: plain || spareWidth === 'name' ? 'name' : 'end',
    airy: listForm === null,
    source: list?.every,
    // The same as long as the columns and what they read are the same, whatever is sorted or filtered.
    layout: columnsNow,
    onAsks: sayRoom,
    // In a `NarrowList` that goes by fixed widths the room would be counted twice.
    leaving: (listAsks === null && listForm !== null) || !opens ? undefined : list?.leaving,
  });
  // «The size decides»: the columns without room are not drawn. While the widths are read every one is.
  const columns = useMemo(() => (measuring || out.size + under.size === 0 ? everyColumn : everyColumn.filter((column) => !out.has(column.key) && !under.has(column.key))), [everyColumn, measuring, out, under]);
  /** Not even the pinned ones fit, in a card: these stand below the name, also while the widths are read: somebody may type in one. */
  const belowName = under.size === 0 ? NO_COLUMNS : everyColumn.filter((column) => under.has(column.key));
  const roomless = list === undefined || out.size === 0 ? NO_COLUMNS : everyColumn.filter((column) => out.has(column.key));
  const footer = useMemo(() => footOf(ownFooter ?? list?.footer, columns), [ownFooter, list?.footer, columns]);
  // For the page's gear and «+».
  const layoutId = list?.layout.id;
  const roomlessKeys = roomless.map((column) => column.key).join('\n');
  useEffect(() => {
    if (layoutId === undefined) return undefined;
    tellRoomless(layoutId, roomlessKeys === '' ? [] : roomlessKeys.split('\n'));
    return () => tellRoomless(layoutId, []);
  }, [layoutId, roomlessKeys]);
  // On screen, for the page gear's «Spaltenbreiten zurücksetzen».
  useEffect(() => (resize.enabled ? registerMountedTable(storeId, list?.widths) : undefined), [resize.enabled, storeId, list?.widths]);
  useEffect(() => (resize.enabled && former !== undefined ? registerMountedTable(former) : undefined), [resize.enabled, former]);
  /** The width a person dragged the column to. */
  const widthOf = (column: DataTableColumn<Row>): number | undefined => resize.widths[column.key];
  const nameKey = rowHeaderKeyOf(columns) ?? columns.find((column) => !column.numeric)?.key;
  const declaredFill = columns.find(isFill)?.key;
  // A table that is no `list`: where the spare width goes. The column that asks for it, else, once the person sized a
  // column, the one that names the row. So a drag moves the edge under the pointer and the spare, and no other column.
  const anySized = list === undefined && columns.some((column) => widthOf(column) !== undefined);
  const spareKey = list !== undefined ? undefined : (declaredFill ?? (anySized ? nameKey : undefined));
  const spareSized = spareKey !== undefined && resize.widths[spareKey] !== undefined;
  /** Before the first step of a drag or a key: every other column keeps the width it has on screen. */
  const held = useRef<string[]>([]);
  const holdOthers = (key: string) => {
    held.current = [];
    if (list !== undefined || declaredFill !== undefined) return;
    const now: Record<string, number> = {};
    headRow.current?.querySelectorAll<HTMLElement>(':scope > th[data-col-key]').forEach((th) => {
      const other = th.getAttribute('data-col-key') as string;
      if (other !== key && other !== nameKey && resize.widths[other] === undefined) now[other] = Math.ceil(th.getBoundingClientRect().width);
    });
    held.current = Object.keys(now);
    if (held.current.length > 0) resize.hold(now);
  };
  const [longLists] = usePref<string>('tables.long_lists');
  const [nameLines] = usePref<string>('tables.name_lines');
  const elastic = declaredFill ?? nameKey;
  const twoLines = list !== undefined && nameLines !== 'one';
  const isLong = list !== undefined && list.every.length >= WINDOW_FROM && longLists !== 'all';
  // The columns after the one that takes the spare are sized at their left edge, so the edge follows the pointer there too.
  const takesSpare = list !== undefined ? startAfter : spareSized ? null : (declaredFill ?? nameKey ?? null);
  const spareAt = takesSpare === null || resize.widths[takesSpare] !== undefined ? -1 : columns.findIndex((column) => column.key === takesSpare);
  const openKey = expand?.openKey !== undefined ? expand.openKey : ownOpenKey;
  // Round 2412-3 (owner, 24.12.2026): the agent of the page sees the opened row, by its own name.
  const openRow = expand === undefined || openKey === null || openKey === undefined ? undefined : (groups !== undefined ? groups.flatMap((group) => group.rows) : rows).find((row) => rowKey(row) === openKey);
  useAgentSees('row', openRow === undefined || expand === undefined ? null : (expand.name ?? expand.label)(openRow), openRow === undefined ? undefined : String(rowKey(openRow)));
  const setOpenKey = (key: string | null) => {
    expand?.onOpenChange?.(key);
    if (expand?.openKey === undefined) setOwnOpenKey(key);
  };
  const toggleGroup = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // The body line by line: a group's head or a row. Only a long list needs it.
  const lines = useMemo(() => (isLong ? linesOf(rows, groups, rowKey, collapsibleGroups ? collapsed : NO_KEYS) : NO_LINES), [isLong, rows, groups, rowKey, collapsibleGroups, collapsed]) as readonly BodyLine<Row>[];
  const lineKeys = useMemo(() => lines.map((line) => line.key), [lines]);
  const pinned = isLong ? lines.filter((line) => line.row !== undefined && (line.key === `r:${openKey ?? ''}` || isRowCurrent?.(line.row) === true)).map((line) => line.key) : NO_PINS;
  const rowWindow = useRowWindow({ on: isLong, keys: lineKeys, pinned, tableRef, measuring, source: list?.every, wraps: short && twoLines, arriving });
  useKeptPlace({ tableRef, frameRef, order: JSON.stringify([headerFilter?.state ?? null, sort ?? null]), paused: measuring || rowWindow.probing, topOf: rowWindow.topOf });
  // What gives the columns their widths is every row the list loaded: those a filter hides are drawn for that moment too.
  const drawWidest = (measuring || rowWindow.probing) && list !== undefined && (isLong || rows.length < list.every.length);
  const values = list?.values;
  const widest = useMemo(() => (drawWidest && list !== undefined && values !== undefined ? widestRows(list.every, values) : []), [drawWidest, list?.every, values]);

  // K-34: the placeholder stays up at least 300ms once it has shown, so a read that lands at 210ms
  // does not flicker the table in and out. A read inside the 200ms delay is never held.
  const showSkeleton = useSkeletonHold(loading);

  // F-04 (friction ledger, Phase 2): does the table actually overflow its frame sideways? The frame
  // becomes a horizontal scroll container ONLY when it does. A frame that is a scroll container is
  // also the nearest scrolling ancestor of the sticky `thead th`, so the header then resolves its
  // `top` against the frame instead of <main>: `top: var(--surface-header-height)` pushed the column
  // labels DOWN onto the first data row on every list surface (the Phase 1 critic measured the
  // displacement equal to the header height, to the pixel, on four surfaces). With the frame left
  // `overflow: visible` while the table fits, <main> is the one scrollport for the page header and
  // the column labels alike, and the offset is exact. Measured with a layout effect (before paint,
  // so there is no flash) and kept current by a ResizeObserver on the frame and the table. In jsdom
  // both widths are 0, which reads as "fits" (the common case) and the tests assert that reading.
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  const columnCount = columns.length;
  const rowCount = groups !== undefined ? groups.reduce((n, g) => n + g.rows.length, 0) : rows.length;

  // K-19: which sides still hide content. Updated on every scroll, so it writes attributes directly
  // rather than re-rendering a ledger per scroll event.
  const updateEdges = useCallback(() => {
    const frame = frameRef.current;
    const wrap = wrapRef.current;
    if (frame === null || wrap === null) return;
    const max = frame.scrollWidth - frame.clientWidth;
    flag(wrap, 'data-more-start', max > 1 && frame.scrollLeft > 1);
    flag(wrap, 'data-more-end', max > 1 && max - frame.scrollLeft > 1);
  }, []);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (frame === null) return;
    const measure = (): void => {
      // More than 1px: a sub-pixel table width rounds up by one in some engines (WebKit), and a frame
      // that scrolls by one pixel is a useless frame with a bar (owner, 20.12.2026).
      setOverflows(frame.scrollWidth - frame.clientWidth > 1);
      // The visible width, for a sentence in an opened row: it wraps in what is seen, not in the whole table.
      frame.style.setProperty('--data-table-frame-w', `${frame.clientWidth}px`);
      updateEdges();
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    // What stands in an opened row lays itself out again after the frame changed (`RowLines`), without the table growing
    // or shrinking: what sticks out is asked once more, or the bar of a moment stays.
    let again = 0;
    const observer = new ResizeObserver(() => {
      measure();
      cancelAnimationFrame(again);
      if (frame.scrollWidth - frame.clientWidth > 1) again = requestAnimationFrame(() => { again = requestAnimationFrame(measure); });
    });
    observer.observe(frame);
    const table = frame.firstElementChild;
    if (table !== null) observer.observe(table);
    return () => {
      cancelAnimationFrame(again);
      observer.disconnect();
    };
  }, [columnCount, rowCount, showSkeleton, error, updateEdges]);

  // THE HANDOVER. A skeleton the person actually SAW (it outlasted the 200ms delay) gives way to the
  // rows with a fade, so the data arrives rather than snaps in: the fade-only reveal of motion.css
  // (`motion-reveal--under`, `--t-motion-reveal`), opacity alone, so nothing under the pointer moves. A
  // read that answered inside the delay never showed a skeleton and swaps in at once, as before. The
  // class is set on the DOM (like `commitAck`), so the handover costs no re-render; reduced motion
  // stamps nothing.
  const skeletonSince = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (showSkeleton) {
      if (skeletonSince.current === null) skeletonSince.current = Date.now();
      return undefined;
    }
    const since = skeletonSince.current;
    skeletonSince.current = null;
    const wrap = wrapRef.current;
    if (since === null || wrap === null || Date.now() - since < SKELETON_DELAY_MS || prefersReducedMotion()) return undefined;
    wrap.classList.add(HANDOVER_CLASS);
    const timer = window.setTimeout(() => wrap.classList.remove(HANDOVER_CLASS), motionMs(MOTION_TOKENS.reveal));
    return () => {
      window.clearTimeout(timer);
      wrap.classList.remove(HANDOVER_CLASS);
    };
  }, [showSkeleton]);

  // Loading and error take the whole area: a header over an error would be a lie about what is on
  // screen. The loading shape is the table's own (head strip plus rows at their real height).
  if (showSkeleton) return <DataTableSkeleton rows={skeletonRows} />;
  // A table's error is always its read: the read title and sentence, never "check your input".
  if (error !== undefined) return <ErrorBanner error={error} onRetry={onRetry} context="read" />;
  // Empty is "nothing to lay out": no groups in the grouped model, or no rows in the flat one. An
  // empty group array reads as empty; a group carrying a header but no rows is the caller's choice
  // to show, so it is NOT treated as empty.
  const isEmpty = groups !== undefined ? groups.length === 0 : rows.length === 0;
  // A filter that leaves no row is not an empty list: the heads stay, so the way back is where the filter was set. The same
  // for the shared list and for a page that hands over its own head filter.
  const filteredOut = headerFilter !== undefined && headerFilter.enabled && headerFilter.activeCount > 0;
  const filteredEmpty = isEmpty && !(list?.fixed !== undefined && list.every.length === 0) && (filteredOut || (list !== undefined && (list.view.activeCount > 0 || list.count.countOf > 0)));
  // Nothing so far, but the rest was refused: nobody knows whether the list is empty.
  if (isEmpty && !filteredEmpty && list !== undefined && list.loads.retry !== null) return <TableNote loads={list.loads} rows={0} />;
  if (isEmpty && !filteredEmpty && newRow === undefined && list?.fixed === undefined) return <>{emptyState ?? <EmptyState />}</>;

  // The column whose body cell is the row header (`<th scope="row">`), computed once for the table so
  // the flat and grouped bodies agree. Undefined when no column qualifies (see `rowHeaderKeyOf`).
  const rowHeaderKey = rowHeaderKeyOf(columns);
  // The LEADING cell: the row header, else the first column. It carries the opener (K-21).
  // A money column is never the opener: a figure must not turn into a link (C1 critic note). An all-numeric table therefore has no leading cell.
  const leadKey = rowHeaderKey ?? columns.find((column) => !column.numeric)?.key;
  const hasActions = rowActions !== undefined;
  // D262: the head cells and their tools, only while the view is on (`tables.header_filter`).
  const headOn = headerFilter !== undefined && headerFilter.enabled;
  const headCol = (key: string) => (headOn ? headerFilter.columns.find((c) => c.key === key) : undefined);
  // A list that only sorts has no filter to clear and no signs to explain.
  const ownTools = tools && headOn && !plain && (list === undefined || !headerFilter.sortOnly) ? <HeadTools view={headerFilter} more={moreFilters ?? []} {...(list === undefined ? { reserve: true, one: true } : { one: true })} signs={signs} /> : undefined;
  const headTools =
    addColumn && list !== undefined ? (
      <>
        <AddColumn layout={list.layout} onAsk={onTouch} />
        {ownTools}
      </>
    ) : (
      ownTools
    );
  // Ticks nobody sees are said above the rows, whether the heads filter or not: the ones a filter keeps from the act, and
  // the ones an act takes from a group whose rows the page left out. A closed group says its own on its head.
  const inGroups = groups !== undefined && pick !== undefined && pick.rows.length > 0 ? new Set(groups.flatMap((group) => group.rows.map(rowKey))) : null;
  const pickNotes = pick === undefined ? [] : [
    ...(pick.hidden > 0 ? [t('headerFilter.hiddenSelected', { count: pick.hidden })] : []),
    ...(inGroups !== null && pick.keys.some((key) => !inGroups.has(key)) ? [t('dataTable.pickedClosed', { count: pick.keys.filter((key) => !inGroups.has(key)).length })] : []),
  ];
  const pickedIn = (group: DataTableGroup<Row>): number => (selection === undefined ? 0 : group.rows.filter((row) => selection.isSelected(row) && selection.isDisabled?.(row) !== true).length);
  // A list ends every row with a cell that takes the spare room: its menu's, its chevron's, or an empty one.
  const leadChevron = expand?.lead === true;
  const tailChevron = expand !== undefined && !leadChevron && !plain;
  const endCell = list !== undefined && !hasActions && !tailChevron && !plain;
  const spanCount =
    (endCell ? 1 : 0) + columns.length + (selection !== undefined ? 1 : 0) + (hasActions ? 1 : 0) + (leadChevron || tailChevron ? 1 : 0);

  /** The cells before the first column and after the last one, for a line that names columns (`FigureCells`). */
  const besides = {
    before: (selection !== undefined ? 1 : 0) + (leadChevron ? 1 : 0),
    after: (endCell ? 1 : 0) + (hasActions ? 1 : 0) + (tailChevron ? 1 : 0),
  };
  const figureCells = (words: ReactNode, figures: Readonly<Record<string, ReactNode>>) => <FigureCells words={words} figures={figures} columns={columns} {...besides} />;
  const fixedLines = (lines: readonly FigureLine[] | undefined, place: string) =>
    lines !== undefined &&
    lines.length > 0 && (
      <tbody data-fixed={place}>
        {lines.map((line) => (
          <tr key={line.key} className="data-table-fixed-row">
            {figureCells(line.words, line.figures)}
          </tr>
        ))}
      </tbody>
    );

  /** The cells before a group's sum; 0 while its column is not shown. */
  const sumAfter = (group: DataTableGroup<Row>): number => {
    const at = group.sum === undefined ? -1 : columns.findIndex((column) => column.key === group.sum?.key);
    return at < 0 ? 0 : at + (selection !== undefined ? 1 : 0) + (leadChevron ? 1 : 0);
  };

  // Every row, flat, for the select-all state.
  const allRows = groups !== undefined ? groups.flatMap((group) => group.rows) : rows;
  const selectable = selection !== undefined
    ? allRows.filter((row) => selection.isDisabled?.(row) !== true)
    : [];
  const selectedCount = selection !== undefined ? selectable.filter((row) => selection.isSelected(row)).length : 0;
  const allSelected = selectable.length > 0 && selectedCount === selectable.length;
  const someSelected = selectedCount > 0 && !allSelected;

  /** The words of the total and the empty cells after them; false for every other cell of the foot. */
  const footerWordsAt = (index: number): { at: number; span: number } | false => {
    const cellAt = (i: number) => footer?.some((entry) => entry.key === columns[i]?.key) === true;
    let at = index;
    while (at >= 0 && !cellAt(at)) at -= 1;
    if (at < 0 || columns[at]?.numeric === true) return false;
    let end = at + 1;
    while (end < columns.length && !cellAt(end)) end += 1;
    return { at, span: end - at };
  };

  // On two lines a count and its unit are one value, the figure first: the first cell that has something holds it whole, so
  // the unit never drops to a line of its own.
  const ends = places ? columns.filter((column) => column.line === 'end') : [];
  const endOf = (column: DataTableColumn<Row>, row: Row): ReactNode => {
    const drawn = ends
      .map((end) => ({ end, value: end.render(row) }))
      .filter(({ value }) => value !== null && value !== undefined && value !== '');
    if (drawn[0]?.end !== column) return null;
    return [...drawn.filter(({ end }) => end.numeric === true), ...drawn.filter(({ end }) => end.numeric !== true)].map(({ end, value }, at) => (
      <Fragment key={end.key}>{at > 0 ? ' ' : ''}{value}</Fragment>
    ));
  };

  // One row renderer, shared by the flat and grouped bodies so they never drift. `index` is the
  // global row index (across groups), so `rowClassName`'s index contract is the same in both modes.
  // `depth` indents the first cell for a tree; 0 in the flat model.
  const renderRow = (row: Row, index: number, depth: number, line?: { key: string; at: number }) => {
    const href = rowHref?.(row);
    const opensRoute = href !== undefined;
    const key = rowKey(row);
    const expandable = expand !== undefined && !opensRoute && expand.canExpand?.(row) !== false;
    const isOpen = expandable && openKey === key;
    const toggleOpen = () => setOpenKey(isOpen ? null : key);
    const opensByRow = expandable && expand?.byRow !== false;
    const clickable = opensRoute || onRowClick !== undefined || opensByRow;
    // The row itself is the control only for an in-place opener; a route opener's control is its link.
    // An expandable row's control is its chevron button (it carries aria-expanded); the row click is a
    // pointer convenience on top.
    const rowIsControl = !opensRoute && onRowClick !== undefined && !expandable;
    const current = isRowCurrent?.(row) === true;
    const selected = current || selection?.isSelected(row) === true;
    const extra = rowClassName?.(row, index);
    const className = [
      'data-table-row',
      clickable ? 'data-table-row--clickable' : undefined,
      extra || undefined,
    ]
      .filter(Boolean)
      .join(' ');

    const onClick = (event: MouseEvent<HTMLTableRowElement>) => {
      // A click that ends a text selection is a reader copying a figure, not an open.
      if ((window.getSelection?.()?.toString() ?? '') !== '') return;
      if (opensRoute) {
        // A click on a control inside the row (the link itself, a surface's own button) is that
        // control's; anywhere else on the row follows the leading cell's link.
        if ((event.target as Element).closest(INTERACTIVE) !== null) return;
        event.currentTarget.querySelector<HTMLAnchorElement>('a.data-table-open')?.click();
        return;
      }
      if (opensByRow) {
        if ((event.target as Element).closest(INTERACTIVE) !== null) return;
        toggleOpen();
        return;
      }
      onRowClick?.(row);
    };

    const detailId = `${domId}-detail-${index}`;
    const toggle = opensByRow && (
      <button
        type="button"
        className={plain ? 'visually-hidden data-table-row-toggle' : 'btn btn--ghost btn--icon data-table-expand-toggle'}
        aria-expanded={isOpen}
        aria-controls={isOpen ? detailId : undefined}
        onClick={(event) => {
          event.stopPropagation();
          toggleOpen();
        }}
      >
        {!plain && <ChevronRightGlyph size={16} />}
        <span className="visually-hidden">{`${expand?.label(row) ?? ''}: ${isOpen ? t('calm.rowClose') : t('calm.rowOpen')}`}</span>
      </button>
    );
    const chevron = expandable && (
      <td className="data-table-expand" data-align="end">
        {toggle}
      </td>
    );
    return (
      <Fragment key={line?.key ?? key}>
      <tr
        className={className}
        data-line={line?.key}
        aria-rowindex={line?.at}
        data-open={isOpen ? '' : undefined}
        data-selected={selected ? '' : undefined}
        aria-current={current ? 'true' : undefined}
        tabIndex={rowIsControl ? 0 : undefined}
        aria-label={rowIsControl && rowLabel !== undefined ? rowLabel(row) : undefined}
        onClick={clickable ? onClick : undefined}
        onKeyDown={
          rowIsControl
            ? (event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onRowClick?.(row);
                }
              }
            : undefined
        }
      >
        {leadChevron && (chevron || <td className="data-table-expand" />)}
        {selection !== undefined && (
          <td className="data-table-check" onClick={stopRowClick}>
            <label className="check-cell">
              <input
                type="checkbox"
                aria-label={selection.label(row)}
                checked={selection.isSelected(row)}
                disabled={selection.isDisabled?.(row) === true}
                onChange={() => selection.onToggle(row)}
              />
            </label>
          </td>
        )}
        {columns.map((column, columnIndex) => {
          const lead = column.key === leadKey;
          const drawn = places && column.line === 'end' ? endOf(column, row) : column.render(row);
          // No head stands over a value on two lines: a figure says what it is.
          const named = places && column.key !== rowHeaderKey && (column.line === 'named' || (column.line === undefined && column.numeric === true)) && drawn !== null && drawn !== undefined && drawn !== '';
          const content = named ? <><span className="data-table-named">{column.header}</span> {drawn}</> : drawn;
          // Shared cell props (minus `key`, which React requires directly on the element), so the
          // row-header `<th>` and the plain `<td>` never drift on alignment, the tabular class or the
          // tree indentation.
          const fill = sizeProps(column, widthOf(column), column.key === spareKey, list !== undefined);
          const cellProps = {
            'data-align': alignOf(column),
            className: column.numeric ? 't-num' : undefined,
            'data-fill': fill['data-fill'],
            'data-sized': fill['data-sized'],
            // Indent only the FIRST cell of a nested row, and only in the grouped tree model, so the
            // hierarchy reads down the leading column while the figures stay column-aligned.
            style:
              columnIndex === 0 && depth > 0
                ? ({ ...fill.style, '--t-row-depth': depth } as CSSProperties)
                : fill.style,
            'data-indented': columnIndex === 0 && depth > 0 ? '' : undefined,
            'data-lead': lead ? '' : undefined,
            'data-control': column.control === true ? '' : undefined,
            'data-col': column.key,
            onFocusCapture: list?.leaving === undefined ? undefined : focusInCell,
            'data-place': places ? (column.key === rowHeaderKey ? 'name' : column.line === 'named' ? undefined : column.line) : undefined,
          };
          const opener =
            lead && opensRoute ? (
              <Link className="data-table-open" to={href} state={rowState}>
                {content}
              </Link>
            ) : (
              content
            );
          // The column that gives way takes a second line before its text is cut (`tables.name_lines`).
          const lines = twoLines && column.key === elastic ? <div className="data-table-lines">{opener}</div> : opener;
          const below = column.key !== rowHeaderKey ? [] : belowName.map((under) => ({ under, value: under.render(row) })).filter(({ value }) => !blankCell(value));
          const body = (
            <>
              {lines}
              {below.length > 0 && (
                <div className="data-table-below">
                  {below.map(({ under, value }) => (
                    <span key={under.key} data-below={under.key} onFocusCapture={focusInCell} className={under.numeric ? 't-num' : undefined}>
                      {under.numeric === true ? `${headOf(under)} ` : null}
                      {value}
                    </span>
                  ))}
                </div>
              )}
            </>
          );
          // The identifying column is a `<th scope="row">`: a screen reader then pairs each cell with
          // the row's own value (RE-001, Muster AG) as well as the column header. Every other cell is
          // a plain `<td>`. See `rowHeaderKeyOf` for how the column is chosen.
          return rowHeaderKey !== undefined && column.key === rowHeaderKey ? (
            <th key={column.key} {...cellProps} scope="row">
              {plain && !leadChevron && toggle}
              {body}
            </th>
          ) : (
            <td key={column.key} {...cellProps}>
              {body}
            </td>
          );
        })}
        {hasActions && (
          <td className="data-table-actions" data-align="end" onClick={stopNearActions}>
            <RowActions items={rowActions(row)} label={rowActionsLabel?.(row) ?? ''} />
          </td>
        )}
        {tailChevron && (chevron || (!opensRoute && <td className="data-table-expand" />))}
        {endCell && <td className="data-table-end" />}
      </tr>
      {isOpen && (
        <tr className="data-table-detail-row" id={detailId} data-line={line?.key} aria-rowindex={line?.at}>
          <td colSpan={spanCount}>
            <div className="data-table-detail">
              {list?.rest === 'opened' && <Rest columns={roomless} row={row} />}
              {expand.render(row)}
            </div>
          </td>
        </tr>
      )}
      </Fragment>
    );
  };

  return (
    <div ref={wrapRef} className="data-table-wrap" data-list={list !== undefined ? '' : undefined} data-plain={plain ? '' : undefined} data-head-bar={headBar !== undefined && headBar !== null ? '' : undefined}>
      {headBar !== undefined && headBar !== null && (
        <div className="data-table-head-bar">
          <div className="data-table-head-bar__in">{headBar}</div>
        </div>
      )}
      {list !== undefined && <TableNote loads={list.loads} rows={list.every.length} />}
      {list !== undefined && <UnreadNote unread={list.unread} />}
      {pickNotes.length > 0 && <p className="data-table-note t-num" role="status">{pickNotes.join(' · ')}</p>}
      <div
        ref={frameRef}
        className="data-table-frame"
        data-overflow={overflows ? '' : undefined}
        onScroll={overflows ? updateEdges : undefined}
      >
        <table
          ref={tableRef}
          className="data-table"
          data-fill={spareKey !== undefined && !spareSized ? '' : undefined}
          // The person sized the column that takes the spare: the others stay as wide as their content, the table ends with them.
          data-list={list !== undefined ? '' : undefined}
          data-spare-sized={spareSized ? '' : undefined}
          data-sized-all={list === undefined && columns.length > 0 && columns.every((c) => widthOf(c) !== undefined) ? '' : undefined}
          // Not every row is in the page: a screen reader still hears how many there are, and which one it is on.
          aria-rowcount={rowWindow.on ? lines.length + 1 + (footer !== undefined && footer.length > 0 ? 1 : 0) : undefined}
        >
          {caption !== undefined && (
            <caption className="visually-hidden">
              {caption}
              {roomless.length > 0 && ` ${t(roomless.length === 1 ? 'dataTable.roomlessOne' : 'dataTable.roomless', { count: roomless.length, columns: roomless.map((column) => column.header).join(', ') })}`}
            </caption>
          )}
          <thead>
            <tr ref={headRow} aria-rowindex={rowWindow.on ? 1 : undefined}>
              {leadChevron && <th className="data-table-expand" aria-hidden="true" />}
              {selection !== undefined && (
                <th scope="col" className="data-table-check">
                  {selection.onToggleAll !== undefined ? (
                    <label className="check-cell">
                      <input
                        type="checkbox"
                        aria-label={selection.allLabel}
                        checked={allSelected}
                        disabled={selectable.length === 0}
                        ref={(node) => {
                          if (node !== null) node.indeterminate = someSelected;
                        }}
                        onChange={() => selection.onToggleAll?.(!allSelected)}
                      />
                    </label>
                  ) : (
                    <span className="visually-hidden">{selection.allLabel}</span>
                  )}
                </th>
              )}
              {columns.map((column, columnIndex) => {
                const align = alignOf(column);
                const active = sort != null && sort.key === column.key;
                const headOf = headCol(column.key);
                const headSort = headerFilter?.state.sort;
                const ariaSort = headOf !== undefined
                  ? headOf.sortable === false
                    ? undefined
                    : headSort?.key !== column.key
                      ? 'none'
                      : headSort.dir === 'asc'
                        ? 'ascending'
                        : 'descending'
                  : !column.sortable
                  ? undefined
                  : active
                    ? sort.direction === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : 'none';
                const width = widthOf(column);
                const sized = sizeProps(column, width, column.key === spareKey, list !== undefined);
                const resizable = resize.enabled && !column.headerHidden;
                return (
                  <th
                    key={column.key}
                    scope="col"
                    // The head is named by its column alone: a focusable separator inside it would otherwise join the
                    // name (Chromium adds its value, "Betrag 120"), and every cell under it would be announced so. A
                    // test that finds a form field by a label a column also carries narrows it: `getByLabelText(x,
                    // { selector: ':not(th)' })`.
                    aria-label={resizable ? [column.header, column.unit, column.sub].filter((word) => word !== undefined).join(' ') : undefined}
                    aria-sort={ariaSort}
                    data-col-key={column.key}
                    data-align={align}
                    data-fill={sized['data-fill']}
                    data-sized={sized['data-sized']}
                    style={
                      column.width !== undefined && width === undefined
                        ? { ...sized.style, width: column.width }
                        : sized.style
                    }
                  >
                    {headOf !== undefined && headerFilter !== undefined ? (
                      <HeadCell view={headerFilter} column={headOf} unit={column.unit} />
                    ) : column.sortable && onSortChange !== undefined ? (
                      <button
                        type="button"
                        className="data-table-sort"
                        onClick={() => onSortChange(nextSort(sort, column.key))}
                      >
                        <span className={column.headerHidden ? 'visually-hidden' : undefined}>
                          {column.header}
                        </span>
                        <span className="data-table-sort-glyph" aria-hidden="true">
                          {active ? (
                            sort.direction === 'asc' ? (
                              <SortUpGlyph size={14} />
                            ) : (
                              <SortDownGlyph size={14} />
                            )
                          ) : (
                            <SortNeutralGlyph size={14} />
                          )}
                        </span>
                      </button>
                    ) : column.tip !== undefined ? (
                      <Tooltip content={column.tip}>
                        <span tabIndex={0}>{column.header}{column.unit !== undefined && ` ${column.unit}`}</span>
                      </Tooltip>
                    ) : (
                      <span className={column.headerHidden ? 'visually-hidden' : undefined}>
                        {column.header}
                        {column.unit !== undefined && ` ${column.unit}`}
                        {column.sub !== undefined && <small className="data-table-head-sub">{column.sub}</small>}
                      </span>
                    )}
                    {resizable && (
                      <ColumnResizeHandle
                        label={column.header}
                        numeric={column.numeric === true}
                        fillMin={typeof column.fill === 'string' ? column.fill : isFill(column) ? FILL_MIN_DEFAULT : undefined}
                        width={width}
                        measured={rowWindow.measured}
                        side={spareAt >= 0 && columnIndex > spareAt ? 'start' : 'end'}
                        onStart={() => {
                          onPress();
                          onTouch(column.key);
                          holdOthers(column.key);
                        }}
                        onEnd={onRelease}
                        room={list !== undefined ? room : undefined}
                        onWidth={(next) => resize.setWidth(column.key, next)}
                        onCommit={resize.commit}
                        onFlush={resize.flush}
                        onRevert={(before) => {
                          for (const other of held.current) resize.revert(other, undefined);
                          resize.revert(column.key, before);
                        }}
                      />
                    )}
                  </th>
                );
              })}
              {hasActions && <ActionsHeader tools={tailChevron ? undefined : headTools} />}
              {tailChevron &&
                (headTools !== undefined ? (
                  <th className="data-table-expand data-table-head-tools">{headTools}</th>
                ) : (
                  <th className="data-table-expand" aria-hidden="true" />
                ))}
              {!hasActions && !tailChevron && (headTools !== undefined ? <th className="data-table-head-tools">{headTools}</th> : endCell ? <td className="data-table-end" /> : null)}
            </tr>
          </thead>
          {fixedLines(list?.fixed?.first, 'first')}
          <tbody>
            {newRow !== undefined && (
              <tr className="data-table-detail-row data-table-new-row">
                <td colSpan={spanCount}>{newRow}</td>
              </tr>
            )}
            {filteredEmpty && headerFilter !== undefined && (
              <tr className="data-table-detail-row data-table-none">
                <td colSpan={spanCount}>
                  {noMatch ?? <HeaderFilterEmpty view={headerFilter} clear={t('states.empty.clearFilter')} />}
                </td>
              </tr>
            )}
            {isLong
              ? [
                  // One flat run of keyed lines: a row that is pinned keeps its element (and its focus) wherever it goes, and every row
                  // does when the list is drawn whole.
                  ...(rowWindow.on ? rowWindow.segments : [{ from: 0, to: lines.length, before: 0 }]).flatMap((segment) => [
                    segment.before > 0 && <SpaceRow key={`before:${lines[segment.from]?.key ?? segment.from}`} height={segment.before} columns={spanCount} />,
                    ...lines.slice(segment.from, segment.to).map((line, i) => {
                      const at = segment.from + i + 2;
                      return line.row === undefined ? (
                        <GroupHead key={line.key} group={line.group as DataTableGroup<Row>} columnCount={spanCount} sumAfter={sumAfter(line.group as DataTableGroup<Row>)} collapsible={collapsibleGroups} trail={plain} collapsed={collapsibleGroups && collapsed.has((line.group as DataTableGroup<Row>).key)} picked={pickedIn(line.group as DataTableGroup<Row>)} toggle={toggleGroup} figureCells={figureCells} line={{ key: line.key, at }} />
                      ) : (
                        renderRow(line.row, line.index, plain ? 0 : line.depth, { key: line.key, at })
                      );
                    }),
                  ]),
                  ...widest.map((row, i) => <Fragment key={`widest:${i}`}>{renderRow(row, i, groups === undefined ? 0 : 1)}</Fragment>),
                  rowWindow.on && rowWindow.after > 0 && <SpaceRow key="after" height={rowWindow.after} columns={spanCount} />,
                ]
              : groups !== undefined
              ? renderGroupedBody({
                  groups,
                  columnCount: spanCount,
                  sumAfter,
                  collapsibleGroups,
                  collapsed,
                  toggleGroup,
                  pickedIn,
                  figureCells,
                  renderRow,
                  plain,
                })
              : rows.map((row, index) => renderRow(row, index, 0))}
            {!isLong && widest.map((row, i) => <Fragment key={`widest:${i}`}>{renderRow(row, i, groups === undefined ? 0 : 1)}</Fragment>)}
          </tbody>
          {fixedLines(list?.fixed?.last, 'last')}
          {list?.fixed?.foot !== undefined && (
            <tfoot>
              <tr className="data-table-foot-row">{figureCells(list.fixed.foot.words, list.fixed.foot.figures)}</tr>
            </tfoot>
          )}
          {list?.fixed?.foot === undefined && footer !== undefined && footer.length > 0 && (
            <tfoot>
              <tr className="data-table-foot-row" aria-rowindex={rowWindow.on ? lines.length + 2 : undefined}>
                {leadChevron && <td className="data-table-expand" />}
                {selection !== undefined && <td className="data-table-check" />}
                {columns.map((column, columnIndex) => {
                  const cell = footer.find((entry) => entry.key === column.key);
                  // In a list the words of the total take the empty cells after them: «Total, 500 von 3'400» is never cut.
                  const words = list !== undefined && footerWordsAt(columnIndex);
                  if (words !== false && words.at !== columnIndex) return null;
                  return (
                    <td
                      key={column.key}
                      colSpan={words !== false && words.span > 1 ? words.span : undefined}
                      data-words={words !== false ? '' : undefined}
                      data-align={alignOf(column)}
                      className={column.numeric ? 't-num' : undefined}
                      {...(words !== false ? {} : sizeProps(column, widthOf(column), column.key === spareKey, list !== undefined))}
                    >
                      {cell !== undefined ? cell.content : null}
                    </td>
                  );
                })}
                {hasActions && <td className="data-table-actions" />}
                {tailChevron && <td className="data-table-expand" />}
                {endCell && <td className="data-table-end" />}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {overflows && (
        <>
          <span className="data-table-edge data-table-edge--start" aria-hidden="true" />
          <span className="data-table-edge data-table-edge--end" aria-hidden="true" />
        </>
      )}
    </div>
  );
}

/** The fade-only reveal the rows take over a skeleton that was seen (motion.css). */
const HANDOVER_CLASS = 'motion-reveal--under';

/**
 * The table's own loading shape (K-34): the head strip and `rows` rows at the height the real rows
 * will take (`--t-row-head-h`, `--t-row-h`), in the DOM at once so the read is announced, invisible
 * for the first 200ms so a fast local read never flashes it.
 */
function DataTableSkeleton({ rows }: { rows: number }) {
  const t = useT();
  const revealRef = useRevealAfterDelay();
  return (
    <div
      ref={revealRef}
      className="data-table-skeleton"
      role="status"
      aria-busy="true"
      aria-live="polite"
      data-pending=""
    >
      <span className="visually-hidden">{t('states.loading.label')}</span>
      <div className="data-table-skeleton-head" aria-hidden="true" />
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="data-table-skeleton-row" aria-hidden="true">
          <span className="skeleton data-table-skeleton-bar" />
        </div>
      ))}
    </div>
  );
}

/** The trailing actions column's header: named for assistive tech, silent on screen. */
function ActionsHeader({ tools }: { tools?: ReactNode }) {
  const t = useT();
  return (
    <th scope="col" className="data-table-actions" data-align="end">
      <span className="visually-hidden">{t('dataTable.actions')}</span>
      {tools}
    </th>
  );
}

/** The one trailing overflow (K-21): every verb but opening, destructive last. Nothing when empty. */
function RowActions({ items, label }: { items: OverflowMenuItem[]; label: string }) {
  if (items.length === 0) return null;
  return <OverflowMenu label={label} items={dangerLast(items)} quiet />;
}

type DrawFigures = (words: ReactNode, figures: Readonly<Record<string, ReactNode>>) => ReactNode;

/** The cells of a line that is no row: its words over the columns before the first figure, then a figure under each column. */
function FigureCells<Row>({ words, figures, columns, before, after }: { words: ReactNode; figures: Readonly<Record<string, ReactNode>>; columns: readonly DataTableColumn<Row>[]; before: number; after: number }) {
  const at = columns.findIndex((column) => column.key in figures);
  // The words always have a cell. A person who moved a figure to the front reads it behind them.
  const from = at < 0 ? columns.length : Math.max(at, 1);
  const front = columns[0];
  return (
    <>
      <th scope="row" colSpan={before + from} data-words="">
        {words}
        {at === 0 && front !== undefined && <span className="data-table-front-figure t-num">{figures[front.key]}</span>}
      </th>
      {columns.slice(from).map((column) => (
        <td key={column.key} className={column.numeric ? 't-num' : undefined} data-align={alignOf(column)}>
          {figures[column.key] ?? null}
        </td>
      ))}
      {after > 0 && <td colSpan={after} className="data-table-end" />}
    </>
  );
}

/** A group's head: a line across every column, a disclosure where the groups fold. */
function GroupHead<Row>({ group, columnCount, sumAfter, collapsible, trail, collapsed, picked, toggle, figureCells, line }: { group: DataTableGroup<Row>; columnCount: number; sumAfter: number; collapsible: boolean; /** The chevron stands after the name. */ trail: boolean; collapsed: boolean; /** Ticked rows of the group. */ picked: number; toggle: (key: string) => void; figureCells: DrawFigures; line?: { key: string; at: number } }) {
  const t = useT();
  const depth = group.depth ?? 0;
  const headerStyle = depth > 0 ? ({ '--t-row-depth': depth } as CSSProperties) : undefined;
  const chevron = (
    <span className="data-table-group-chevron" data-open={collapsed ? undefined : ''} aria-hidden="true">
      <ChevronRightGlyph size={14} />
    </span>
  );
  const words =
    collapsible && group.fixed !== true ? (
      <button type="button" className="data-table-group-toggle" aria-expanded={!collapsed} onClick={() => toggle(group.key)}>
        {!trail && chevron}
        <span className="data-table-group-label">{group.header}</span>
        {trail && chevron}
        {/* Closing a group keeps its ticks, and an act takes them: its head says how many. */}
        {collapsed && picked > 0 && (
          <>
            {' '}
            <span className="data-table-group-picked t-num">{t('dataTable.picked', { count: picked })}</span>
          </>
        )}
      </button>
    ) : (
      <span className="data-table-group-label">{group.header}</span>
    );
  if (group.figures !== undefined) {
    return (
      <tr className="data-table-fixed-row" data-group={group.key} data-line={line?.key} aria-rowindex={line?.at}>
        {figureCells(<>{words}{group.aside}</>, group.figures)}
      </tr>
    );
  }
  return (
    <tr className="data-table-group-row" data-line={line?.key} aria-rowindex={line?.at}>
      <td
        colSpan={sumAfter > 0 ? sumAfter : columnCount}
        className="data-table-group-cell"
        style={headerStyle}
        data-indented={depth > 0 ? '' : undefined}
      >
        {words}
      </td>
      {sumAfter > 0 && <td className="data-table-group-cell t-num" data-align="end">{group.sum?.content}</td>}
      {sumAfter > 0 && columnCount > sumAfter + 1 && <td className="data-table-group-cell" colSpan={columnCount - sumAfter - 1} />}
    </tr>
  );
}

/** The room of the rows a long list does not draw. */
function SpaceRow({ height, columns }: { height: number; columns: number }) {
  return (
    <tr className="data-table-space" aria-hidden="true">
      <td colSpan={columns} style={{ height }} />
    </tr>
  );
}

/** One line of the body: a group's head (no `row`) or a row. */
interface BodyLine<Row> {
  key: string;
  row?: Row;
  group?: DataTableGroup<Row>;
  /** The row's own number, across the groups. */
  index: number;
  depth: number;
}
const NO_COLUMNS: never[] = [];
const NO_LINES: readonly never[] = [];
const NO_PINS: readonly string[] = [];
const NO_KEYS: ReadonlySet<string> = new Set();

/** The foot under the columns drawn: a sum goes with its column, and the words stand under the first one that has no sum. */
function footOf<Row>(footer: DataTableFooterCell[] | undefined, columns: readonly DataTableColumn<Row>[]): DataTableFooterCell[] | undefined {
  if (footer === undefined || !footer.some((cell) => cell.words === true)) return footer;
  const cells = footer.filter((cell) => cell.words !== true && columns.some((column) => column.key === cell.key));
  if (cells.length === 0) return undefined;
  const at = columns.find((column) => !cells.some((cell) => cell.key === column.key));
  return [...footer.filter((cell) => cell.words === true).flatMap((cell) => (at === undefined ? [] : [{ ...cell, key: at.key }])), ...cells];
}

function linesOf<Row>(rows: readonly Row[], groups: DataTableGroup<Row>[] | undefined, rowKey: (row: Row) => string, collapsed: ReadonlySet<string>): BodyLine<Row>[] {
  if (groups === undefined) return rows.map((row, index) => ({ key: `r:${rowKey(row)}`, row, index, depth: 0 }));
  const out: BodyLine<Row>[] = [];
  let index = 0;
  for (const group of groups) {
    out.push({ key: `g:${group.key}`, group, index: -1, depth: group.depth ?? 0 });
    if (!collapsed.has(group.key)) for (const row of group.rows) out.push({ key: `r:${rowKey(row)}`, row, index: index++, depth: (group.depth ?? 0) + 1 });
  }
  return out;
}

interface GroupedBodyConfig<Row> {
  groups: DataTableGroup<Row>[];
  columnCount: number;
  sumAfter: (group: DataTableGroup<Row>) => number;
  figureCells: DrawFigures;
  collapsibleGroups: boolean;
  collapsed: Set<string>;
  toggleGroup: (key: string) => void;
  pickedIn: (group: DataTableGroup<Row>) => number;
  renderRow: (row: Row, index: number, depth: number) => ReactNode;
  plain: boolean;
}

/**
 * The grouped body: a spanning header per group, then that group's rows (indented one level past the
 * group's own depth), skipping the rows while the group is collapsed. The header is a WCAG disclosure
 * (a button reporting `aria-expanded`) when `collapsibleGroups` is set, and a plain spanning label
 * otherwise. `index` is kept global across groups so `rowClassName`'s contract holds in both modes.
 */
function renderGroupedBody<Row>({
  groups,
  columnCount,
  sumAfter,
  collapsibleGroups,
  collapsed,
  toggleGroup,
  pickedIn,
  figureCells,
  renderRow,
  plain,
}: GroupedBodyConfig<Row>): ReactNode {
  let index = 0;
  return groups.map((group) => {
    const depth = group.depth ?? 0;
    const isCollapsed = collapsibleGroups && collapsed.has(group.key);
    const rowNodes = isCollapsed
      ? null
      : group.rows.map((row) => renderRow(row, index++, plain ? 0 : depth + 1));
    return (
      <Fragment key={group.key}>
        <GroupHead group={group} columnCount={columnCount} sumAfter={sumAfter(group)} collapsible={collapsibleGroups} trail={plain} collapsed={isCollapsed} picked={pickedIn(group)} toggle={toggleGroup} figureCells={figureCells} />
        {rowNodes}
      </Fragment>
    );
  });
}

/** Re-exported so a caller can build a localized empty state without importing the states barrel. */
export { EmptyState };
export type { Err };
export type { OverflowMenuItem };
