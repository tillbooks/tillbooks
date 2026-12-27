/**
 * A16, Offene Posten (`/open-items`): D-S1 the OP-Liste, D-S2 the Nach-Kunde tab, and the bands.
 *
 * WHY THIS IS A RAIL ITEM AND NOT A TAB ON BELEGE (owner decision B3). A16 §6's bias was a tab, and
 * it does not hold for three reasons in order of weight. A Guthaben row is NOT a document: the engine
 * builds it from a `payment` with `documentId: null`, and `/documents`'s tab set is a set of document
 * TYPES, so an open-items tab would be the one member that is not a type and that holds objects the
 * other tabs cannot hold. The two surfaces also answer different questions about the same rows,
 * "what did I send" against "what is still owed, and does it tie to 1100", and the second carries an
 * `asOf` cut-off, a bucket partition and a ledger reconciliation that mean nothing on the first. And
 * A16's own spec header says `Axis: sales`, so Verkauf is where it belongs.
 *
 * THE HEAD HAS NO PRIMARY ACTION: A16 itself writes nothing to the ledger. The one act that posts is A14's payment,
 * and it sits where the debt is, in an opened row (`PayBlock`, `open-items-2`), one brass button per opened row.
 *
 * It is the page's fourth view (`open_items.page_layout = ledger`) and what a link with a key date, an age group or a tab
 * opens; the three views of the owner's answer are `WorkPage`.
 *
 * THE MAHNSTUFE AND THE BOOKED FEE ARE SHOWN, INLINE, NOT AS A COLUMN (K-29). A15 is landed: the
 * engine returns a real `dunningLevel` (the highest ISSUED level for the document as of the date) and
 * a real `dunningFeeMinor` (the booked Mahngebühr still riding the row, part of `openMinor`). A whole
 * Mahnstufe column would read 0 on most rows of most workspaces and buy an empty column with the
 * table's width, so the level rides the document cell as a word-only chip only WHEN it is non-zero,
 * and the fee rides the Offen cell as a muted "davon Mahngebühr" sub-line only when a fee is booked.
 * Nothing is invented and nothing is summed in the browser: both figures render verbatim from the
 * read verb (finding INV-4's old "A15 is unbuilt" premise is dead, and the comment that stated it
 * was the K-29 defect).
 *
 * WHAT THE ENGINE DOES NOT TELL US, said rather than invented. `list_open_items` carries no
 * permission field of any kind, so the design's "pre-disable the write control with the missing right
 * named inline" is not buildable here: a Studio that read `body.canConfigure` would be reading a
 * field the engine has never sent, which is the exact defect that left three affordances permanently
 * enabled (`canPost`, `canManage`, `canUnlock`, each tested `x !== false`). A denied READ renders the
 * shared padlock panel; a denied WRITE renders its own sentence where the operator attempted it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useBackHere } from '../../components/SurfaceHeader';
import { usePageParams } from '../../lib/addressState';
import { allocateHref, documentHref } from '../../lib/addresses';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, useTRich, formatMoney, formatDate } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { Tabs } from '../../components/Tabs';
import { useCan, CAP } from '../../lib/capabilities';
import { AgingTiles } from './AgingTiles';
import { BucketBoundaries } from './BucketBoundaries';
import { CustomerTable } from './CustomerTable';
import { CalendarGlyph } from '../../components/icons';
import { PageExplain } from '../../components/PageExplain';
import { DecisionToast } from '../Agent/DecisionToast';
import { ViewGear } from './ViewGear';
import { readAhead, withAhead, type Ahead } from './closed';
import { PayBlock } from './PayBlock';
import { ChangesProvider } from './change/Changes';
import { usePhone } from './shared';
import type { OpenedRow } from './agent/answers';
import { openedItem, useOpenedRow } from './agent/openedRow';
import { unassignedOf } from './views';
import { freeNotesOf } from './paySelection';
import { useMoneyToast } from './useMoneyToast';
import { ReconciledLine, ReconciliationBand } from './ReconciliationBand';
import {
  customerLabelKey,
  itemsInBucket,
  parkedKindKey,
  parseAging,
  parseOpenItems,
  todayIso,
  type AgingView,
  type OpenItem,
  type OpenItemsView,
} from './model';
import './OpenItems.css';

/** The URL-backed tabs. */
type Tab = 'document' | 'customer';
const tabFrom = (params: URLSearchParams): Tab => (params.get('by') === 'customer' ? 'customer' : 'document');

const NO_ITEMS: readonly OpenItem[] = [];
const itemKey = (item: OpenItem) => item.documentId ?? item.paymentId ?? '';

export function Ledger({ onOpened }: { onOpened?: (row: OpenedRow | null) => void } = {}) {
  const t = useT();
  const back = useBackHere(t('openItems.title'));
  const phone = usePhone();
  const tRich = useTRich();
  const client = useClient();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId();
  const [params, setParams] = usePageParams();
  /**
   * THE PADLOCK (A24, F5 retrofit). The ONE write this surface owns, `set_aging_bucket_config`, is
   * `manage_settings`, so the boundaries editor is absent without it. Everything else here reads.
   */
  const canManageSettings = useCan(CAP.manageSettings);

  const tab: Tab = tabFrom(params);
  const asOfParam = params.get('asOf');
  const customerParam = params.get('customer');
  const currencyParam = params.get('currency');
  const bucketParam = params.get('bucket');
  const expandedId = params.get('expand');
  const boundariesOpen = params.get('boundaries') === '1';

  const [loaded, setView] = useState<OpenItemsView | null>(null);
  const [ahead, setAhead] = useState<Ahead | null>(null);
  const view = useMemo(() => (asOfParam === null ? withAhead(loaded, ahead) : loaded), [loaded, ahead, asOfParam]);
  // A list of an earlier day opens no row, so there is none to ask about.
  useOpenedRow(onOpened, openedItem(asOfParam === null ? expandedId : null, view?.items ?? NO_ITEMS));
  const [aging, setAging] = useState<AgingView | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    // A quiet read keeps the list (and the row open in it) on screen until the new figures are in.
    if (!quiet) setLoading(true);
    setFailed(false);
    setDenied(false);

    const asOfInput = asOfParam === null ? {} : { asOf: asOfParam };
    const response =
      tab === 'customer'
        ? await client.call('aging_report', { workspaceId, ...asOfInput })
        : await client.call('list_open_items', {
            workspaceId,
            worklist: true,
            ...asOfInput,
            ...(customerParam === null ? {} : { customerId: customerParam }),
            ...(currencyParam === null ? {} : { currency: currencyParam }),
          });

    if (isErr(response.body)) {
      // A24: a missing capability is its own state, not an error banner. Only a denied READ is here.
      if (response.body.error === 'permission_denied' || response.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }

    if (tab === 'customer') {
      const parsed = parseAging(response.body);
      if (parsed === null) setFailed(true);
      setAging(parsed);
      setView(null);
    } else {
      const parsed = parseOpenItems(response.body);
      // What is paid with a day ahead is known a moment later and never holds the list up.
      if (asOfParam === null) void readAhead(client, workspaceId).then((found) => { if (found !== null) setAhead(found); });
      if (parsed === null) setFailed(true);
      setView(parsed);
      setAging(null);
    }
    setLoading(false);
  }, [client, workspaceId, tab, asOfParam, customerParam, currencyParam]);

  useEffect(() => {
    void load();
  }, [load]);

  const setParam = useCallback(
    (key: string, value: string | null) => {
      const next = new URLSearchParams(params);
      if (value === null) next.delete(key);
      else next.set(key, value);
      // A filter that is taken off leaves its list on screen: without one, no `by` would mean the person's own view.
      next.set('by', tab);
      setParams(next, { replace: false });
    },
    [params, setParams, tab],
  );

  const resetFilters = useCallback(() => {
    const next = new URLSearchParams(params);
    for (const key of ['customer', 'currency', 'bucket']) next.delete(key);
    next.set('by', tab);
    setParams(next, { replace: false });
    setSearch('');
  }, [params, setParams, tab]);

  /** After money moved: the row closes, the figures are read again, and the message says it (its row may be gone). */
  const reread = useCallback(() => void load(true), [load]);
  const money = useMoneyToast(workspaceId, reread);
  const landed = useCallback(() => {
    setParam('expand', null);
    reread();
  }, [setParam, reread]);
  const { booked: sayBooked, assigned: sayAssigned } = money;
  const onBooked = useCallback((payment: Parameters<typeof sayBooked>[0]) => { sayBooked(payment); landed(); }, [sayBooked, landed]);
  const onAssigned = useCallback((credit: Parameters<typeof sayAssigned>[0]) => { sayAssigned(credit); landed(); }, [sayAssigned, landed]);
  const { say } = money;
  const onStale = useCallback((why?: string) => { void load(true); if (why !== undefined) say({ tone: 'warn', message: why }); }, [load, say]);

  /** Stable, so the popover's Escape and press-outside listeners are not re-registered per render. */
  const closeBoundaries = useCallback(() => setParam('boundaries', null), [setParam]);

  const needle = search.trim().toLowerCase();
  /** The page's own search and the aging chips: the count follows them, and the heads filter inside what they leave. */
  const keep = useCallback(
    (item: OpenItem) => itemsInBucket([item], bucketParam).length > 0 && (needle === '' || `${item.number ?? ''} ${item.customerName ?? ''}`.toLowerCase().includes(needle)),
    [bucketParam, needle],
  );

  /** The currency codes offered by the filter, from the rows the engine actually returned. */
  const currencyOptions = useMemo(() => {
    if (view === null) return [];
    return currencyParam === null ? view.currencies : [...new Set([currencyParam, ...view.currencies])].sort();
  }, [view, currencyParam]);

  /**
   * The customers offered by the filter, from the rows the engine actually returned.
   *
   * NARROWING IS A SERVER-SIDE READ, so a filtered answer holds only the chosen customer's rows and
   * the option list collapses to that one customer. That is fine and it is the same trick the
   * currency picker plays: the selected value is folded in so the control can always show what it
   * is set to. What it CANNOT do is name a customer whose filter matched nothing, because no row
   * came back carrying the name. The id is then the only fact in hand, and it is shown as one
   * rather than leaving a blank control over an empty table.
   *
   * Rows with no customer at all are not offered: `?customer=` takes an id, and there is no id to
   * send for them.
   */
  const customerOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const item of view?.items ?? []) {
      if (item.customerId === null) continue;
      const known = byId.get(item.customerId);
      if (known === undefined || known === '') byId.set(item.customerId, item.customerName ?? '');
    }
    if (customerParam !== null && !byId.has(customerParam)) byId.set(customerParam, '');
    return [...byId.entries()]
      .map(([id, name]) => ({ id, label: name === '' ? t('openItems.filter.customerById', { id }) : name }))
      .sort((a, b) => a.label.localeCompare(b.label, 'de-CH'));
  }, [view, customerParam, t]);

  /**
   * The OP-Liste columns of the shared list (D311: sort, filter, widths and columns come from `useTableList`).
   *
   * NO `<tfoot>` TOTAL ROW, and that is a money-path decision rather than an omission. The one honest
   * aggregate is the BASE-currency total, and it is already rendered verbatim in the header, labelled
   * as a base figure. The "Offen" column shows each row in its OWN currency (a mixed workspace holds
   * francs beside euros), so a column-position total under it would be a face sum that adds francs to
   * euros: exactly the fabrication finding F11 removed and the whole surface polices. Every figure
   * below renders VERBATIM from the read verb via `formatMoney`; nothing is summed in the browser.
   */
  const itemColumns = useMemo<TableColumn<OpenItem>[]>(() => [
    {
      key: 'document',
      header: t('openItems.column.document'),
      name: true,
      value: (item) => item.number ?? t(parkedKindKey(item)),
      render: (item) => {
        const label = item.number ?? t(parkedKindKey(item));
        // The document number is the row's opener: a text link in the ink at 500, underlined on hover
        // (K-12), never the accent on every row. A parked row belongs to no document, so it names its
        // kind as a word and carries no link.
        const primary =
          item.kind === 'document' && item.documentId !== null ? (
            <Link className="oi-doc-link link-inline" to={documentHref(item.documentId)} state={back}>{label}</Link>
          ) : (
            <span className="oi-chip">{label}</span>
          );
        // The Mahnstufe rides here as a quiet word (K-22: no chip for a word), and ONLY when the
        // document has actually been dunned (level > 0). A "Mahnstufe 0" would imply a dunning
        // decision nothing has made.
        return item.dunningLevel > 0 ? (
          <span className="oi-doc-cell">
            {primary}
            <span className="oi-dunning-chip">{t('openItems.dunningLevel', { level: item.dunningLevel })}</span>
          </span>
        ) : (
          primary
        );
      },
    },
    {
      key: 'customer',
      header: t('openItems.column.customer'),
      name: true,
      fill: true,
      value: (item) => item.customerName ?? t('openItems.noCustomer'),
      render: (item) => {
        const missing = customerLabelKey(item.customerName);
        return missing === null ? (item.customerName ?? '') : t(missing);
      },
    },
    {
      key: 'issueDate',
      header: t('openItems.column.issueDate'),
      kind: 'date',
      value: (item) => item.issueDate,
      render: (item) => (
        <span className="oi-nowrap">{item.issueDate === null ? t('openItems.noDate') : formatDate(item.issueDate)}</span>
      ),
    },
    {
      key: 'dueDate',
      header: t('openItems.column.dueDate'),
      kind: 'date',
      value: (item) => item.dueDate,
      render: (item) => (
        <span className="oi-nowrap">{item.dueDate === null ? t('openItems.noDueDate') : formatDate(item.dueDate)}</span>
      ),
    },
    {
      key: 'open',
      header: t('openItems.column.open'),
      kind: 'amount',
      value: (item) => ({ minor: item.openMinor, currency: item.currency }),
      // The row's own currency, never converted here: a EUR row that printed francs would be the
      // whole failure at once. Verbatim from `openMinor`/`currency`. The booked Mahngebühr rides a
      // muted sub-line so the operator can see which part of the open amount is fee (K-29); it is
      // part of `openMinor` already, never added to it here.
      render: (item) => (
        <span className="oi-open-cell">
          {formatMoney(item.openMinor, item.currency)}
          {item.dunningFeeMinor > 0 && (
            <small className="oi-fee-note">
              {tRich('openItems.dunningFee', {
                amount: <span className="oi-fee-amount">{formatMoney(item.dunningFeeMinor, item.currency)}</span>,
              })}
            </small>
          )}
        </span>
      ),
    },
    {
      key: 'daysOverdue',
      header: t('openItems.column.daysOverdue'),
      kind: 'number',
      value: (item) => (item.overdue ? item.daysOverdue : null),
      // One line per row (D152): "nicht überfällig" broke onto two lines and made the row 57px.
      render: (item) => (
        <span className="oi-nowrap">
          {item.overdue ? t('openItems.days', { n: item.daysOverdue }) : t('openItems.noOverdue')}
        </span>
      ),
    },
  ], [t, tRich]);
  const list = useTableList<OpenItem>({ id: 'open-items', columns: itemColumns, rows: view?.items ?? NO_ITEMS, rowKey: itemKey, loads: 'all', keep });

  // Declared before the early returns below: a hook after them changes the hook count on a denied read.
  const popoverAnchor = useRef<HTMLDivElement | null>(null);
  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('openItems.error.permissionDenied.read')} />;

  const asOf = view?.asOf ?? aging?.asOf ?? asOfParam ?? '';
  const historical = asOf !== '' && asOf !== todayIso();
  const baseCurrency = view?.baseCurrency ?? aging?.baseCurrency ?? '';
  const total = view?.baseTotalOpenMinor ?? aging?.baseTotalOpenMinor ?? 0;
  const workspaceTotal = view?.workspaceBaseTotalOpenMinor ?? aging?.baseTotalOpenMinor ?? 0;
  const reconciled = view?.reconciled ?? aging?.reconciled ?? false;
  const differenceMinor = view?.reconciliationDifferenceMinor ?? aging?.reconciliationDifferenceMinor ?? 0;
  const ledgerMinor = view?.receivablesBalanceMinor ?? aging?.receivablesBalanceMinor ?? 0;
  const boundaries = view?.boundariesDays ?? aging?.boundariesDays ?? [];
  const filtered = view?.filtered ?? false;
  const settled = !loading && !failed && (view !== null || aging !== null);
  const filterActive = customerParam !== null || currencyParam !== null || bucketParam !== null || needle !== '';
  // D187 Listen A: customer and currency are facets (the Kunde picker and Währung render on the
  // Nach-Beleg tab only: `aging_report` takes neither, so on Nach-Kunde they would be controls the read
  // cannot honour). The Stichtag stays a date input beside them.
  const facets: FilterFacet[] =
    tab === 'document'
      ? [
          {
            key: 'customer',
            label: t('openItems.column.customer'),
            options: customerOptions.map((option) => ({ value: option.id, label: option.label })),
            value: customerParam,
            onChange: (value) => setParam('customer', value),
          },
          {
            key: 'currency',
            label: t('openItems.column.currency'),
            options: currencyOptions.map((code) => ({ value: code, label: code })),
            value: currencyParam,
            onChange: (value) => setParam('currency', value),
          },
        ]
      : [];

  /**
   * The row's one overflow (K-21), through DataTable's `rowActions`. An invoice is paid in its own opened row
   * (`PayLine`, `open-items-2`); a parked payment is assigned on the Werkbank, which A14 owns.
   */
  const itemActions = (item: OpenItem): OverflowMenuItem[] =>
    item.kind === 'on_account' && item.paymentId !== null
      ? [
          {
            key: 'assign',
            label: t('openItems.assignCredit'),
            onSelect: () => navigate(allocateHref(item.paymentId ?? '')),
          },
        ]
      : item.documentId !== null
        ? [
            {
              key: 'record',
              label: t('openItems.recordPayment'),
              // A past cut-off has no «today» to pay in: back to today, with this row open.
              onSelect: () => {
                const next = new URLSearchParams(params);
                next.delete('asOf');
                next.set('by', 'document');
                next.set('expand', item.documentId ?? '');
                setParams(next, { replace: false });
              },
            },
          ]
        : [];

  /** What an opened row holds: the payment of an invoice, the way to pay a credit note out or to assign a credit. */
  const itemDetail = (item: OpenItem) => {
    if (item.documentId === null) {
      return (
        <Link className="btn btn--secondary btn--sm oi-assign" to={allocateHref(item.paymentId ?? '')}>
          {t('openItems.assignCredit')}
        </Link>
      );
    }
    const offsets = item.creditedDocumentId === null ? undefined : view?.items.find((i) => i.documentId === item.creditedDocumentId);
    if (offsets !== undefined && freeNotesOf([item, offsets]).length === 0) return <p className="oi-offset">{t('openItems.pay.offset', { number: offsets.number ?? '' })}</p>;
    const own = item.customerId === null ? [item] : (view?.items ?? []).filter((i) => i.customerId === item.customerId);
    // A credit note stands on its own; an invoice is one of its customer's.
    const note = item.direction === 'outgoing';
    return (
      <ChangesProvider key={item.documentId} workspaceId={workspaceId} say={say} done={money.done} reread={reread}>
        <PayBlock
          key={item.documentId}
          workspaceId={workspaceId}
          customerId={item.customerId}
          items={!note ? own : offsets === undefined ? [item] : [item, offsets]}
          base={view?.baseCurrency ?? ''}
          phone={phone}
          unassigned={view === null ? [] : unassignedOf(view, item.customerId, item.documentId)}
          {...(note ? {} : { invoiceId: item.documentId })}
          onBooked={onBooked}
          onAssigned={onAssigned}
          onStale={onStale}
        />
      </ChangesProvider>
    );
  };

  /**
   * The header actions slot for the shared SurfaceHeader: the ONE write A16 owns, the bucket-
   * boundaries popover, still anchored to `.oi-popover-anchor` so it opens under the control that
   * summoned it rather than at the bottom of the surface. Absent without `manage_settings` (A24).
   */
  const headerActions = canManageSettings ? (
    <div className="oi-popover-anchor" ref={popoverAnchor}>
      <OverflowMenu
        label={t('openItems.headerActions')}
        items={[
          {
            key: 'boundaries',
            label: t('openItems.editBoundaries'),
            onSelect: () => setParam('boundaries', '1'),
          },
        ]}
      />
      {boundariesOpen && (
        <BucketBoundaries
          anchorRef={popoverAnchor}
          onClose={closeBoundaries}
          onSaved={() => {
            closeBoundaries();
            void load();
          }}
        />
      )}
    </div>
  ) : undefined;

  return (
    <section className="oi" aria-labelledby="oi-title">
      {/*
        THE POPOVER IS ANCHORED IN THE HEADER ACTIONS, beside the control that opens it, and not at
        the bottom of the surface. `.oi-popover-anchor` (built above) is the containing block
        `.oi-popover` positions against, so D-S4 opens under the header overflow where the operator
        is already looking, rather than below the tiles and the entire table.
      */}
      <SurfaceHeader
        title={t('openItems.title')}
        titleId="oi-title"
        {...(settled && tab === 'document' ? list.count : settled ? { count: aging?.byCustomer.length } : {})}
        help={<SurfaceHelp surface="OpenItems" />}
        actions={
          <>
            {headerActions}
            <ViewGear workspaceId={workspaceId} layout="ledger" onLayout={() => setParams({}, { replace: false })} />
          </>
        }
      />

      {/*
        The header total is ALWAYS the base-currency figure, labelled as such, because that is the
        figure the reconciliation is about. `totalOpenMinor` is a face sum and is never rendered as a
        headline: in a mixed workspace it adds francs to euros, and in a single-currency one it
        equals the base figure anyway.

        During loading and during an error it renders NOTHING rather than `CHF 0.00`. An unavailable
        figure is an explicit muted state, never a plausible number.
      */}
      <div className="oi-summary">
        {loading ? (
          <p className="oi-total oi-total--pending" aria-hidden="true">
            <span className="oi-total-skeleton" />
          </p>
        ) : settled ? (
          <p className="oi-total oi-money">
            {tRich('openItems.headerTotal', {
              total: <span className="t-money">{formatMoney(total, baseCurrency)}</span>,
            })}
          </p>
        ) : null}
        {settled && reconciled && (
          <ReconciledLine
            filtered={filtered}
            workspaceBaseTotalOpenMinor={workspaceTotal}
            baseCurrency={baseCurrency}
          />
        )}
        {/*
          The mismatch sits where the passing mark sits, beside the total it is about (one status, one
          place), and it is ONE line: the fact and the figure, the explanation behind its (i), the
          causes and the Journal behind its chevron (D152).
        */}
        {settled && !reconciled && (
          <ReconciliationBand
            differenceMinor={differenceMinor}
            listMinor={workspaceTotal}
            ledgerMinor={ledgerMinor}
            baseCurrency={baseCurrency}
            currencies={view?.currencies ?? []}
          />
        )}
      </div>

      {/* K-11: the two views of the list are the shared Tabs; the filters and the list are its panel. */}
      <Tabs
        label={t('openItems.title')}
        tabs={[
          { id: 'document', label: t('openItems.tab.byDocument') },
          { id: 'customer', label: t('openItems.tab.byCustomer') },
        ]}
        activeId={tab}
        onChange={(id) => {
          const next = new URLSearchParams(params);
          next.delete('expand');
          next.set('by', id);
          setParams(next, { replace: false });
        }}
      >
      <div className="oi-panel">
      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('openItems.search')}
        searchPlaceholder={t('openItems.search')}
        facets={facets}
        onClear={resetFilters}
      >
        <input
          id="oi-as-of"
          className="field oi-asof-input"
          type="date"
          aria-label={t('openItems.asOf')}
          value={asOfParam ?? asOf}
          onChange={(event) => setParam('asOf', event.target.value === '' ? null : event.target.value)}
        />
      </FilterBar>

      {historical && (
        <div className="oi-asof-band" role="status">
          <CalendarGlyph size={14} className="oi-asof-glyph" />
          <span>{t('openItems.asOfBanner.text', { date: formatDate(asOf) })}</span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setParam('asOf', null)}>
            {t('openItems.asOfBanner.action')}
          </button>
        </div>
      )}

      {failed && <ErrorBanner message={t('openItems.error.transport')} onRetry={() => void load()} />}

      {loading ? (
        <>
          <div className="oi-chips-pending" role="status" aria-busy="true" aria-live="polite">
            <span className="oi-sr">{t('openItems.loading')}</span>
            {[0, 1, 2, 3].map((n) => (
              <span key={n} className="oi-chip-skeleton" />
            ))}
          </div>
          <div className="oi-table-wrap">
            <Skeleton rows={6} />
          </div>
        </>
      ) : failed ? null : tab === 'customer' ? (
        aging === null ? null : aging.byCustomer.length === 0 ? (
          <EmptyState
            title={t('openItems.empty.nothingOpen.title')}
            hint={t('openItems.empty.nothingOpen.hint')}
            action={{ label: t('openItems.empty.nothingOpen.action'), to: '/documents' }}
          />
        ) : (
          <CustomerTable
            rows={aging.byCustomer}
            search={search}
            baseCurrency={aging.baseCurrency}
            historical={historical}
            asOf={aging.asOf}
            expandedId={expandedId}
            onToggle={(id) => setParam('expand', id)}
          />
        )
      ) : view === null ? null : (
        <>
          {/*
            THE TILES ARE A SUMMARY OF ROWS, so with no rows to summarise they are four `CHF 0.00`
            figures stacked over an empty panel. `bucketTotals` is computed over the FILTERED set,
            so a filter that matched nothing zeroes every tile and the unfiltered figures are simply
            not in the payload.

            The condition is `view.items`, NOT `visibleItems`, and the difference is the whole care
            here: a bucket click that matched nothing leaves rows in the payload, and the tiles are
            then the only way back out of the empty view the operator just created.
          */}
          {view.items.length > 0 && (
            <div className="oi-tile-group">
              {/* D152: the chips name themselves (the group's accessible name is the label the old
                  heading carried), and the help trigger sits right after them (K-27), so no heading
                  line stands between the filters and the list. */}
              <AgingTiles
                boundaries={boundaries}
                baseBucketTotals={view.baseBucketTotals}
                baseCurrency={view.baseCurrency}
                items={view.items}
                selected={bucketParam}
                onSelect={(bucket) => setParam('bucket', bucket)}
              />
              <PageExplain of="ageing" help={{ label: t('openItems.tiles.help.label'), title: t('openItems.tiles.help.title') }} />
            </div>
          )}

          {!view.items.some(keep) ? (
            filterActive ? (
              <EmptyState
                title={t('openItems.empty.filtered.title')}
                hint={t('openItems.empty.filtered.hint')}
                filtered={{ onClear: resetFilters, clearLabel: t('openItems.empty.filtered.action') }}
              />
            ) : (
              <EmptyState
                title={t('openItems.empty.nothingOpen.title')}
                hint={t('openItems.empty.nothingOpen.hint')}
                action={{ label: t('openItems.empty.nothingOpen.action'), to: '/documents' }}
              />
            )
          ) : (
            <DataTable
              list={list}
              caption={t('openItems.table.caption')}
              expand={
                historical
                  ? undefined
                  : {
                      render: itemDetail,
                      label: (item) => item.number ?? t(parkedKindKey(item)),
                      openKey: expandedId,
                      onOpenChange: (key) => setParam('expand', key),
                    }
              }
              rowActions={itemActions}
              rowActionsLabel={(item) =>
                t('openItems.rowActionsFor', { row: item.number ?? t(parkedKindKey(item)) })
              }
            />
          )}
        </>
      )}
      </div>
      </Tabs>
      <DecisionToast toast={money.toast} onDone={money.done} />

    </section>
  );
}
