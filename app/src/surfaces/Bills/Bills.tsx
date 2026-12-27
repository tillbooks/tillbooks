/**
 * A17, Kreditoren (`/bills`): the payables list, and the one screen where a supplier bill is captured.
 *
 * WHY THIS IS A RAIL ITEM IN ITS OWN GROUP. It is the first purchase surface in the product, and the
 * existing groups are the wrong home for it in three different ways: Verkauf is what a CUSTOMER owes,
 * Bank is where money moves rather than where an obligation lives, and Buchhaltung is the journal and
 * the statements. A Kreditor is the mirror of a Debitor, so it sits at the same level in the rail, in an
 * Einkauf group that A18 (creditor payment files) and A20's purchase side will join.
 *
 * ONE PRIMARY ACTION, AND IT IS THE CAPTURE. "Rechnung erfassen" opens the editor, and everything else
 * on this screen is a row action or a filter. The accent is spent there and nowhere else, which is
 * DESIGN.md's whole budget for a surface.
 *
 * THE PAY BUTTON NAVIGATES TO A14's OWN MATCHER, not a second one. It routes to `/payments/new` with
 * `direction=outgoing` and the bill's open amount seeded on the URL (D113): the same Werkbank the
 * OP-Liste and the invoice detail open, and `suggest_payment_matches` now ranks open BILLS for an
 * outgoing payment, so the candidate list inside it is the engine's and not this surface's. A17 owns no
 * pay verb and no payment UI: settlement is A14's `record_payment`, which is the whole reason there is
 * no second settlement path to keep in sync.
 *
 * THE RECONCILIATION BAND IS THE POINT OF THE LIST, not decoration. A payables list that does not tie
 * back to account 2000 Kreditoren is a spreadsheet, and an auditor cannot use it. `reconciled` compares
 * two independent derivations (the bills and their allocations against the posted balance of 2000), so
 * a movement A17 does not model shows up as a stated difference rather than as a silently wrong total.
 *
 * EVERY FIGURE IS THE ENGINE'S. `openMinor` per row, `baseTotalOpenMinor` in the header, the buckets in
 * the tiles: none of them is computed in the browser, and none of them is re-signed here either.
 *
 * OPEN PAYABLES ARE SHOWN POSITIVE (K-39, D137, DESIGN.md §Money). A Treuhänderin reads on Kreditoren
 * what she owes, and the Übersicht tile and the payment run already show that figure positive; this
 * surface used to print it with a minus, which read as a credit with the supplier. So every amount is
 * printed exactly as the engine sends it: an open bill is positive, and the minus is left to the one
 * case that really is a credit (an overpaid bill whose `openMinor` the engine reports below zero, a
 * credit note or a reversal), with the sign in the text and never a filled red row. Display only: no
 * engine value, sign or total changes.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2)
 *
 * The payables list is the shared `DataTable` (frame overflow, sticky header, density and the loading,
 * empty and data states in one place); the two money columns are `numeric`, so they right-align with
 * the shared tabular `.t-num` class, and a voided row dims through the `rowClassName` hook. The page
 * header and the primary "Rechnung erfassen" action are the shared `SurfaceHeader`. The bespoke table,
 * head and drawer CSS is deleted; what remains is genuinely surface-specific: the reconciliation band,
 * the open-total line, the overdue note beside the shared `Status` word and the two-select filter
 * toolbar. The row itself opens the bill (K-21) and its one overflow holds the pay verb. D187 Listen A: status and vendor are
 * `FilterBar` facets that drive the server-side read, and so is the search (kr-list-search: the engine
 * matches every bill before its ceiling with `q` and says `truncated` when the answer was cut). The
 * "Betrag ab" floor (`minAmountMinor`) and the G00 saved views ride the same read (kr-list-views); the
 * tabs partition and the sort orders the answered rows (kr-list-tabs, kr-list-sort); and the aging line
 * above the list is the engine's `bucketTotals` (kr-list-aging). The transport error keeps its own surface copy above the table rather than
 * DataTable's error slot, so a failed read never renders as an empty ledger.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, useTRich, formatMoney, formatDate } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable, type DataTableColumn, type SortState } from '../../components/DataTable';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { AlertGlyph } from '../../components/states/glyphs';
import { IconButton } from '../../components/IconButton';
import { Status } from '../../components/Status';
import { Select } from '../../components/Select';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { VOCABULARY } from '../../components/icons';
import { usePhone } from '../OpenItems/shared';
import { useMoneyToast } from '../OpenItems/useMoneyToast';
import type { BookedPayment } from '../OpenItems/PayLine';
import { DecisionToast } from '../Agent/DecisionToast';
import { useUndoToast } from '../../components/UndoToast';
import type { LineColumns } from '../../components/RowLines';
import { usePref } from '../../lib/prefs';
import { useSetting } from '../../lib/useSetting';
import { useSeatNames } from '../../app/useSeatNames';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { BillDock, type DockKind } from './BillDock';
import { BillEditor } from './BillEditor';
import { Workspace } from '../../components/workspace/DockedPanel';
import { BillPanel } from './BillPanel';
import { amountText } from '../OpenItems/paySelection';
import { BillLines, type Booked } from './BillLines';
import { BillSigns, BillWord, billStatusKind } from './BillSigns';
import { parseRuns, rowActs, type BillRun, type RowAct } from './billRow';
import { BillsSide, SIDE_PAGE } from './BillsSide';
import { BillsWork } from './BillsWork';
import { BillsWorkHead, type HeadChip } from './BillsWorkHead';
import { BillsGear } from './BillsGear';
import { VendorCredits } from './VendorCredits';
import { Prepayments } from './Prepayments';
import { KreditorenReports } from './KreditorenReports';
import { BillsExport, BillsImport } from './BillsIO';
import { COMMIT_TARGET_CLASS, useCommitAck } from '../../lib/motion';
import {
  BILLS_TABS,
  MIN_AMOUNT_FLOORS,
  SORTABLE_COLUMNS,
  VENDOR_BILL_STATUSES,
  DAY_TABS,
  agingBands,
  bandCounts,
  billOnDay,
  changedSince,
  inTab,
  isDay,
  parseBill,
  parseBills,
  sortBills,
  tabCounts,
  type BillSortKey,
  type BillsTab,
  type BillsView,
  type VendorBill,
} from './model';
import type { Err } from '../../lib/client';
import './Bills.css';
import { PageExplain } from '../../components/PageExplain';

/** How long the search waits after the last keystroke before it asks the engine (kr-list-search). */
export const SEARCH_DEBOUNCE_MS = 250;

/**
 * D237 round 2: the views beside the bill tabs, in the same tab row: the supplier credit notes (A49), the
 * Anzahlungen (A47) and the Kreditoren reports. Each is its own list with row detail (layout A).
 */
export const OTHER_VIEWS = ['credits', 'prepayments', 'reports'] as const;
type OtherView = (typeof OTHER_VIEWS)[number];

/** The G00 entity kind the Kreditoren saved views are stored under (`list_vendor_bills.savedViewId`). */
const VIEW_KIND = 'vendor_bill';

const ImportGlyph = VOCABULARY.import.glyph;
const DownloadGlyph = VOCABULARY.download.glyph;
const DoneGlyph = VOCABULARY.done.glyph;
const TrendGlyph = VOCABULARY.trend.glyph;
const AddGlyph = VOCABULARY.add.glyph;
const RemoveGlyph = VOCABULARY.remove.glyph;

/** As lines (`payables.row_open`), the column of the list each part of an opened bill's lines stands under. */
const LINE_COLUMNS: LineColumns = { what: 'number', detail: 'vendor', date: 'dueDate', amount: 'open', act: 'status' };
/** What the row of the list already says, so the opened bill does not say it again. */
const NO_BOOKED: readonly Booked[] = [];
const LIST_SHOWS: ReadonlySet<string> = new Set(['vendor', 'due', 'number']);

/** What closes with Escape before the opened row does. */
const OVER_THE_ROW = '[role="menu"], [role="listbox"], [role=dialog], .wsp-panel, .date-calendar, .bill-due-box, .bill-panel-hold, .page-view__panel';

/** The width of the docked panel, and what the list beside it keeps at least (as drawn). */
const DOCK_WIDTH = 372;
const LIST_LEAST = 780;
/** Under this the list leaves out the days and draws its fixed columns closer, so the names keep room. */
const LIST_TIGHT = 960;

/**
 * The room of the page: must the open panel lie OVER the list, and is the list beside it tight? A page without a size (a
 * test) has room.
 */
function useBench(watching: boolean, docked: boolean): [React.RefObject<HTMLDivElement | null>, boolean, boolean] {
  const el = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const host = el.current?.closest<HTMLElement>('main') ?? el.current;
    if (!watching || host === null) return undefined;
    const read = () => setWidth(host.clientWidth);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const watch = new ResizeObserver(read);
    watch.observe(host);
    return () => watch.disconnect();
  }, [watching]);
  const beside = width - DOCK_WIDTH;
  const covers = watching && width > 0 && beside < LIST_LEAST;
  return [el, covers, watching && width > 0 && (docked && !covers ? beside : width) < LIST_TIGHT];
}

/** `nav`: the links of the area, above the page or in the head of «Nach Arbeit». */
export function Bills({ nav = null }: { nav?: ReactNode }) {
  const t = useT();
  const tRich = useTRich();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const [params, setParams] = usePageParams();

  /**
   * A24, the courtesy gate (spec §6): `record_payment` requires `pay`, so a row's pay action is
   * offered DISABLED to an actor who does not hold it, never offered and then rejected. This is an
   * actor-level fact, identical for every row, so it is read once here rather than per row. It fails
   * open while `whoami` is unresolved; the engine's gate is the one that decides.
   */
  const canPay = useCan(CAP.pay);
  /**
   * kr-list-gate: every A17 capture verb gates on `post`, so "Rechnung erfassen" is pre-disabled for
   * an actor without it, the way the editor's own write buttons are, never opened and then refused.
   * Fail-open while `whoami` is unresolved; the engine's gate decides.
   */
  const canPost = useCan(CAP.post);

  /**
   * The person's view of the page (the gear). `jobs` is the owner's pick «Nach Arbeit»: the bills by what to do next; it
   * asks the engine for the groups too. `list` opens a bill below its row, `side` beside the list with its original.
   */
  const [layoutPref] = usePref<string>('payables.page_layout');
  const [columnsPref] = usePref<string>('payables.columns');
  const [agingPref] = usePref<string>('payables.aging');
  const [horizonPref] = usePref<string>('payables.pay_horizon_days');
  /** D362: an opened bill as lines on the list's columns (the pick), or as the overview it was before. */
  const [rowPref] = usePref<string>('payables.row_open');
  const asLines = rowPref === 'lines';
  /** The picks of 26.12.2026: where the acts of a bill stand, and how one that is not simply open opens. */
  const [actsPref] = usePref<string>('payables.row_acts');
  const [statesPref] = usePref<string>('payables.row_states');
  const dots = asLines && actsPref !== 'document_line';
  const stateLines = asLines && statesPref !== 'panel';
  const side = layoutPref === 'side';
  const jobs = layoutPref === 'jobs';
  /** Only the list has the columns the lines stand on; in the other two views an opened bill is the overview. */
  const inLines = asLines && !side && !jobs;
  const payWithinDays = Number(horizonPref);
  const phone = usePhone();
  const [selecting, setSelecting] = useState(false);
  const importAct = useRef<(() => void) | null>(null);
  const exportAct = useRef<((what: 'bills' | 'payments') => void) | null>(null);
  const wideColumns = columnsPref === 'all';
  /** The row open below its line (A) or the bill shown beside the list (C), held with its workspace. */
  const [openRow, setOpenRowState] = useState<{ workspaceId: string | null; id: string } | null>(() => {
    // Written as the row led to another page: «Zurück» finds it open.
    const row = params.get('row');
    return row === null ? null : { workspaceId, id: row };
  });
  const [sideLimit, setSideLimit] = useState(SIDE_PAGE);

  const statusParam = params.get('status');
  const vendorParam = params.get('vendor');
  // kr-list-views: the gross floor ("Betrag ab"), in minor units (`list_vendor_bills.minAmountMinor`).
  const minAmountRaw = params.get('minAmount');
  const minAmountParam = minAmountRaw !== null && /^\d+$/.test(minAmountRaw) ? minAmountRaw : null;
  // closing-1: the day the list is ASKED for (`?openAsOf=`). What it SHOWS is `day` below, the answer's own.
  const openAsOfRaw = params.get('openAsOf');
  const openAsOf = openAsOfRaw !== null && isDay(openAsOfRaw) ? openAsOfRaw : null;
  // kr-list-tabs: the list tab (`?tab=`), absent for "Alle", the list as it always was.
  const tabRaw = params.get('tab');
  const tabParam: BillsTab | null = (BILLS_TABS as readonly string[]).includes(tabRaw ?? '') ? (tabRaw as BillsTab) : null;
  const otherView: OtherView | null = (OTHER_VIEWS as readonly string[]).includes(tabRaw ?? '') ? (tabRaw as OtherView) : null;
  // A49: the bill a credit note is being recorded for (`?creditFor=`), set by "Gutschrift erfassen".
  const creditFor = params.get('creditFor');
  const billParam = params.get('bill');
  const creating = params.get('new') === '1';

  /**
   * "Zahlung erfassen" NAVIGATES to A14's Werkbank matcher (D113), the bill's open amount and the
   * direction seeded on the URL, rather than opening a forked overlay here. The candidate list, the
   * posting preview, the confirmation and the write are all A14's: this surface only says which
   * payment it is about, and now it says so with a link.
   */
  const openPay = useCallback(
    (bill: VendorBill) => {
      const query = new URLSearchParams({ direction: 'outgoing', amount: (bill.openMinor / 100).toFixed(2) });
      if (bill.vendorReference !== null) query.set('reference', bill.vendorReference);
      navigate(`/payments/new?${query.toString()}`);
    },
    [navigate],
  );

  /**
   * The list read, held WITH the workspace it was read in. A list surface does not remount on a
   * workspace switch, so a view from the workspace just left must never render under the new one, not
   * even for the one frame before the new read starts: `view` below is null unless its workspace is the
   * current one. The same holds for the Commit moment's row.
   */
  const [held, setHeld] = useState<{ workspaceId: string; view: BillsView | null } | null>(null);
  const view = held !== null && held.workspaceId === workspaceId ? held.view : null;
  /**
   * The one source of the day: the answer on the screen, whether the address or a saved view asked for it. The head, the
   * aging, the rows, the sum, the export and the panel all read it, so none can speak of another day than its neighbour.
   */
  const day = view?.day ?? null;
  // The Commit moment (D122 D-I): the bill the editor just posted or captured lands in the list.
  const [justSaved, setJustSaved] = useState<{ workspaceId: string | null; id: string } | null>(null);
  const justSavedId = justSaved !== null && justSaved.workspaceId === workspaceId ? justSaved.id : null;
  useCommitAck(justSavedId, view);
  const [search, setSearch] = useState('');
  /**
   * kr-list-search: the search is the ENGINE's (`list_vendor_bills.q`), over every bill in the
   * workspace rather than the rows already loaded, asked once the typing pauses. `query` is the text
   * the last read was asked with.
   */
  const [query, setQuery] = useState('');
  useEffect(() => {
    const handle = setTimeout(() => setQuery(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [search]);
  // kr-list-sort: the order of the answered rows; null is the engine's own order (newest first).
  const [sort, setSort] = useState<SortState | null>(null);
  /**
   * kr-list-views: the chosen G00 saved view, held WITH its workspace (a view id names a view of one
   * workspace only), and the views `list_saved_views` offers. The save form is open while `viewName`
   * is a string.
   */
  const [chosenView, setChosenView] = useState<{ workspaceId: string; id: string } | null>(null);
  const savedViewId = chosenView !== null && chosenView.workspaceId === workspaceId ? chosenView.id : null;
  const [views, setViews] = useState<{ workspaceId: string; list: SavedViewDto[] } | null>(null);
  const viewList = views !== null && views.workspaceId === workspaceId ? views.list : [];
  const [viewName, setViewName] = useState<string | null>(null);
  const [viewBusy, setViewBusy] = useState(false);
  const [viewError, setViewError] = useState<Err | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  /** The chosen view holds a filter the engine refuses (a day that is none): said as such, with the way out of the view. */
  const [viewRefused, setViewRefused] = useState(false);
  const [denied, setDenied] = useState(false);

  // Only the NEWEST read may land: an older answer (another filter, another workspace) is dropped.
  const readSeq = useRef(0);
  /** `quiet`: read again behind a press in an opened row. The table stays, so the row keeps what it says and the pointer its place. */
  const load = useCallback(async (quiet?: boolean) => {
    const seq = ++readSeq.current;
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (quiet !== true) setLoading(true);
    setFailed(false);
    setViewRefused(false);
    setDenied(false);
    const response = await client.call('list_vendor_bills', {
      workspaceId,
      ...(statusParam === null ? {} : { status: statusParam }),
      ...(vendorParam === null ? {} : { vendorId: vendorParam }),
      ...(minAmountParam === null ? {} : { minAmountMinor: Number(minAmountParam) }),
      ...(openAsOf === null ? {} : { openAsOf }),
      ...(query === '' ? {} : { q: query }),
      ...(savedViewId === null ? {} : { savedViewId }),
      // As lines too: a draft's line says what comes before «Buchen» (a second person, a rate, a number used twice).
      ...((jobs || (inLines && stateLines)) && openAsOf === null ? { worklist: true, payWithinDays } : {}),
    });
    if (seq !== readSeq.current) return;
    if (isErr(response.body)) {
      // A24: a missing capability is its own state, not an error banner. Only a denied READ is here.
      if (response.body.error === 'permission_denied' || response.status === 403) setDenied(true);
      else {
        setFailed(true);
        setViewRefused(savedViewId !== null && response.body.error === 'invalid_input');
      }
      setLoading(false);
      return;
    }
    const parsed = parseBills(response.body);
    if (parsed === null) setFailed(true);
    setHeld({ workspaceId, view: parsed });
    setLoading(false);
  }, [client, workspaceId, statusParam, vendorParam, minAmountParam, openAsOf, query, savedViewId, jobs, inLines, stateLines, payWithinDays]);

  useEffect(() => {
    void load();
  }, [load]);

  /** What the presses of the opened row booked (D362: «gebucht», «zugewiesen», with «Rückgängig»), for the bill that is open. */
  const [bookedInRow, setBookedInRow] = useState<{ billId: string; lines: Booked[] } | null>(null);
  /** An entry of a row's three dots, on its way to the opened row that does it. */
  const [askedOf, setAskedOf] = useState<{ billId: string; act: RowAct; n: number } | null>(null);
  const askedCount = useRef(0);
  const clearAsked = useCallback(() => setAskedOf(null), []);
  /** The form of the dots that stands beside the list, for the bill whose row is open. */
  const [dock, setDock] = useState<{ billId: string; kind: DockKind } | null>(null);
  const [creditsRead, setCreditsRead] = useState(0);
  const [bench, benchCovers, tight] = useBench(inLines && dots && !phone, dock !== null);
  /** What the company switched on, for the entries of the dots. */
  const rules = {
    correct: ['booking_day', 'today'].includes(String(useSetting(inLines ? workspaceId : null, 'bills.correct_booked'))),
    due: ['reason', 'free'].includes(String(useSetting(inLines ? workspaceId : null, 'bills.due_change'))),
    parts: useSetting(inLines ? workspaceId : null, 'bills.parts') === 'on',
  };
  /** The live payment runs, by the bill in them: one read for the whole list, and none while no bill is in one. */
  const [runs, setRuns] = useState<{ workspaceId: string; byBill: Map<string, BillRun> } | null>(null);
  const inRuns = inLines && stateLines ? [...new Set((view?.bills ?? []).flatMap((b) => (b.liveBatchId == null ? [] : [b.liveBatchId])))].sort().join(' ') : '';
  useEffect(() => {
    if (workspaceId === null || inRuns === '') return undefined;
    let live = true;
    void client.call('list_payment_batches', { workspaceId }).then((response) => {
      if (live && !isErr(response.body)) setRuns({ workspaceId, byBill: parseRuns(response.body) });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, inRuns]);
  const runOf = (bill: VendorBill): BillRun | null => {
    const run = runs !== null && runs.workspaceId === workspaceId ? (runs.byBill.get(bill.id) ?? null) : null;
    return run !== null && run.id === bill.liveBatchId ? run : null;
  };
  const seatName = useSeatNames();
  const nameOf = useCallback((id: string | null | undefined): string | null => (id == null || id === '' ? null : seatName(id).label), [seatName]);
  /** What the page says when a press in an opened row booked nothing. */
  const money = useMoneyToast(workspaceId, () => void load());
  const undone = useUndoToast('pill', { cross: false });

  /** The saved views of this workspace (G00). A failed read offers none; the list itself still works. */
  const viewsSeq = useRef(0);
  const loadViews = useCallback(async () => {
    const seq = ++viewsSeq.current;
    if (workspaceId === null) return;
    const response = await client.call('list_saved_views', { workspaceId, entityKind: VIEW_KIND });
    if (seq !== viewsSeq.current) return;
    const raw = isErr(response.body) ? [] : (response.body as { savedViews?: unknown }).savedViews;
    setViews({ workspaceId, list: Array.isArray(raw) ? (raw as SavedViewDto[]) : [] });
  }, [client, workspaceId]);

  useEffect(() => {
    void loadViews();
  }, [loadViews]);

  /**
   * Save what the list shows now as a named view: the filters and the search, exactly the keys
   * `list_vendor_bills` reads back from it (`status`, `vendorId`, `minAmountMinor`, `openAsOf`, `q`), and the
   * order as the view's own `sort`. What a chosen view already holds is kept underneath, as the engine merges it, so a
   * view saved from a view shows the same list, its day included. One key per act (D153).
   */
  const saveView = useCallback(async () => {
    if (workspaceId === null || viewName === null || viewName.trim() === '') return;
    setViewBusy(true);
    setViewError(null);
    const response = await client.call('create_saved_view', {
      workspaceId,
      entityKind: VIEW_KIND,
      name: viewName.trim(),
      filters: {
        ...(viewList.find((v) => v.viewId === savedViewId)?.filters ?? {}),
        ...(statusParam === null ? {} : { status: statusParam }),
        ...(vendorParam === null ? {} : { vendorId: vendorParam }),
        ...(minAmountParam === null ? {} : { minAmountMinor: Number(minAmountParam) }),
        ...(openAsOf === null ? {} : { openAsOf }),
        ...(query === '' ? {} : { q: query }),
      },
      ...(sort === null ? {} : { sort: [{ field: sort.key, direction: sort.direction }] }),
      idempotencyKey: crypto.randomUUID(),
    });
    setViewBusy(false);
    if (isErr(response.body)) {
      setViewError(response.body);
      return;
    }
    const created = (response.body as { savedView?: { viewId?: unknown } }).savedView;
    setViewName(null);
    await loadViews();
    if (typeof created?.viewId === 'string') {
      // The new view now carries the filters, so they leave the URL and the view alone narrows the list.
      setChosenView({ workspaceId, id: created.viewId });
      const next = new URLSearchParams(params);
      for (const key of ['status', 'vendor', 'minAmount', 'openAsOf']) next.delete(key);
      setParams(next, { replace: false });
      setSearch('');
      setQuery('');
    }
  }, [client, workspaceId, viewName, statusParam, vendorParam, minAmountParam, openAsOf, query, sort, savedViewId, views, loadViews, params, setParams]);

  /** Delete the chosen view (G00 `delete_saved_view`); the list falls back to no view. */
  const deleteView = useCallback(async () => {
    if (workspaceId === null || savedViewId === null) return;
    setViewBusy(true);
    setViewError(null);
    const response = await client.call('delete_saved_view', {
      workspaceId,
      viewId: savedViewId,
      idempotencyKey: crypto.randomUUID(),
    });
    setViewBusy(false);
    if (isErr(response.body)) {
      setViewError(response.body);
      return;
    }
    setChosenView(null);
    await loadViews();
  }, [client, workspaceId, savedViewId, loadViews]);

  const setParam = useCallback(
    (key: string, value: string | null) => {
      const next = new URLSearchParams(params);
      if (value === null) next.delete(key);
      else next.set(key, value);
      setParams(next, { replace: false });
    },
    [params, setParams],
  );

  /**
   * Back to today. A day from the address leaves it; a day from a saved view leaves the view, and the view's other
   * filters stay as the page's own, so only the day changes.
   */
  const leaveDay = () => {
    const next = new URLSearchParams(params);
    next.delete('openAsOf');
    const stored = viewList.find((v) => v.viewId === savedViewId)?.filters ?? {};
    if ('openAsOf' in stored) {
      const own: [string, unknown][] = [['status', stored.status], ['vendor', stored.vendorId], ['minAmount', stored.minAmountMinor]];
      for (const [key, value] of own) if ((typeof value === 'string' || typeof value === 'number') && !next.has(key)) next.set(key, String(value));
      if (typeof stored.q === 'string' && query === '') {
        setSearch(stored.q);
        setQuery(stored.q);
      }
      setChosenView(null);
    }
    setParams(next, { replace: false });
  };

  /**
   * A WORKSPACE SWITCH LEAVES THE OPEN BILL BEHIND. The drawer's `bill`/`new` params belong to the
   * workspace they were opened in (a bill id can recur in another workspace), so a switch drops them,
   * and the drawer itself is keyed by the workspace below, so a half-typed capture never carries over.
   */
  const shownWorkspace = useRef(workspaceId);
  useEffect(() => {
    if (shownWorkspace.current === workspaceId) return;
    shownWorkspace.current = workspaceId;
    // D153: the search, the sort and an open save form belong to the workspace just left.
    setSearch('');
    setQuery('');
    setSort(null);
    setViewName(null);
    setViewError(null);
    if (!params.has('bill') && !params.has('new') && !params.has('creditFor')) return;
    const next = new URLSearchParams(params);
    for (const key of ['new', 'bill', 'creditFor']) next.delete(key);
    setParams(next, { replace: true });
  }, [workspaceId, params, setParams]);

  /** "Gutschrift erfassen" from a bill: the Gutschriften view with the form open on that bill. */
  const openCreditFor = useCallback(
    (billId: string) => {
      const next = new URLSearchParams(params);
      for (const key of ['new', 'bill']) next.delete(key);
      next.set('tab', 'credits');
      next.set('creditFor', billId);
      setParams(next, { replace: false });
    },
    [params, setParams],
  );

  /** What a correction left with the voided bill, said in the draft it opened. */
  const [left, setLeft] = useState<{ billId: string; items: readonly string[] } | null>(null);

  const closeDrawer = useCallback(() => {
    const next = new URLSearchParams(params);
    for (const key of ['new', 'bill']) next.delete(key);
    setParams(next, { replace: false });
  }, [params, setParams]);

  /** The vendors offered by the filter, from the rows the engine actually returned. */
  const vendorOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const bill of view?.bills ?? []) {
      if (byId.get(bill.vendorId) === undefined || byId.get(bill.vendorId) === '') {
        byId.set(bill.vendorId, bill.vendorName ?? '');
      }
    }
    // The selected value is folded in so the control can always show what it is set to, even when the
    // narrowed read came back with no rows carrying its name. The same trick A16's currency filter uses.
    if (vendorParam !== null && !byId.has(vendorParam)) byId.set(vendorParam, '');
    return [...byId.entries()]
      .map(([id, name]) => ({ id, label: name === '' ? t('bills.filter.vendorById', { id }) : name }))
      .sort((a, b) => a.label.localeCompare(b.label, 'de-CH'));
  }, [view, vendorParam, t]);

  /**
   * A bill the list read does not carry (it is capped, or a filter hides it, critic L-c) is read BY ID, so
   * `?bill=` and "Öffnen" after a key conflict always open the bill they name. Held with its workspace,
   * and only the newest read lands.
   */
  const [byId, setById] = useState<{ workspaceId: string; bill: VendorBill } | null>(null);
  const inList = billParam === null ? null : (view?.bills.find((b) => b.id === billParam) ?? null);
  const byIdSeq = useRef(0);
  useEffect(() => {
    const seq = ++byIdSeq.current;
    if (workspaceId === null || billParam === null || loading || view === null || inList !== null) return;
    if (byId !== null && byId.workspaceId === workspaceId && byId.bill.id === billParam) return;
    void client.call('get_vendor_bill', { workspaceId, vendorBillId: billParam }).then((response) => {
      if (seq !== byIdSeq.current || isErr(response.body)) return;
      const bill = parseBill((response.body as { vendorBill?: unknown }).vendorBill);
      if (bill !== null) setById({ workspaceId, bill });
    });
  }, [client, workspaceId, billParam, loading, view, inList, byId]);
  const selected = useMemo(
    () =>
      inList ??
      (billParam !== null && byId !== null && byId.workspaceId === workspaceId && byId.bill.id === billParam ? byId.bill : null),
    [inList, billParam, byId, workspaceId],
  );
  const openRowId = openRow !== null && openRow.workspaceId === workspaceId ? openRow.id : null;
  const setOpenRow = (id: string | null) => {
    setOpenRowState(id === null ? null : { workspaceId, id });
    if (id !== openRowId) {
      if (params.has('row')) {
        const next = new URLSearchParams(params);
        next.delete('row');
        setParams(next, { replace: true });
      }
      // «storniert, neu als Entwurf» belongs to the moment of the press: opened again the copy is a draft like any other.
      setBookedInRow((now) => (now !== null && now.billId === openRowId ? { ...now, lines: now.lines.filter((l) => l.kind !== 'act' || l.act !== 'fix') } : now));
    }
    // The panel belongs to the open row: another row, or none, closes it.
    setDock((now) => (now !== null && now.billId === id ? now : null));
  };
  /** Escape closes what stands over the row first (a menu, a day, the panel), then the row, and the focus goes to its chevron. */
  const closeRow = useRef<() => void>(() => undefined);
  closeRow.current = () => {
    const row = document.querySelector<HTMLElement>('.data-table-row [aria-expanded="true"].data-table-expand-toggle');
    setOpenRow(null);
    row?.focus({ preventScroll: true });
  };
  const rowOpen = openRowId !== null && inLines;
  useEffect(() => {
    if (!rowOpen) return undefined;
    // On its way down: what is open now closes itself with this press, and would be gone on the way back up.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector(OVER_THE_ROW) !== null) return;
      // A field elsewhere on the page (the search) has its own Escape.
      const at = event.target instanceof HTMLElement ? event.target : null;
      if (at !== null && at.matches('input, textarea, select, [contenteditable]') && at.closest('.bill-lines') === null) return;
      closeRow.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [rowOpen]);
  const keepInTab = useCallback((bill: VendorBill) => inTab(bill, tabParam), [tabParam]);
  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('bills.error.permissionDenied.read')} />;

  const settled = !loading && !failed && view !== null;
  const filterActive =
    statusParam !== null ||
    tabParam !== null ||
    vendorParam !== null ||
    minAmountParam !== null ||
    openAsOf !== null ||
    query !== '' ||
    savedViewId !== null;
  // The rows are the engine's answer to the search and the filters; the tab partitions that answer and
  // the sort orders it. Nothing is searched or filtered by text here.
  // On a past day every row is drawn as of it (`billOnDay`); `raw` keeps the bill as it stands today, for the panel.
  const raw = view?.bills ?? [];
  const answered = day === null ? raw : raw.map(billOnDay);
  const today = (bill: VendorBill) => raw.find((b) => b.id === bill.id) ?? bill;
  const counts = tabCounts(answered);
  const tab = day !== null && tabParam !== null && !DAY_TABS.includes(tabParam) ? null : tabParam;
  const inThisTab = answered.filter((bill) => inTab(bill, tab));
  const shown =
    sort !== null && SORTABLE_COLUMNS.includes(sort.key) ? sortBills(inThisTab, sort.key as BillSortKey, sort.direction) : inThisTab;
  const bands = view === null ? [] : agingBands(view);
  // kr-list-search: an empty search says "Keine Treffer", not the filter sentence.
  const searchOnly = query !== '' && statusParam === null && vendorParam === null && minAmountParam === null && openAsOf === null && tabParam === null && savedViewId === null;
  const baseCurrency = view?.baseCurrency ?? 'CHF';
  const facets: FilterFacet[] = [
    {
      key: 'status',
      label: t('bills.column.status'),
      // Every bill open on a past day was posted on it.
      options: VENDOR_BILL_STATUSES.filter((status) => day === null || status === 'posted' || status === statusParam).map((status) => ({ value: status, label: t(`bills.status.${status}`) })),
      value: statusParam,
      onChange: (value) => setParam('status', value),
    },
    {
      key: 'vendor',
      label: t('bills.vendor'),
      options: vendorOptions.map((option) => ({ value: option.id, label: option.label })),
      value: vendorParam,
      onChange: (value) => setParam('vendor', value),
    },
    {
      // kr-list-views: "Betrag ab CHF 5'000", the floor a saved view such as "offen über CHF 5'000" keeps.
      key: 'minAmount',
      label: t('bills.filter.minAmount'),
      options: MIN_AMOUNT_FLOORS.map((floor) => ({
        value: String(floor),
        label: t('bills.filter.minAmountOption', { amount: formatMoney(floor, baseCurrency) }),
      })),
      value: minAmountParam,
      onChange: (value) => setParam('minAmount', value),
    },
  ];
  const chosenViewDto = viewList.find((v) => v.viewId === savedViewId) ?? null;


  /**
   * The list columns of layout A, the mockup's: Nr., Lieferant, Zustand, Datum, Fällig, the signs, Offen. With
   * `payables.columns` = `all` the expense account, the supplier reference and the gross amount join. Text
   * left-aligns; every money column is `numeric` (right-aligned, tabular, one line, K-18). EVERY FIGURE IS THE
   * ENGINE'S, printed verbatim from the row with its own sign (K-39), in the row's OWN currency.
   */
  const classic: DataTableColumn<VendorBill>[] = [
    {
      key: 'number',
      header: t('bills.column.number'),
      // D237 (kr-head-own-number): the bill's own voucher number, once posted; a draft shows none.
      render: (bill) => <span className="bills-nowrap">{bill.entryNumber ?? ''}</span>,
    },
    {
      key: 'vendor',
      header: t('bills.vendor'),
      // The supplier names the row: a draft has no number yet, so the number cannot be the row header.
      rowHeader: true,
      width: '26%',
      sortable: true,
      render: (bill) => {
        const name = bill.vendorName ?? t('bills.unknownVendor');
        return (
          <span className="bills-clip" title={name}>
            {name}
          </span>
        );
      },
    },
    {
      key: 'status',
      header: t('bills.column.status'),
      // The engine's word (K-22); overdue turns it to warn, and the sign beside the amount says by how much.
      render: (bill) => <Status kind={billStatusKind(bill)} label={t(`bills.status.${bill.displayStatus}`)} />,
    },
    {
      key: 'billDate',
      header: t('bills.column.billDate'),
      sortable: true,
      render: (bill) => <span className="bills-nowrap">{formatDate(bill.billDate)}</span>,
    },
    {
      key: 'dueDate',
      header: t('bills.dueDate'),
      sortable: true,
      render: (bill) => (
        <span className="bills-nowrap">{bill.dueDate === null ? t('bills.noDueDate') : formatDate(bill.dueDate)}</span>
      ),
    },
    ...(wideColumns
      ? ([
          {
            key: 'account',
            header: t('bills.column.account'),
            render: (bill) => {
              const account = [bill.expenseAccountNumber, bill.expenseAccountName].filter((x) => x !== null && x !== '').join(' ');
              return (
                <span className="bills-clip" title={account}>
                  {bill.expenseAccountNumber ?? ''}
                </span>
              );
            },
          },
          {
            key: 'reference',
            header: t('bills.column.vendorReference'),
            render: (bill) => {
              const reference = bill.vendorReference ?? '';
              return (
                <span className="bills-clip" title={reference}>
                  {reference}
                </span>
              );
            },
          },
          {
            key: 'gross',
            header: t('bills.column.gross'),
            numeric: true,
            sortable: true,
            render: (bill) => formatMoney(bill.grossMinor, bill.currency),
          },
        ] satisfies DataTableColumn<VendorBill>[])
      : []),
    {
      key: 'signs',
      header: t('bills.column.signs'),
      headerHidden: true,
      render: (bill) => <BillSigns bill={bill} />,
    },
    {
      key: 'open',
      header: day === null ? t('bills.column.open') : t('bills.column.openOn', { date: formatDate(day) }),
      numeric: true,
      // A draft owes its gross once posted; a voided bill owes nothing and shows nothing.
      render: (bill) =>
        bill.status === 'posted'
          ? formatMoney(bill.openMinor, bill.currency)
          : bill.status === 'draft'
            ? (stateLines ? formatMoney(bill.grossMinor, bill.currency) : <span className="bills-dim">{formatMoney(bill.grossMinor, bill.currency)}</span>)
            : '',
    },
    // What is open today, which is what a payment settles: only when a bill of the list changed since its day (S32).
    ...(shown.some((bill) => changedSince(today(bill)))
      ? ([
          {
            key: 'openToday',
            header: t('bills.column.openToday'),
            numeric: true,
            render: (bill) => <span className="bills-dim">{formatMoney(today(bill).openMinor, bill.currency)}</span>,
          },
        ] satisfies DataTableColumn<VendorBill>[])
      : []),
  ];
  /**
   * As lines (D362) the list has the columns the lines stand on, in the drawn order: Rechnung, Lieferant, Fällig, Tage,
   * Offen, and the state last, where the acts of an opened bill stand. The signs join the state; the bill's date and the
   * wide columns stand between the days and the amount.
   */
  const pick = (key: string) => classic.find((c) => c.key === key) as DataTableColumn<VendorBill>;
  const word = (bill: VendorBill) =>
    stateLines ? (
      <BillWord bill={bill} run={runOf(bill)} nameOf={nameOf} />
    ) : (
      <span className="bills-state">
        <Status kind={billStatusKind(bill)} label={t(`bills.status.${bill.displayStatus}`)} />
        <BillSigns bill={bill} />
      </span>
    );
  /** The three dots of a row: a press opens the row too, and what is chosen is done there. */
  const rowDots = (bill: VendorBill) => {
    const items = dots ? rowActs(today(bill), { canPost, canPay }, rules) : [];
    if (items.length === 0) return null;
    return (
      <span className="bills-dots" data-dots={bill.id} onClickCapture={() => setOpenRow(bill.id)}>
        <OverflowMenu
          label={t('bills.rowActionsFor', { row: bill.vendorReference ?? t('bills.noReference') })}
          rows
          sheet={phone}
          items={items.map((i): OverflowMenuItem => ({ key: i.act, label: t(i.label), cause: i.cause === undefined ? undefined : t(i.cause), onSelect: () => setAskedOf({ billId: bill.id, act: i.act, n: (askedCount.current += 1) }) }))}
        />
      </span>
    );
  };
  /** What is open, or what a draft would owe; the list's own currency goes without saying. */
  const plainAmount = (bill: VendorBill) => `${bill.currency === baseCurrency ? '' : `${bill.currency} `}${amountText(bill.status === 'draft' ? bill.grossMinor : bill.openMinor)}`;
  /** On a phone a bill is two lines: its number over its supplier, its amount over its day; a third only for a state of its own. */
  const phoneColumns: DataTableColumn<VendorBill>[] = [
    {
      key: 'vendor',
      header: t('bills.vendor'),
      width: 'auto',
      rowHeader: true,
      render: (bill) => (
        <span className="bills-two">
          <b className="t-num bills-number">{bill.entryNumber ?? ''}</b>
          <span>{bill.vendorName ?? t('bills.unknownVendor')}</span>
          {(bill.status !== 'posted' || bill.openMinor <= 0 || (bill.liveBatchId ?? null) !== null || bill.holdReason || bill.vendorHoldReason !== undefined || bill.displayStatus === 'partly_paid') && <small>{word(bill)}</small>}
        </span>
      ),
    },
    {
      key: 'open',
      header: pick('open').header,
      numeric: true,
      width: '112px',
      render: (bill) => (
        <span className="bills-two">
          <b>{bill.status === 'void' ? '' : plainAmount(bill)}</b>
          <span>{bill.dueDate === null ? '' : formatDate(bill.dueDate)}</span>
        </span>
      ),
    },
    ...(dots ? [{ key: 'status', header: t('bills.act.more'), headerHidden: true, control: true, width: '50px', render: rowDots }] : []),
  ];
  const columns: DataTableColumn<VendorBill>[] = !asLines
    ? classic
    : phone && stateLines
      ? phoneColumns
      : [
        // The room each part of a line needs; the supplier's column takes what is left, as on the picked page.
        { ...pick('number'), width: tight ? '92px' : '120px', render: (bill: VendorBill) => <span className="bills-nowrap bills-number">{bill.entryNumber ?? ''}</span> },
        { ...pick('vendor'), width: 'auto', render: (bill: VendorBill) => <span className="bills-wrap">{bill.vendorName ?? t('bills.unknownVendor')}</span> },
        { ...pick('dueDate'), width: tight ? '128px' : '148px' },
        ...(tight ? [] : [{
          key: 'days',
          width: '76px',
          header: t('bills.column.days'),
          numeric: true,
          render: (bill: VendorBill) => (bill.status === 'posted' && bill.openMinor > 0 && bill.daysOverdue > 0 ? bill.daysOverdue : ''),
        }]),
        ...(wideColumns ? [pick('billDate')] : []),
        ...classic.filter((c) => c.key === 'account' || c.key === 'reference' || c.key === 'gross'),
        {
          ...pick('open'),
          // 120 holds «EUR 12'345.60»; a longer amount in the list keeps the room it needs.
          width: !tight ? '152px' : shown.some((bill) => plainAmount(bill).length > 13) ? '136px' : '120px',
          // The head names the currency of the list; an amount in another one names its own.
          ...(stateLines && day === null
            ? {
                header: `${t('bills.column.open')} ${baseCurrency}`,
                render: (bill: VendorBill) => (bill.status === 'void' ? '' : plainAmount(bill)),
              }
            : {}),
        },
        ...classic.filter((c) => c.key === 'openToday'),
        {
          ...pick('status'),
          width: tight ? '152px' : '176px',
          render: (bill) => (dots ? <span className="bills-last">{word(bill)}{rowDots(bill)}</span> : word(bill)),
        },
      ];
  const rowName = (bill: VendorBill) => bill.vendorReference ?? t('bills.noReference');
  const openNew = () => setParam('new', '1');

  /** The panel of one bill, always the bill as it stands today, the same under its row (A) and beside the list (C). */
  const panelProps = {
    workspaceId,
    baseCurrency,
    canPost,
    canPay,
    day,
    onEdit: (bill: VendorBill, leftBehind: readonly string[] = []) => {
      setLeft({ billId: bill.id, items: leftBehind });
      setParam('bill', bill.id);
    },
    onPay: openPay,
    onCredit: openCreditFor,
    onChanged: (billId: string) => {
      setJustSaved({ workspaceId, id: billId });
      setById(null);
      void load(inLines);
    },
  };

  const bookedOf = (billId: string): readonly Booked[] => (bookedInRow !== null && bookedInRow.billId === billId && openRowId === billId ? bookedInRow.lines : NO_BOOKED);

  /** What an opened bill holds below its row: the lines (the pick), or the overview. Always the bill as it stands today. */
  const linesProps = {
    ...panelProps,
    phone,
    // The line that booked says so itself («gebucht», «zugewiesen», with «Rückgängig»): the page only reads its figures again.
    onBooked: (_payment: BookedPayment) => {
      setById(null);
      void load(inLines);
    },
    onSetOff: (_setOff: { amountMinor: number; currency: string }) => {
      setById(null);
      void load(inLines);
    },
    onStale: (why?: string) => {
      if (why !== undefined) money.say({ tone: 'warn', message: why });
      setById(null);
      void load(inLines);
    },
    states: stateLines,
    dots,
    onAsked: clearAsked,
    onDock: (kind: DockKind) => openRowId !== null && setDock({ billId: openRowId, kind }),
    creditsRead,
    rules,
    nameOf,
    onOpenAs: (billId: string, lines: Booked[]) => {
      setBookedInRow({ billId, lines });
      setOpenRow(billId);
      setJustSaved({ workspaceId, id: billId });
      void load(inLines);
    },
    // An act with its way back is the dark line with one button; news and refusals keep the page's message.
    onSay: (toast: Parameters<typeof money.say>[0]) => {
      const back = toast.undo;
      if (back === undefined && toast.tone === 'success') undone.say(toast.message);
      else if (back === undefined) money.say(toast);
      // What the way back stored says itself, so nothing more is said of the act it took back.
      else undone.say(toast.message, async () => (back.run(), 'gone' as const));
    },
    onLeave: (href: string) => {
      const next = new URLSearchParams(params);
      if (openRowId !== null) next.set('row', openRowId);
      setParams(next, { replace: true });
      navigate(href);
    },
  };
  const opened = (bill: VendorBill, onOpenOther?: (billId: string) => void) =>
    // «Nach Arbeit» has no columns the lines could stand on, and the picked page draws none for it: the overview.
    <BillPanel bill={bill} {...panelProps} {...(onOpenOther === undefined ? {} : { onOpenOther })} />;

  /** The empty answer, in its three honest forms: no hit, nothing under the filter, no bill at all. */
  const emptyState = searchOnly ? (
    <EmptyState
      title={t('bills.empty.noHits')}
      filtered={{
        onClear: () => {
          setSearch('');
          setQuery('');
        },
        clearLabel: t('bills.empty.filtered.action'),
      }}
    />
  ) : filterActive ? (
    <EmptyState
      title={t('bills.empty.filtered.title')}
      hint={t('bills.empty.filtered.hint')}
      filtered={{
        onClear: () => {
          setSearch('');
          setQuery('');
          setChosenView(null);
          setParams(new URLSearchParams());
        },
        clearLabel: t('bills.empty.filtered.action'),
      }}
    />
  ) : (
    <EmptyState
      title={t('bills.empty.title')}
      hint={t('bills.empty.hint')}
      // kr-list-gate: without `post` the capture is not offered here either.
      {...(canPost ? { action: { label: t('bills.new'), onClick: openNew } } : {})}
    />
  );

  /**
   * kr-list-aging, as the mockup's five tiles: each band a word, the engine's figure and how many bills it holds
   * (a count of the answered rows, never a sum). Hidden by `payables.aging` = `hide`.
   */
  const counted = bandCounts(answered, bands);
  const agingTiles =
    settled && bands.length > 0 && agingPref !== 'hide' ? (
      <dl className="bills-aging" aria-label={t('bills.aging.label')}>
        {bands.map((band) => (
          <div key={band.key} className="bills-aging-band" data-band={band.key}>
            <dt>{t(band.label.key, band.label.params)}</dt>
            <dd className="t-money">{formatMoney(band.minor, view.baseCurrency)}</dd>
            <dd className="bills-aging-count">{(counted[band.key] ?? 0) === 1 ? t('bills.aging.countOne') : t('bills.aging.count', { n: counted[band.key] ?? 0 })}</dd>
          </div>
        ))}
      </dl>
    ) : null;

  /** The view of the list (the mockup's "Offen, Überfällig, Gesperrt, Entwürfe, Alle"), the old tabs as one select. */
  const viewSelect = (
    <Select
      ariaLabel={t('bills.tabs.label')}
      value={tab ?? 'all'}
      options={(['all', ...(day === null ? BILLS_TABS : DAY_TABS)] as const).map((id) => ({
        value: id,
        label: settled ? t('bills.tabs.withCount', { label: t(`bills.tabs.${id}`), n: counts[id] }) : t(`bills.tabs.${id}`),
      }))}
      onChange={(id) => {
        const next = new URLSearchParams(params);
        if (id === 'all') next.delete('tab');
        else next.set('tab', id);
        setOpenRow(null);
        next.delete('row');
        setParams(next, { replace: false });
      }}
    />
  );

  const viewForm = viewName === null ? null : (
    <form
      className="bills-view-form"
      onSubmit={(event) => {
        event.preventDefault();
        void saveView();
      }}
    >
      <input
        className="field"
        aria-label={t('bills.views.name')}
        placeholder={t('bills.views.name')}
        value={viewName}
        autoFocus
        onChange={(event) => setViewName(event.target.value)}
      />
      <button type="submit" className="btn btn--secondary btn--sm" disabled={viewBusy || viewName.trim() === ''}>
        {t('bills.views.saveAction')}
      </button>
      <IconButton
        icon="close"
        small
        name={t('bills.views.cancel')}
        context={t('bills.views.saveContext')}
        onClick={() => setViewName(null)}
      />
    </form>
  );

  /** «Nach Arbeit» is work of today: a past day and the views beside the bills are drawn by their own. */
  const work = jobs && otherView === null && day === null && openAsOf === null;
  const onMenu = (what: 'bills' | 'payments') => () => exportAct.current?.(what);
  const chooseView = (id: string | null) => {
    setViewError(null);
    setChosenView(id === null ? null : { workspaceId, id });
    // The view's own order comes with it (the engine stores it; the browser orders the rows).
    const stored = viewList.find((v) => v.viewId === id)?.sort[0] as { field?: unknown; direction?: unknown } | undefined;
    setSort(
      typeof stored?.field === 'string' && SORTABLE_COLUMNS.includes(stored.field)
        ? { key: stored.field, direction: stored.direction === 'desc' ? 'desc' : 'asc' }
        : null,
    );
  };
  const menu: OverflowMenuItem[] = [
    ...(phone && work ? [{ key: 'select', label: t('bills.work.select'), glyph: <DoneGlyph size={16} />, onSelect: () => setSelecting(true) }] : []),
    { key: 'import', label: t('bills.io.import'), glyph: <ImportGlyph size={16} />, disabled: !canPost, onSelect: () => importAct.current?.() },
    { key: 'bills', label: t('bills.work.menu.exportBills'), glyph: <DownloadGlyph size={16} />, onSelect: onMenu('bills') },
    { key: 'payments', label: t('bills.work.menu.exportPayments'), glyph: <DownloadGlyph size={16} />, onSelect: onMenu('payments') },
    { key: 'reports', label: t('bills.tabs.reports'), glyph: <TrendGlyph size={16} />, onSelect: () => setParam('tab', otherView === 'reports' ? null : 'reports') },
    ...viewList.map((v): OverflowMenuItem => ({ key: `view:${v.viewId}`, group: t('bills.views.label'), label: v.name, checked: v.viewId === savedViewId, onSelect: () => chooseView(v.viewId === savedViewId ? null : v.viewId) })),
    { key: 'save', group: t('bills.views.label'), label: t('bills.views.save'), glyph: <AddGlyph size={16} />, onSelect: () => setViewName('') },
    ...(chosenViewDto !== null && !chosenViewDto.shared ? [{ key: 'delete', group: t('bills.views.label'), label: t('bills.views.delete'), glyph: <RemoveGlyph size={16} />, disabled: viewBusy, onSelect: () => void deleteView() }] : []),
  ];
  const chips: HeadChip[] = [
    ...(otherView === 'reports' ? [{ key: 'reports', words: t('bills.tabs.reports'), onClear: () => setParam('tab', null) }] : []),
    ...(tab === null || otherView !== null ? [] : [{ key: 'tab', words: t(`bills.tabs.${tab}`), onClear: () => setParam('tab', null) }]),
    ...(otherView !== null ? [] : facets.flatMap((f): HeadChip[] => (f.value === null ? [] : [{ key: f.key, words: f.options.find((o) => o.value === f.value)?.label ?? f.value, onClear: () => f.onChange(null) }]))),
    ...(chosenViewDto === null || otherView !== null ? [] : [{ key: 'view', words: chosenViewDto.name, onClear: () => setChosenView(null) }]),
  ];

  const docked = dock !== null && inLines && dots && otherView === null && dock.billId === openRowId ? (raw.find((b) => b.id === dock.billId) ?? null) : null;
  const leaveDock = () => {
    const id = dock?.billId;
    setDock(null);
    // The menu that opened it is gone: the focus goes back to the three dots it stood at.
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-dots="${CSS.escape(id ?? '')}"] button`)?.focus({ preventScroll: true }));
  };
  const readAgain = () => {
    setById(null);
    void load(true);
  };
  const page = (
    <section className={side ? 'bills bills--side' : jobs ? 'bills bills--jobs' : inLines && phone && stateLines ? 'bills bills--two' : 'bills'} aria-labelledby="bills-title">
      {jobs ? (
        <>
          <BillsWorkHead
            nav={nav}
            view={work && settled ? view : null}
            chips={chips}
            search={search}
            onSearch={(text) => {
              setSearch(text);
              if (otherView !== null && text !== '') setParam('tab', null);
            }}
            canPost={canPost}
            onNew={openNew}
            menu={menu}
            gear={<BillsGear workspaceId={workspaceId} layout="jobs" />}
            {...(viewName === null ? {} : { toolbar: viewForm })}
            phone={phone}
          />
          <BillsImport workspaceId={workspaceId} canPost={canPost} onImported={() => void load()} ask={importAct} />
          <BillsExport workspaceId={workspaceId} day={day} ask={exportAct} />
        </>
      ) : (
      <SurfaceHeader
        title={t('bills.title')}
        titleId="bills-title"
        count={settled && otherView === null ? shown.length : undefined}
        help={<SurfaceHelp surface="Bills" />}
        actions={
          <>
            <BillsImport workspaceId={workspaceId} canPost={canPost} onImported={() => void load()} />
            <BillsExport workspaceId={workspaceId} day={day} />
            <IconButton
              icon="trend"
              small
              name={t('bills.tabs.reports')}
              context=""
              aria-pressed={otherView === 'reports'}
              onClick={() => setParam('tab', otherView === 'reports' ? null : 'reports')}
            />
            <BillsGear workspaceId={workspaceId} layout={side ? 'side' : 'list'} />
            <button
              type="button"
              className="btn btn--primary"
              // kr-list-gate: pre-disabled without `post`, its reason on hover.
              disabled={!canPost}
              title={!canPost ? t('bills.needsPostRight') : undefined}
              onClick={openNew}
            >
              {t('bills.new')}
            </button>
          </>
        }
      />
      )}

      {/*
        closing-1: on a past day the line names the day beside its sum, with the × back to today; the total, the aging and
        the difference to account 2000 are all the answer's, as of that day.
        The header total is the BASE-currency open figure, labelled as such, because that is the figure the
        reconciliation is about: a skeleton while loading, the verbatim engine figure when settled, and NOTHING
        during an error rather than a plausible `CHF 0.00`. The reconciliation line shows only over the whole
        workspace (`filtered`), one line, its sentence behind the (i) (D152).
      */}
      {otherView === null && !work && (
        <div className="bills-summary">
          {loading ? (
            <p className="bills-total bills-total--pending" aria-hidden="true">
              <span className="bills-total-skeleton" />
            </p>
          ) : settled && day !== null ? (
            <div className="bills-total bills-total--day">
              <span>
                {tRich('bills.headerTotalOn', {
                  date: formatDate(day),
                  total: <span className="t-money">{formatMoney(view.baseTotalOpenMinor, view.baseCurrency)}</span>,
                })}
              </span>
              <IconButton quiet={false} icon="close" small placement="bottom" name={t('bills.leaveDay')} context="" onClick={leaveDay} />
            </div>
          ) : settled ? (
            <p className="bills-total">
              {tRich('bills.headerTotal', {
                total: <span className="t-money">{formatMoney(view.baseTotalOpenMinor, view.baseCurrency)}</span>,
              })}
            </p>
          ) : null}

          {/* What the closing takes off the bills, named, so this sum and the closing's own agree (S13). */}
          {settled && !view.filtered && (view.openCreditMinor ?? 0) !== 0 && (
            <button type="button" className="bills-offset" onClick={() => setParam('tab', 'credits')}>
              {t('bills.offset.credits', { amount: formatMoney(-(view.openCreditMinor ?? 0), view.baseCurrency) })}
            </button>
          )}
          {settled && !view.filtered && (view.openReversalsMinor ?? 0) !== 0 && (
            <span className="bills-offset">
              {t('bills.offset.reversals', { amount: formatMoney(-(view.openReversalsMinor ?? 0), view.baseCurrency) })}
            </span>
          )}

          {settled && !view.reconciled && !view.filtered && (
            <p className="bills-mismatch" role="status">
              <AlertGlyph className="bills-mismatch-glyph" size={16} />
              <span className="bills-mismatch-title">
                {tRich('bills.reconciliation.short', {
                  difference: <span className="t-money">{formatMoney(view.reconciliationDifferenceMinor, view.baseCurrency)}</span>,
                })}
              </span>
              <PageExplain
                of="billsDifference"
                values={{ difference: formatMoney(view.reconciliationDifferenceMinor, view.baseCurrency), list: formatMoney(view.workspaceBaseTotalOpenMinor, view.baseCurrency), ledger: formatMoney(view.payablesBalanceMinor, view.baseCurrency) }}
                draw={() => (
              <IconButton
                icon="info"
                small
                placement="bottom"
                name={t('bills.reconciliation.info')}
                context={
                  <span className="bills-mismatch-explain">
                    {tRich('bills.reconciliation.mismatch', {
                      difference: (
                        <span className="t-money">{formatMoney(view.reconciliationDifferenceMinor, view.baseCurrency)}</span>
                      ),
                      list: <span className="t-money">{formatMoney(view.workspaceBaseTotalOpenMinor, view.baseCurrency)}</span>,
                      ledger: <span className="t-money">{formatMoney(view.payablesBalanceMinor, view.baseCurrency)}</span>,
                    })}{' '}
                    {t('bills.reconciliation.hint')}
                  </span>
                }
              />
                )}
              />
            </p>
          )}
        </div>
      )}

      {otherView === 'credits' || otherView === 'prepayments' ? (
        // The mockup's "Gutschriften und Anzahlungen": both lists on one view, each with its own rows and acts.
        <div className="bills-credits">
          <h2 className="bills-subhead">{t('bills.tabs.credits')}</h2>
          <VendorCredits
            workspaceId={workspaceId}
            creditFor={creditFor}
            onCreditForDone={() => setParam('creditFor', null)}
            onBillsChanged={() => void load()}
          />
          <h2 className="bills-subhead">{t('bills.tabs.prepayments')}</h2>
          <Prepayments workspaceId={workspaceId} onBillsChanged={() => void load()} />
        </div>
      ) : otherView === 'reports' ? (
        <KreditorenReports workspaceId={workspaceId} />
      ) : (
        <>
          {!side && agingTiles}

          {!work && (
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('bills.search')}
            searchPlaceholder={t('bills.search')}
            facets={facets}
          >
            {viewSelect}
            {/*
              kr-list-views (G00): pick a saved view, save what the list shows now, delete the chosen one.
              Icons with their words on hover; the save form opens in place, one field and one button.
            */}
            <div className="bills-views">
              {viewList.length > 0 && (
                <SavedViewPicker
                  views={viewList}
                  selected={savedViewId}
                  label={t('bills.views.label')}
                  defaultOptionLabel={t('bills.views.default')}
                  personalGroupLabel={t('bills.views.personal')}
                  sharedGroupLabel={t('bills.views.shared')}
                  onSelect={chooseView}
                />
              )}
              {viewName === null ? (
                <IconButton
                  icon="add"
                  small
                  name={t('bills.views.save')}
                  context={t('bills.views.saveContext')}
                  onClick={() => setViewName('')}
                />
              ) : (
                !jobs && viewForm
              )}
              {chosenViewDto !== null && !chosenViewDto.shared && (
                <IconButton
                  icon="remove"
                  small
                  name={t('bills.views.delete')}
                  context={chosenViewDto.name}
                  disabled={viewBusy}
                  onClick={() => void deleteView()}
                />
              )}
            </div>
          </FilterBar>
          )}

          {viewError !== null && <ErrorBanner error={viewError} message={refusalText(t, viewError)} />}

          {/* kr-list-search: the read is cut at the engine's ceiling, and the cut is said. */}
          {settled && view.truncated && (
            <p className="bills-truncated" role="status">
              {t('bills.truncated', { n: view.ceiling })}
            </p>
          )}

          {/*
            The transport error stays a SURFACE-level banner (its own copy and retry) above the list, so a failed
            read never falls through to the empty state and mislabels a failure as an empty ledger.
          */}
          {failed && viewRefused && (
            <>
              <ErrorBanner context="read" message={t('bills.views.refused', { name: chosenViewDto?.name ?? '' })} />
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setChosenView(null)}>
                {t('bills.views.leave')}
              </button>
            </>
          )}
          {failed && !viewRefused && <ErrorBanner message={t('bills.error.transport')} onRetry={() => void load()} />}

          {!failed && side && (
            <BillsSide
              bills={shown.map(today)}
              loading={loading}
              selectedId={openRowId}
              onSelect={setOpenRow}
              limit={sideLimit}
              onMore={() => setSideLimit((n) => n + SIDE_PAGE)}
              empty={emptyState}
              idle={agingTiles}
              panel={panelProps}
            />
          )}

          {!failed && work && (
            <BillsWork
              workspaceId={workspaceId}
              bills={raw}
              worklist={view?.worklist ?? null}
              baseCurrency={baseCurrency}
              keep={keepInTab}
              narrowed={tab !== null}
              loading={loading}
              phone={phone}
              selecting={selecting}
              onSelected={() => setSelecting(false)}
              canPost={canPost}
              canPay={canPay}
              openId={openRowId}
              onOpen={setOpenRow}
              justSavedId={justSavedId}
              panel={panelProps}
              detail={opened}
              empty={emptyState}
              onChanged={() => void load()}
            />
          )}

          {!failed && !side && !work && (
            <DataTable
              columns={columns}
              rows={shown}
              rowKey={(bill) => bill.id}
              caption={t('bills.list.caption')}
              rowLabel={(bill) => t('bills.rowOpen', { row: rowName(bill) })}
              // The owner's pick A: the row opens below itself, the bill's panel in it.
              expand={{
                render: (bill) => (asLines ? <BillLines bill={today(bill)} {...linesProps} lineColumns={LINE_COLUMNS} shown={LIST_SHOWS} run={runOf(today(bill))} asked={askedOf !== null && askedOf.billId === bill.id ? askedOf : null} booked={bookedOf(bill.id)} onBookedLines={(lines) => setBookedInRow({ billId: bill.id, lines })} /> : <BillPanel bill={today(bill)} {...panelProps} />),
                // As lines the chevron leads, so the last column is the one the acts stand under.
                ...(asLines ? { lead: !phone } : {}),
                label: (bill) => t('bills.rowName', { row: rowName(bill) }),
                name: (bill) => rowName(bill),
                openKey: openRowId,
                onOpenChange: setOpenRow,
              }}
              loading={loading}
              skeletonRows={6}
              // kr-list-sort: the order of the answered rows; the header only says which way.
              sort={sort}
              onSortChange={setSort}
              // A voided bill is DIMMED, not struck through: the row and its reversing entry both survive (OR 957a).
              rowClassName={(bill) =>
                [bill.status === 'void' ? 'bills-row--void' : '', bill.id === justSavedId ? COMMIT_TARGET_CLASS : '']
                  .filter(Boolean)
                  .join(' ') || undefined
              }
              emptyState={emptyState}
            />
          )}
        </>
      )}

      {(creating || selected !== null) && (
        <BillEditor
          // Keyed by the workspace and the bill: a switch or another bill is a fresh drawer, so no typed value,
          // inferred default, idempotency key or in-flight answer outlives its context.
          key={`${workspaceId}:${selected?.id ?? 'new'}`}
          bill={selected}
          {...(left !== null && left.billId === selected?.id ? { leftBehind: left.items } : {})}
          onClose={closeDrawer}
          onSaved={(billId) => {
            setJustSaved(billId === undefined ? null : { workspaceId, id: billId });
            void load();
          }}
          // A capture that already landed (its answer lost) is opened, never captured twice: the list is re-read
          // so the bill is in it, and the filters are dropped so a filter cannot hide it.
          onOpenBill={(billId) => {
            setParams(new URLSearchParams({ bill: billId }), { replace: false });
            void load();
          }}
          // D237 round 2: a saved draft or a correction keeps the drawer open; the list and a bill read by id are
          // read again, so the drawer shows the bill as the engine now holds it.
          onChanged={() => {
            setById(null);
            void load();
          }}
          onCreateCredit={openCreditFor}
        />
      )}
    </section>
  );

  return (
    <>
    {!jobs && !(inLines && dots) && nav}
    {inLines && dots ? (
      <div ref={bench} className="bills-bench" data-tight={tight || undefined} data-covered={(benchCovers && docked !== null) || undefined}>
        <Workspace
          panel={docked === null || dock === null ? null : (
            <BillDock
              key={`${workspaceId}:${docked.id}:${dock.kind}`}
              kind={dock.kind}
              bill={docked}
              workspaceId={workspaceId}
              baseCurrency={baseCurrency}
              canPost={canPost}
              onClose={leaveDock}
              onChanged={readAgain}
              onCreditFound={() => {
                setCreditsRead((n) => n + 1);
                readAgain();
              }}
              onCredited={() => {
                leaveDock();
                setCreditsRead((n) => n + 1);
                readAgain();
              }}
              onEditor={() => {
                setDock(null);
                panelProps.onEdit(docked);
              }}
              onCreditForm={() => {
                setDock(null);
                openCreditFor(docked.id);
              }}
              onSay={money.say}
            />
          )}
        >
          {nav}
          {page}
        </Workspace>
      </div>
    ) : (
      page
    )}
    {/* The message after a booking in an opened row, as lines only: the overview books no payment. */}
    {asLines && <DecisionToast toast={money.toast} onDone={money.done} />}
    {asLines && undone.toast}
    </>
  );
}
