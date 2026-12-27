/**
 * D-S2, the Nach-Kunde tab, and D-S3, the customer row expanded.
 *
 * WHY THIS TAB EXISTS (INV-2). `list_open_items` has NO row ceiling: at a thousand open items it
 * returns a thousand. Nobody works a thousand-row OP-Liste top to bottom, and an at-scale answer of
 * "it virtualises" has not answered the question. `aging_report.byCustomer` collapses the axis to one
 * row per customer, largest debtor first, which is the shape of the question anyone actually asks. A
 * thousand items across a Swiss SME's customer base is tens of rows.
 *
 * THE COLUMN IS "LÄNGSTE ÜBERFÄLLIGKEIT", NOT "ÄLTESTER VERZUG". Verzug is an OR Art. 102 fact that
 * belongs to A15, and a rule with an exception that the design itself breaks is a rule a builder will
 * ignore, so the word appears nowhere on this surface. `oldestOverdueDays` is a count of days past a
 * due date and the column says exactly that, without borrowing a legal term.
 *
 * BOTH TABLES ARE THE SHARED LIST (D311): sorting, filters, widths and columns come from `useTableList`, and a row opens
 * below itself through `expand`.
 *
 * ZUWEISEN HANGS OFF EACH PARKED ROW, NEVER OFF THE AGGREGATE. `customer_balance` returns `items`,
 * which may hold several parked rows with different `paymentId`s, and `/payments/new?allocate=<id>` takes
 * exactly one. One button on an aggregate could not say which payment it opens, so the aggregate
 * figure is a figure and the action sits where the id is unambiguous.
 *
 * THE ROW THAT BELONGS TO NOBODY: `customer_balance` requires a customer id, so there is no balance to open. No shipped
 * write verb can produce such a row today; the branch is here because the read model types it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { useBackHere } from '../../components/SurfaceHeader';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { allocateHref, documentHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { RefundOver, RefundOverMark } from '../../components/RefundOver';
import { ErrorBanner, Skeleton } from '../../components/states';
import {
  onAccountNoteKey,
  parkedKindKey,
  parseCustomerBalance,
  type CustomerAging,
  type CustomerBalanceView,
  type OpenItem,
} from './model';

const NO_ITEMS: readonly OpenItem[] = [];
const itemKey = (item: OpenItem) => item.documentId ?? item.paymentId ?? '';

export interface CustomerTableProps {
  rows: readonly CustomerAging[];
  baseCurrency: string;
  asOf: string;
  /** Another day than today is on screen: its amounts are not what could be paid back now. */
  historical: boolean;
  /** The page's search, by customer name. */
  search: string;
  /** The customer whose row is expanded, from `?expand=`, or null. */
  expandedId: string | null;
  onToggle: (customerId: string | null) => void;
}

export function CustomerTable({ rows, baseCurrency, asOf, historical, search, expandedId, onToggle }: CustomerTableProps) {
  const t = useT();
  const columns = useMemo<TableColumn<CustomerAging>[]>(
    () => [
      { key: 'customer', header: t('openItems.column.customer'), name: true, value: (row) => row.customerName ?? t('openItems.noCustomer') },
      { key: 'itemCount', header: t('openItems.column.itemCount'), kind: 'number', value: (row) => row.openItemCount },
      {
        key: 'oldestOverdue',
        header: t('openItems.column.oldestOverdue'),
        kind: 'number',
        value: (row) => row.oldestOverdueDays,
        render: (row) => (row.oldestOverdueDays === 0 ? t('openItems.noOverdue') : t('openItems.days', { n: row.oldestOverdueDays })),
      },
      { key: 'open', header: t('openItems.column.open'), kind: 'amount', value: (row) => ({ minor: row.baseTotalOpenMinor, currency: baseCurrency }), render: (row) => formatMoney(row.baseTotalOpenMinor, baseCurrency) },
    ],
    [t, baseCurrency],
  );
  const needle = search.trim().toLowerCase();
  const keep = useCallback((row: CustomerAging) => needle === '' || (row.customerName ?? '').toLowerCase().includes(needle), [needle]);
  const list = useTableList<CustomerAging>({ id: 'open-items-customers', columns, rows, rowKey: (row) => row.customerId ?? 'none', loads: 'all', keep });
  return (
    <DataTable
      list={list}
      caption={t('openItems.tab.byCustomer')}
      expand={{
        // `customer_balance` needs a customer: the row that belongs to nobody has no balance to read.
        render: (row) => (row.customerId === null ? t('openItems.noCustomer') : <CustomerBalancePanel customerId={row.customerId} asOf={asOf} historical={historical} />),
        label: (row) => row.customerName ?? t('openItems.noCustomer'),
        openKey: expandedId,
        onOpenChange: onToggle,
      }}
    />
  );
}

/** The payment form with this credit note's whole amount: the form says what is too much, and offers what is there. */
function payOutHref(customerId: string, item: OpenItem): string {
  const minor = Math.abs(item.openMinor);
  const amount = `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
  return `/payments/new?${new URLSearchParams({ direction: 'outgoing', counterparty: customerId, amount }).toString()}`;
}

/** D-S3: one customer's items and their signed parked position, read from `customer_balance`. */
function CustomerBalancePanel({ customerId, asOf, historical }: { customerId: string; asOf: string; historical: boolean }) {
  const t = useT();
  const back = useBackHere(t('openItems.title'));
  const client = useClient();
  const workspaceId = useWorkspaceId();

  const [view, setView] = useState<CustomerBalanceView | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  /** The credit note whose box is open under its row. */
  const [openCredit, setOpenCredit] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    const response = await client.call('customer_balance', { workspaceId, customerId, asOf });
    if (isErr(response.body)) {
      setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseCustomerBalance(response.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setView(parsed);
    setLoading(false);
  }, [client, workspaceId, customerId, asOf]);

  useEffect(() => {
    void load();
  }, [load]);

  const overOf = useCallback(
    (item: OpenItem) => (historical || item.documentId === null ? undefined : view?.creditRefunds.find((r) => r.documentId === item.documentId)),
    [historical, view],
  );
  const ownCurrency = view?.baseCurrency;

  // The nested items table, on the shared DataTable (frame overflow, sticky header, density). The
  // panel above owns loading/error/empty, so this renders only settled rows. Every figure comes
  // VERBATIM from `customer_balance` via `formatMoney`; nothing is summed in the browser.
  const itemColumns = useMemo<TableColumn<OpenItem>[]>(
    () => [
      {
        key: 'document',
        header: t('openItems.column.document'),
        name: true,
        value: (item) => item.number ?? t(parkedKindKey(item)),
        render: (item) =>
          item.kind === 'document' && item.documentId !== null ? (
            <Link className="oi-doc-link link-inline" to={documentHref(item.documentId)} state={back}>{item.number ?? ''}</Link>
          ) : (
            <span className="oi-chip">{t(parkedKindKey(item))}</span>
          ),
      },
      { key: 'dueDate', header: t('openItems.column.dueDate'), kind: 'date', value: (item) => item.dueDate, render: (item) => (item.dueDate === null ? t('openItems.noDueDate') : formatDate(item.dueDate)) },
      { key: 'open', header: t('openItems.column.open'), kind: 'amount', value: (item) => ({ minor: item.openMinor, currency: item.currency }), render: (item) => {
        const over = overOf(item);
        const money = formatMoney(item.openMinor, item.currency);
        if (over === undefined) return money;
        return (
          <span className="oi-open-over">
            {money}
            <RefundOverMark over={over} open={openCredit === over.documentId} onToggle={() => setOpenCredit(openCredit === over.documentId ? null : over.documentId)} />
          </span>
        );
      } },
      {
        key: 'actions',
        header: t('openItems.rowActions'),
        control: true,
        // Zuweisen hangs off each parked row (never an aggregate): `/payments/new?allocate=<id>` takes
        // exactly one payment id. This surface performs no allocation; it navigates to where it happens.
        render: (item) =>
          item.kind === 'on_account' && item.paymentId !== null ? (
            <Link className="btn btn--ghost btn--sm" to={allocateHref(item.paymentId)}>
              {t('openItems.assignCredit')}
            </Link>
          ) : !historical && item.kind === 'document' && item.direction === 'outgoing' && item.openMinor < 0 && item.currency === ownCurrency ? (
            // The form books in the base currency, so a credit note in another one has no button here.
            <Link className="btn btn--ghost btn--sm" to={payOutHref(customerId, item)}>
              {t('payment.refundOver.payOut')}
            </Link>
          ) : null,
      },
    ],
    [t, overOf, openCredit, historical, ownCurrency, customerId],
  );
  const list = useTableList<OpenItem>({ id: 'open-items-of-customer', name: t('openItems.balance.itemsCaption'), columns: itemColumns, rows: view?.items ?? NO_ITEMS, rowKey: itemKey, loads: 'all' });

  if (loading) return <Skeleton rows={3} />;
  if (failed || view === null) {
    return <ErrorBanner message={t('openItems.error.transport')} onRetry={() => void load()} />;
  }

  return (
    <div className="oi-expansion">
      <dl className="oi-figures">
        <div className="oi-figure">
          <dt>{t('openItems.balance.total')}</dt>
          <dd className="oi-money t-money">{formatMoney(view.baseTotalOpenMinor, view.baseCurrency)}</dd>
        </div>
        {view.onAccountMinor !== 0 && (
          <div className="oi-figure">
            <dt>
              {view.onAccountMinor > 0
                ? t('openItems.kind.onAccount.credit')
                : t('openItems.kind.onAccount.refund')}
            </dt>
            <dd className="oi-money">
              <span className="t-money">{formatMoney(Math.abs(view.onAccountMinor), view.baseCurrency)}</span>{' '}
              {/* The parenthetical is what stops the pair reading as a contradiction: without it an
                  operator sees a second figure beside a total and cannot tell whether it is counted.
                  The two signs contribute in opposite directions, so they get two sentences. */}
              <span className="oi-figure-note">({t(onAccountNoteKey(view.onAccountMinor))})</span>
            </dd>
          </div>
        )}
        <div className="oi-figure">
          <dt>{t('openItems.column.oldestOverdue')}</dt>
          <dd>
            {view.oldestOverdueDays === 0
              ? t('openItems.noOverdue')
              : t('openItems.days', { n: view.oldestOverdueDays })}
          </dd>
        </div>
      </dl>

      <DataTable
        list={list}
        caption={t('openItems.balance.itemsCaption')}
        {...(historical || view.creditRefunds.length === 0
          ? {}
          : {
              expand: {
                canExpand: (item: OpenItem) => overOf(item) !== undefined,
                label: (item: OpenItem) => item.number ?? '',
                openKey: openCredit,
                onOpenChange: setOpenCredit,
                render: (item: OpenItem) => {
                  const over = overOf(item);
                  return over === undefined ? null : <RefundOver over={over} wide />;
                },
              },
            })}
      />
    </div>
  );
}
