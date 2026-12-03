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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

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
import { PageViewMenu } from '../../components/PageViewMenu';
import { usePref } from '../../lib/prefs';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { BillEditor } from './BillEditor';
import { BillPanel } from './BillPanel';
import { BillSigns, billStatusKind } from './BillSigns';
import { BillsSide, SIDE_PAGE } from './BillsSide';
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
  agingBands,
  bandCounts,
  inTab,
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

/** The person view keys of the Kreditoren page gear (UI pass 25.11.2026, area 7). */
export const PAYABLES_VIEW_KEYS = ['payables.page_layout', 'payables.columns', 'payables.aging'] as const;

export function Bills() {
  const t = useT();
  const tRich = useTRich();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();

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
   * UI pass 25.11.2026 (area 7): the person's view of the page (the gear). `list` is the owner's pick A, a bill
   * opens below its row; `side` is C, the list beside the chosen bill and its original. The columns and the aging
   * tiles are person choices too. None of them changes what the engine is asked.
   */
  const [layoutPref] = usePref<string>('payables.page_layout');
  const [columnsPref] = usePref<string>('payables.columns');
  const [agingPref] = usePref<string>('payables.aging');
  const side = layoutPref === 'side';
  const wideColumns = columnsPref === 'all';
  /** The row open below its line (A) or the bill shown beside the list (C), held with its workspace. */
  const [openRow, setOpenRowState] = useState<{ workspaceId: string | null; id: string } | null>(null);
  const [sideLimit, setSideLimit] = useState(SIDE_PAGE);

  const statusParam = params.get('status');
  const vendorParam = params.get('vendor');
  // kr-list-views: the gross floor ("Betrag ab"), in minor units (`list_vendor_bills.minAmountMinor`).
  const minAmountRaw = params.get('minAmount');
  const minAmountParam = minAmountRaw !== null && /^\d+$/.test(minAmountRaw) ? minAmountRaw : null;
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
  const [denied, setDenied] = useState(false);

  // Only the NEWEST read may land: an older answer (another filter, another workspace) is dropped.
  const readSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++readSeq.current;
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const response = await client.call('list_vendor_bills', {
      workspaceId,
      ...(statusParam === null ? {} : { status: statusParam }),
      ...(vendorParam === null ? {} : { vendorId: vendorParam }),
      ...(minAmountParam === null ? {} : { minAmountMinor: Number(minAmountParam) }),
      ...(query === '' ? {} : { q: query }),
      ...(savedViewId === null ? {} : { savedViewId }),
    });
    if (seq !== readSeq.current) return;
    if (isErr(response.body)) {
      // A24: a missing capability is its own state, not an error banner. Only a denied READ is here.
      if (response.body.error === 'permission_denied' || response.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseBills(response.body);
    if (parsed === null) setFailed(true);
    setHeld({ workspaceId, view: parsed });
    setLoading(false);
  }, [client, workspaceId, statusParam, vendorParam, minAmountParam, query, savedViewId]);

  useEffect(() => {
    void load();
  }, [load]);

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
   * `list_vendor_bills` reads back from it (`status`, `vendorId`, `minAmountMinor`, `q`), and the
   * order as the view's own `sort`. One key per act (D153).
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
        ...(statusParam === null ? {} : { status: statusParam }),
        ...(vendorParam === null ? {} : { vendorId: vendorParam }),
        ...(minAmountParam === null ? {} : { minAmountMinor: Number(minAmountParam) }),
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
      for (const key of ['status', 'vendor', 'minAmount']) next.delete(key);
      setParams(next, { replace: false });
      setSearch('');
      setQuery('');
    }
  }, [client, workspaceId, viewName, statusParam, vendorParam, minAmountParam, query, sort, loadViews, params, setParams]);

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
  const setOpenRow = (id: string | null) => setOpenRowState(id === null ? null : { workspaceId, id });
  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('bills.error.permissionDenied.read')} />;

  const settled = !loading && !failed && view !== null;
  const filterActive =
    statusParam !== null ||
    tabParam !== null ||
    vendorParam !== null ||
    minAmountParam !== null ||
    query !== '' ||
    savedViewId !== null;
  // The rows are the engine's answer to the search and the filters; the tab partitions that answer and
  // the sort orders it. Nothing is searched or filtered by text here.
  const answered = view?.bills ?? [];
  const counts = tabCounts(answered);
  const inThisTab = answered.filter((bill) => inTab(bill, tabParam));
  const shown =
    sort !== null && SORTABLE_COLUMNS.includes(sort.key) ? sortBills(inThisTab, sort.key as BillSortKey, sort.direction) : inThisTab;
  const bands = view === null ? [] : agingBands(view);
  // kr-list-search: an empty search says "Keine Treffer", not the filter sentence.
  const searchOnly = query !== '' && statusParam === null && vendorParam === null && minAmountParam === null && tabParam === null && savedViewId === null;
  const baseCurrency = view?.baseCurrency ?? 'CHF';
  const facets: FilterFacet[] = [
    {
      key: 'status',
      label: t('bills.column.status'),
      options: VENDOR_BILL_STATUSES.map((status) => ({ value: status, label: t(`bills.status.${status}`) })),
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
  const columns: DataTableColumn<VendorBill>[] = [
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
      header: t('bills.column.open'),
      numeric: true,
      // A draft owes its gross once posted; a voided bill owes nothing and shows nothing.
      render: (bill) =>
        bill.status === 'posted'
          ? formatMoney(bill.openMinor, bill.currency)
          : bill.status === 'draft'
            ? <span className="bills-dim">{formatMoney(bill.grossMinor, bill.currency)}</span>
            : '',
    },
  ];
  const rowName = (bill: VendorBill) => bill.vendorReference ?? t('bills.noReference');
  const openNew = () => setParam('new', '1');

  /** The panel of one bill, the same under its row (A) and beside the list (C). */
  const panelProps = {
    workspaceId,
    baseCurrency,
    canPost,
    canPay,
    onEdit: (bill: VendorBill) => setParam('bill', bill.id),
    onPay: openPay,
    onCredit: openCreditFor,
    onChanged: (billId: string) => {
      setJustSaved({ workspaceId, id: billId });
      setById(null);
      void load();
    },
  };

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
      value={tabParam ?? 'all'}
      options={(['all', ...BILLS_TABS] as const).map((id) => ({
        value: id,
        label: settled ? t('bills.tabs.withCount', { label: t(`bills.tabs.${id}`), n: counts[id] }) : t(`bills.tabs.${id}`),
      }))}
      onChange={(id) => {
        const next = new URLSearchParams(params);
        if (id === 'all') next.delete('tab');
        else next.set('tab', id);
        setParams(next, { replace: false });
        setOpenRow(null);
      }}
    />
  );

  return (
    <section className={side ? 'bills bills--side' : 'bills'} aria-labelledby="bills-title">
      <SurfaceHeader
        title={t('bills.title')}
        titleId="bills-title"
        count={settled && otherView === null ? shown.length : undefined}
        help={<SurfaceHelp surface="Bills" />}
        actions={
          <>
            <BillsImport workspaceId={workspaceId} canPost={canPost} onImported={() => void load()} />
            <BillsExport workspaceId={workspaceId} />
            <IconButton
              icon="trend"
              small
              name={t('bills.tabs.reports')}
              context=""
              aria-pressed={otherView === 'reports'}
              onClick={() => setParam('tab', otherView === 'reports' ? null : 'reports')}
            />
            <PageViewMenu keys={PAYABLES_VIEW_KEYS} allHref="/my-settings?area=payables" />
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

      {/*
        The header total is the BASE-currency open figure, labelled as such, because that is the figure the
        reconciliation is about: a skeleton while loading, the verbatim engine figure when settled, and NOTHING
        during an error rather than a plausible `CHF 0.00`. The reconciliation line shows only over the whole
        workspace (`filtered`), one line, its sentence behind the (i) (D152).
      */}
      {otherView === null && (
        <div className="bills-summary">
          {loading ? (
            <p className="bills-total bills-total--pending" aria-hidden="true">
              <span className="bills-total-skeleton" />
            </p>
          ) : settled ? (
            <p className="bills-total">
              {tRich('bills.headerTotal', {
                total: <span className="t-money">{formatMoney(view.baseTotalOpenMinor, view.baseCurrency)}</span>,
              })}
            </p>
          ) : null}

          {settled && !view.reconciled && !view.filtered && (
            <p className="bills-mismatch" role="status">
              <AlertGlyph className="bills-mismatch-glyph" size={16} />
              <span className="bills-mismatch-title">
                {tRich('bills.reconciliation.short', {
                  difference: <span className="t-money">{formatMoney(view.reconciliationDifferenceMinor, view.baseCurrency)}</span>,
                })}
              </span>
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
                  onSelect={(id) => {
                    setViewError(null);
                    setChosenView(id === null || workspaceId === null ? null : { workspaceId, id });
                    // The view's own order comes with it (the engine stores it; the browser orders the rows).
                    const stored = viewList.find((v) => v.viewId === id)?.sort[0] as { field?: unknown; direction?: unknown } | undefined;
                    setSort(
                      typeof stored?.field === 'string' && SORTABLE_COLUMNS.includes(stored.field)
                        ? { key: stored.field, direction: stored.direction === 'desc' ? 'desc' : 'asc' }
                        : null,
                    );
                  }}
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
          {failed && <ErrorBanner message={t('bills.error.transport')} onRetry={() => void load()} />}

          {!failed && side && (
            <BillsSide
              bills={shown}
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

          {!failed && !side && (
            <DataTable
              columns={columns}
              rows={shown}
              rowKey={(bill) => bill.id}
              caption={t('bills.list.caption')}
              rowLabel={(bill) => t('bills.rowOpen', { row: rowName(bill) })}
              // The owner's pick A: the row opens below itself, the bill's panel in it.
              expand={{
                render: (bill) => <BillPanel bill={bill} {...panelProps} />,
                label: (bill) => t('bills.rowName', { row: rowName(bill) }),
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
}
