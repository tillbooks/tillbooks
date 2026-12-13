/**
 * D03, Aufträge: the order -> delivery -> invoice fulfilment bridge, as the owner's pick "Liste mit Zeile" (D235
 * layout A, 23.11.2026).
 *
 * ONE PAGE, FOUR TABS. Aufträge (`/sales-orders`), Lieferscheine (`/sales-orders?tab=lieferscheine`), Pipeline
 * (`/deals`, today's C01 surface embedded as it is) and Prognose (`/forecast`, today's C03 surface embedded as it is).
 * The tab IS the route, so every old link, the menu and a bookmark keep working and land on the right tab.
 *
 * THE LIST. One read (`sales_order_list`) serves the list, the Zu-tun line (Zu bestätigen, Zu liefern, Zu
 * fakturieren: counts computed from the rows, each a filter; the person setting `sales_orders.todo_counts` in the
 * page gear hides it) and the Lieferscheine tab (each row names its notes). A clicked row opens BELOW itself
 * (the shared `DataTable` expand) with the order: its next act, its header facts, its positions with ordered,
 * delivered and invoiced quantity, price, VAT code and amount, its totals and its Lieferscheine.
 *
 * THE FIGURES ON THE PAGE are computed from a stated rule in Rappen: a line's amount is quantity times price; its
 * VAT the amount times the code's rate on the order date, rounded per line (as the invoice posts it); the totals
 * are sums. Nothing here posts: confirm snapshots allocation, a delivery moves D01 stock, an invoice is an A11
 * DRAFT; so no button is the tinted `.btn--accent` (K-08).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE, NOT THE ENFORCEMENT (the standing Studio rule): the engine is the
 * real gate. Without the read right the list is a padlock panel, never an empty list.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { bookDayOf } from '../../lib/bookDay';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { displayRateBp } from '../../lib/vatRates';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { Field } from '../../components/Field';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DetailDrawer } from '../../components/DetailDrawer';
import { DateField } from '../../components/DateField';
import { Select } from '../../components/Select';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Status, type StatusKind } from '../../components/Status';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Tabs } from '../../components/Tabs';
import { FilterBar, type FilterFacet } from '../../components/FilterBar';
import { TaxCodePicker } from '../Vat/TaxCodePicker';
import type { VatCode } from '../Vat/types';
import Deals from '../Deals';
import Forecast from '../Forecast';
import { DeliverDialog, type DeliverRequest } from './DeliverDialog';
import { ReasonDialog } from './ReasonDialog';
import { InvoiceDialog } from './InvoiceDialog';
import { YearEndAccrualDialog } from './YearEndAccrualDialog';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import { CustomFieldRow, type FieldDefDto } from '../Customization/CustomFieldRow';
import { SALES_ORDER_LIST_COLUMNS, SALES_ORDER_LIST_COLUMNS_DEFAULT } from '../../../../src/core/customization/prefDefs/salesOrders.js';
import './SalesOrders.css';

const newKey = () => crypto.randomUUID();

/** The four tabs of the Aufträge page and the route each one is. */
export type AuftraegeTab = 'orders' | 'notes' | 'pipeline' | 'forecast';
export const TAB_ROUTES: Record<AuftraegeTab, string> = {
  orders: '/sales-orders',
  notes: '/sales-orders?tab=lieferscheine',
  pipeline: '/deals',
  forecast: '/forecast',
};
const TAB_ORDER: readonly AuftraegeTab[] = ['orders', 'notes', 'pipeline', 'forecast'];

/** The page gear's keys (person settings, D235 layout A). */
export const SALES_ORDERS_VIEW_KEYS = ['sales_orders.todo_counts', 'sales_orders.columns', 'sales_orders.show_margin', 'sales_orders.bulk_bar', 'sales_orders.parcel_fields'] as const;

/** D235 W4 (US-D03.33, list-bulk): the per-item verbs the bulk bar loops, in its order. */
export const BULK_ACTIONS = ['confirm', 'invoice', 'print'] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

/** One order's outcome of a bulk step: done, or the refusal its own verb answered. */
export interface BulkOutcome {
  orderId: string;
  number: string;
  ok: boolean;
  error: Err | null;
}

/** D235 W2 (US-D03.32, list-columns): the optional columns a stored list names, known ones only, in the fixed order. */
export function orderListColumns(stored: unknown): string[] {
  const list = Array.isArray(stored) ? stored.filter((x): x is string => typeof x === 'string') : [...SALES_ORDER_LIST_COLUMNS_DEFAULT];
  return SALES_ORDER_LIST_COLUMNS.filter((c) => list.includes(c));
}

/** The column chips in the page gear (the Artikel precedent): one chip per optional column. */
function ColumnChips() {
  const t = useT();
  const [stored, setStored] = usePref<string[]>('sales_orders.columns');
  const on = orderListColumns(stored);
  return (
    <div className="page-view__choice" data-pref="sales_orders.columns">
      <span className="page-view__label" id="so-cols-label">
        {t('so.gear.columns')}
      </span>
      <div className="so-colchips" role="group" aria-labelledby="so-cols-label">
        {SALES_ORDER_LIST_COLUMNS.map((c) => {
          const pressed = on.includes(c);
          return (
            <button
              key={c}
              type="button"
              className="btn btn--ghost btn--sm so-colchip"
              aria-pressed={pressed}
              onClick={() => void setStored(pressed ? on.filter((x) => x !== c) : SALES_ORDER_LIST_COLUMNS.filter((x) => x === c || on.includes(x)))}
            >
              {t(`so.column.${c}`)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Opens a PDF (or hands over a CSV) the engine answered as base64, as a download the browser keeps. */
function downloadBase64(base64: string, mime: string, filename: string): void {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  downloadBlob(new Blob([bytes], { type: mime }), filename);
}
function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** The Zu-tun line: what each count counts (from the list rows, never a second read). */
export type TodoKey = 'confirm' | 'deliver' | 'invoice';
const TODO_KEYS: readonly TodoKey[] = ['confirm', 'deliver', 'invoice'];

interface NoteSummary {
  id: string;
  number: string;
  status: string;
  shippedOn: string | null;
}

interface OrderRow {
  id: string;
  number: string;
  contactId: string | null;
  status: string;
  currency: string;
  orderDate: string | null;
  expectedOn: string | null;
  notes: string | null;
  toInvoice: boolean;
  deliveryNotes: NoteSummary[];
  /** D235 W1 (US-D03.18, US-D03.21): the order's own header. */
  customerReference: string | null;
  deliveryAddress: string | null;
  paymentTermsDays: number | null;
  intro: string | null;
  outro: string | null;
  /** D235 W1 (US-D03.20): the struck remainder's reason, when the order was closed short. */
  closedReason: string | null;
  /** D235 W2 (US-D03.32): the Total as the invoice of all of it posts, and whether its issued invoices are paid. */
  totalMinor: number | null;
  paymentStatus: 'open' | 'partly_paid' | 'paid' | null;
  /** D235 W2 (US-D03.30): the last mail of the Auftragsbestätigung. */
  confirmationSentAt: string | null;
  /** D235 W4 (US-D03.35): the order is on hold, and why. */
  onHold: boolean;
  holdReason: string | null;
}

interface OrderLine {
  id: string;
  itemId: string | null;
  description: string | null;
  qty: number;
  unitPriceMinor: number;
  taxCode: string | null;
  deliveredQty: number;
  invoicedQty: number;
  backorderQty: number;
  outstandingQty: number;
  /** D235 W1 (US-D03.20): the quantity struck by «Rest streichen». */
  closedQty: number;
  /** D235 W1 (US-D03.24): a shipping or packing charge. */
  ancillary: boolean;
  /** D235 W1 (US-D03.26): the engine's billable open quantity (its one ceiling), when the read carries it. */
  billableQty?: number;
}

/** D235 W1 (US-D03.18, use-origin): a document the order's lines are linked to. */
interface LinkedInvoice {
  id: string;
  type: string;
  number: string | null;
  status: string;
  totalMinor: number;
}

interface DeliveryNote {
  id: string;
  number: string;
  status: string;
  shippedOn: string | null;
  artifactDocumentId: string | null;
}

interface OrderDetail {
  order: OrderRow;
  lines: OrderLine[];
  deliveryNotes: DeliveryNote[];
  invoiceIds: string[];
  invoices: LinkedInvoice[];
  /** D235 W1 (US-D03.22): the engine's totals, as the invoice posts them; null when it could not price them. */
  totals: { netMinor: number; taxMinor: number; grossMinor: number } | null;
  paymentStatus: 'open' | 'partly_paid' | 'paid' | null;
  creditedMinor: number;
  currentTotalMinor: number | null;
  /** D235 W4 (US-D03.22, ord-margin): per line and in total, only when the person shows it. */
  margin: { lines: Map<string, number | null>; totalMinor: number; currency: string } | null;
}

/** D235 W1 (US-D03.23): one row of the order's timeline. */
interface HistoryEvent {
  at: string;
  event: string;
  actor: string | null;
  ref: string | null;
  reason: string | null;
}

interface LocationOpt {
  id: string;
  name: string;
  archived: boolean;
}

/**
 * The Status kind per order state (K-22): the shared glyph plus the word, never a dingbat and never
 * colour alone (spec §6, WCAG 2.2). Confirmed and partly delivered orders are under way, delivered
 * and invoiced ones done, a cancelled one out of play.
 */
const STATUS_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  confirmed: 'pending',
  partially_delivered: 'pending',
  delivered: 'success',
  invoiced: 'success',
  cancelled: 'inactive',
};

/** D235 W1 (US-D03.27): a Lieferschein's Status word; a reversed note reads «Storniert», out of play. */
function noteStatusKey(status: string): 'issued' | 'draft' | 'reversed' {
  return status === 'issued' || status === 'reversed' ? status : 'draft';
}
function noteKind(status: string): StatusKind {
  return status === 'issued' ? 'success' : status === 'reversed' ? 'inactive' : 'neutral';
}
/** A linked document's Status word key. */
function invoiceStatusKey(status: string): 'draft' | 'issued' | 'cancelled' {
  return status === 'draft' || status === 'cancelled' ? status : 'issued';
}

/** D235 W1 (US-D03.23): the timeline events the catalogue words; anything else reads as a change. */
const HISTORY_EVENTS: ReadonlySet<string> = new Set([
  'created',
  'confirmed',
  'delivered',
  'delivery_reversed',
  'invoice_draft',
  'invoice_issued',
  'invoice_sent',
  'invoice_partially_paid',
  'invoice_settled',
  'invoice_cancelled',
  'credit_note_draft',
  'credit_note_issued',
  'credit_note_cancelled',
  'remainder_closed',
  'cancelled',
]);

/** Whether an order counts under one Zu-tun key. */
export function isTodo(o: { status: string; toInvoice: boolean }, key: TodoKey): boolean {
  if (key === 'confirm') return o.status === 'draft';
  if (key === 'deliver') return o.status === 'confirmed' || o.status === 'partially_delivered';
  return o.toInvoice;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function mapRow(r: Record<string, unknown>): OrderRow {
  return {
    id: r.id as string,
    number: str(r.number) ?? '-',
    contactId: str(r.contactId),
    status: str(r.status) ?? 'draft',
    currency: str(r.currency) ?? 'CHF',
    orderDate: str(r.orderDate),
    expectedOn: str(r.expectedOn),
    notes: str(r.notes),
    toInvoice: r.toInvoice === true,
    customerReference: str(r.customerReference),
    deliveryAddress: str(r.deliveryAddress),
    paymentTermsDays: typeof r.paymentTermsDays === 'number' ? r.paymentTermsDays : null,
    intro: str(r.intro),
    outro: str(r.outro),
    closedReason: r.closed !== null && typeof r.closed === 'object' ? str((r.closed as { reason?: unknown }).reason) : null,
    totalMinor: typeof r.totalMinor === 'number' ? r.totalMinor : null,
    onHold: r.onHold === true,
    holdReason: r.hold !== null && typeof r.hold === 'object' ? str((r.hold as { reason?: unknown }).reason) : null,
    paymentStatus: r.paymentStatus === 'open' || r.paymentStatus === 'partly_paid' || r.paymentStatus === 'paid' ? r.paymentStatus : null,
    confirmationSentAt:
      r.confirmationSent !== null && typeof r.confirmationSent === 'object' ? str((r.confirmationSent as { at?: unknown }).at) : null,
    deliveryNotes: asArray<Record<string, unknown>>(r.deliveryNotes).map((n) => ({
      id: n.id as string,
      number: str(n.number) ?? '-',
      status: str(n.status) ?? 'draft',
      shippedOn: str(n.shippedOn),
    })),
  };
}

function parseOrders(body: unknown): OrderRow[] | null {
  if (body === null || typeof body !== 'object') return null;
  const rows = (body as { salesOrders?: unknown }).salesOrders;
  if (!Array.isArray(rows)) return null;
  return rows
    .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string')
    .map(mapRow);
}

/** D235 W4 (US-D03.22): the engine's margin read, or null when it was not asked for. */
function parseMargin(raw: unknown): OrderDetail['margin'] {
  if (raw === null || typeof raw !== 'object') return null;
  const m = raw as { lines?: unknown; totalMinor?: unknown; currency?: unknown };
  const lines = new Map<string, number | null>();
  for (const l of asArray<Record<string, unknown>>(m.lines)) {
    if (typeof l.soLineId === 'string') lines.set(l.soLineId, typeof l.marginMinor === 'number' ? l.marginMinor : null);
  }
  return { lines, totalMinor: typeof m.totalMinor === 'number' ? m.totalMinor : 0, currency: typeof m.currency === 'string' ? m.currency : 'CHF' };
}

function parseDetail(body: unknown): OrderDetail | null {
  if (body === null || typeof body !== 'object') return null;
  const so = (body as { salesOrder?: unknown }).salesOrder;
  if (so === null || typeof so !== 'object' || typeof (so as { id?: unknown }).id !== 'string') return null;
  return {
    order: mapRow(so as Record<string, unknown>),
    lines: asArray<Record<string, unknown>>((body as { lines?: unknown }).lines).map((l) => ({
      id: l.id as string,
      itemId: str(l.itemId),
      description: str(l.description),
      qty: Number(l.qty ?? 0),
      unitPriceMinor: Number(l.unitPriceMinor ?? 0),
      taxCode: str(l.taxCode),
      deliveredQty: Number(l.deliveredQty ?? 0),
      invoicedQty: Number(l.invoicedQty ?? 0),
      backorderQty: Number(l.backorderQty ?? 0),
      outstandingQty: Number(l.outstandingQty ?? 0),
      closedQty: Number(l.closedQty ?? 0),
      ancillary: l.ancillary === true,
      ...(typeof l.billableQty === 'number' ? { billableQty: l.billableQty } : {}),
    })),
    deliveryNotes: asArray<Record<string, unknown>>((body as { deliveryNotes?: unknown }).deliveryNotes).map((n) => ({
      id: n.id as string,
      number: str(n.number) ?? '-',
      status: str(n.status) ?? 'draft',
      shippedOn: str(n.shippedOn),
      artifactDocumentId: str(n.artifactDocumentId),
    })),
    invoiceIds: asArray<string>((body as { invoiceIds?: unknown }).invoiceIds),
    margin: parseMargin((body as { margin?: unknown }).margin),
    invoices: asArray<Record<string, unknown>>((body as { invoices?: unknown }).invoices).map((d) => ({
      id: d.id as string,
      type: str(d.type) ?? 'invoice',
      number: str(d.number),
      status: str(d.status) ?? 'draft',
      totalMinor: Number(d.totalMinor ?? 0),
    })),
    totals: parseTotals((body as { totals?: unknown }).totals),
    paymentStatus: ((s) => (s === 'open' || s === 'partly_paid' || s === 'paid' ? s : null))((body as { paymentStatus?: unknown }).paymentStatus),
    creditedMinor: Number((body as { creditedMinor?: unknown }).creditedMinor ?? 0),
    currentTotalMinor: typeof (body as { currentTotalMinor?: unknown }).currentTotalMinor === 'number' ? ((body as { currentTotalMinor: number }).currentTotalMinor) : null,
  };
}

function parseTotals(v: unknown): OrderDetail['totals'] {
  if (v === null || typeof v !== 'object') return null;
  const t = v as Record<string, unknown>;
  return typeof t.netMinor === 'number' && typeof t.taxMinor === 'number' && typeof t.grossMinor === 'number'
    ? { netMinor: t.netMinor, taxMinor: t.taxMinor, grossMinor: t.grossMinor }
    : null;
}

/** The cancel reasons of `sales_orders.cancel_reasons`: semicolon separated, blanks dropped. */
export function cancelReasonsOf(value: string | null): string[] {
  return (value ?? 'Kunde; Lieferengpass; Fehler; Anderes').split(';').map((r) => r.trim()).filter((r) => r.length > 0);
}

/** D235 W1: the value of a workspace setting in a `settings_get` answer, else null. */
export function settingValueOf(body: unknown): string | null {
  const setting = body !== null && typeof body === 'object' ? (body as { setting?: unknown }).setting : undefined;
  const value = setting !== null && typeof setting === 'object' ? (setting as { value?: unknown }).value : undefined;
  return typeof value === 'string' ? value : null;
}

/** D235 W1 (US-D03.26): what a line may still bill under the invoicing policy (the engine's one ceiling). */
export function billableQty(l: { qty: number; deliveredQty: number; invoicedQty: number; billableQty?: number }, policy: string): number {
  if (typeof l.billableQty === 'number') return l.billableQty;
  return Math.max(0, (policy === 'ordered' ? l.qty : l.deliveredQty) - l.invoicedQty);
}

/** The order currencies the editor offers (the Quotes editor's set). */
const ORDER_CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'] as const;

function parseContacts(body: unknown): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of asArray<Record<string, unknown>>((body as { contacts?: unknown })?.contacts)) {
    if (typeof c.id === 'string') out.set(c.id, typeof c.name === 'string' ? c.name : c.id);
  }
  return out;
}

interface ItemOpt {
  id: string;
  name: string;
  /** D235 W0 (US-D03.11): the item's A05 default, which prefills the line's VAT code. */
  defaultTaxCode: string;
}

function parseItems(body: unknown): ItemOpt[] {
  return asArray<Record<string, unknown>>((body as { items?: unknown })?.items)
    .filter((i) => typeof i.id === 'string')
    .map((i) => ({
      id: i.id as string,
      name: typeof i.name === 'string' ? i.name : (i.id as string),
      defaultTaxCode: typeof i.defaultTaxCode === 'string' ? i.defaultTaxCode : '',
    }));
}

function toMinor(value: string): number | null {
  const parsed = Number.parseFloat(value.replace(/'/g, '').replace(',', '.'));
  if (Number.isNaN(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

/** Thousandths of a unit, shown as units (the engine's milli-quantities). */
const units = (milli: number) => (milli / 1000).toString();

/** A line's net amount in Rappen: quantity (thousandths) times the unit price, rounded once. */
export const lineNetMinor = (l: { qty: number; unitPriceMinor: number }) => Math.round((l.qty * l.unitPriceMinor) / 1000);

/**
 * The order's totals in Rappen: the net sum, the VAT per line (amount times the code's rate on the order date,
 * rounded per line, as the invoice posts it) summed, and the total. A line without a code adds no VAT.
 */
export function orderTotals(
  lines: readonly { qty: number; unitPriceMinor: number; taxCode: string | null; ancillary?: boolean }[],
  codes: readonly VatCode[],
  date: string | null,
) {
  let net = 0;
  let vat = 0;
  const vatOf = (amount: number, taxCode: string | null) => {
    const code = taxCode === null ? undefined : codes.find((c) => c.code === taxCode);
    return code === undefined ? 0 : Math.round((amount * displayRateBp(code.kind, code.rateBp, date)) / 10000);
  };
  // D235 W1 (US-D03.24): a charge line takes its goods' codes in proportion to their net amounts.
  const goodsByCode = new Map<string, number>();
  for (const l of lines) if (l.ancillary !== true && l.taxCode !== null) goodsByCode.set(l.taxCode, (goodsByCode.get(l.taxCode) ?? 0) + lineNetMinor(l));
  const goodsNet = [...goodsByCode.values()].reduce((a, b) => a + b, 0);
  for (const l of lines) {
    const amount = lineNetMinor(l);
    net += amount;
    if (l.ancillary !== true) vat += vatOf(amount, l.taxCode);
    else if (goodsNet > 0) for (const [code, part] of goodsByCode) vat += vatOf(Math.round((amount * part) / goodsNet), code);
  }
  return { net, vat, total: net + vat };
}

interface LineDraft {
  itemId: string;
  description: string;
  qty: string;
  price: string;
  /** D235 W0 (US-D03.11): the line's VAT code ('' none); an item prefills its default. */
  taxCode: string;
  /** D235 W1 (US-D03.19, US-D03.20): the order line this row edits; absent for a new line. */
  soLineId?: string;
  /** D235 W1: a confirmed order's line: only its quantity may change. */
  fixed?: boolean;
  /** D235 W1 (US-D03.24, ord-shipping): a shipping or packing charge; its VAT follows the goods. */
  ancillary?: boolean;
}

/** The item picker's value for a charge line (never an item id). */
const CHARGE = '__charge';

const EMPTY_LINE: LineDraft = { itemId: '', description: '', qty: '1', price: '', taxCode: '' };

/** D235 W1 (US-D03.18, US-D03.21): the order header the editor holds, as typed. */
interface HeaderDraft {
  currency: string;
  customerReference: string;
  expectedOn: string | null;
  deliveryAddress: string;
  paymentTermsDays: string;
  notes: string;
  intro: string;
  outro: string;
}

const EMPTY_HEADER: HeaderDraft = { currency: 'CHF', customerReference: '', expectedOn: null, deliveryAddress: '', paymentTermsDays: '', notes: '', intro: '', outro: '' };

/** The editor's header from a stored order. */
function headerOf(o: OrderRow): HeaderDraft {
  return {
    currency: o.currency,
    customerReference: o.customerReference ?? '',
    expectedOn: o.expectedOn,
    deliveryAddress: o.deliveryAddress ?? '',
    paymentTermsDays: o.paymentTermsDays === null ? '' : String(o.paymentTermsDays),
    notes: o.notes ?? '',
    intro: o.intro ?? '',
    outro: o.outro ?? '',
  };
}

/** The header fields to send: every field, an empty text as null (it clears). */
export function headerInput(h: HeaderDraft): Record<string, unknown> {
  const text = (v: string) => (v.trim() === '' ? null : v);
  const days = h.paymentTermsDays.trim() === '' ? null : Number(h.paymentTermsDays);
  return {
    customerReference: text(h.customerReference),
    expectedOn: h.expectedOn,
    deliveryAddress: text(h.deliveryAddress),
    paymentTermsDays: days === null || Number.isNaN(days) ? null : days,
    notes: text(h.notes),
    intro: text(h.intro),
    outro: text(h.outro),
  };
}

/** The tab the location names on `/sales-orders`: `?tab=lieferscheine`, else the orders. */
function tabFromLocation(search: string): AuftraegeTab {
  return new URLSearchParams(search).get('tab') === 'lieferscheine' ? 'notes' : 'orders';
}

/** The page head every tab shares: the title, the help, the gear and the tab's own actions, then the tabs. */
function PageHead({ tab, count, actions }: { tab: AuftraegeTab; count?: number | undefined; actions?: ReactNode }) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <>
      <SurfaceHeader
        title={t('so.tab.title')}
        titleId="so-title"
        {...(count === undefined ? {} : { count })}
        help={<SurfaceHelp surface="SalesOrders" />}
        actions={
          <>
            <PageViewMenu keys={SALES_ORDERS_VIEW_KEYS} allHref="/my-settings?area=sales_orders" lead={<ColumnChips />} />
            {actions}
          </>
        }
      />
      <Tabs
        label={t('so.tabs.label')}
        activeId={tab}
        onChange={(id) => navigate(TAB_ROUTES[id as AuftraegeTab])}
        tabs={TAB_ORDER.map((id) => ({ id, label: t(`so.tabs.${id}`) }))}
      />
    </>
  );
}

/**
 * The Aufträge page. `tab` is set by the route for Pipeline and Prognose; on `/sales-orders` the query names the
 * Lieferscheine tab.
 */
export function SalesOrders({ tab: routeTab }: { tab?: AuftraegeTab } = {}) {
  const location = useLocation();
  const tab = routeTab ?? tabFromLocation(location.search);
  if (tab === 'pipeline' || tab === 'forecast') {
    return (
      <section className="so" aria-labelledby="so-title">
        <PageHead tab={tab} />
        <div className="so-embedded">{tab === 'pipeline' ? <Deals /> : <Forecast />}</div>
      </section>
    );
  }
  return <OrdersWork tab={tab} />;
}

/** Field kinds whose edit is one pick: saved at once. Typed ones save when the field is left. */
const SAVE_ON_CHANGE = new Set(['bool', 'select', 'multiselect', 'date']);

/** A required own field with no value (G00 would refuse it; marked before anything is written). */
export function missingRequired(defs: readonly FieldDefDto[], values: Record<string, unknown>): string | null {
  for (const d of defs) {
    const v = values[d.key];
    if (d.required && (v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0))) return d.key;
  }
  return null;
}

function parseDefs(body: unknown): FieldDefDto[] {
  return asArray<FieldDefDto>((body as { fieldDefs?: unknown })?.fieldDefs).filter((d) => !d.archived && !d.draft);
}

function OrdersWork({ tab }: { tab: 'orders' | 'notes' }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const [todoPref] = usePref<string>('sales_orders.todo_counts');
  const [columnsPref] = usePref<string[]>('sales_orders.columns');
  // D235 W2 (US-D03.32, list-filter): the engine's own filters, sent to sales_order_list (a saved view carries them).
  const [fromDay, setFromDay] = useState<string | null>(null);
  const [toDay, setToDay] = useState<string | null>(null);
  const [expectedBefore, setExpectedBefore] = useState<string | null>(null);
  const [onlyToInvoice, setOnlyToInvoice] = useState(false);

  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [contacts, setContacts] = useState<Map<string, string>>(new Map());
  const [items, setItems] = useState<ItemOpt[]>([]);
  const [locations, setLocations] = useState<LocationOpt[]>([]);
  const [backorderIds, setBackorderIds] = useState<Set<string>>(new Set());
  const [onlyBackorders, setOnlyBackorders] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [todo, setTodo] = useState<TodoKey | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [creating, setCreating] = useState(false);
  const [contactId, setContactId] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([{ ...EMPTY_LINE }]);
  // D235 W1: the header the editor holds, and the order it edits (null: a new order).
  const [header, setHeader] = useState<HeaderDraft>({ ...EMPTY_HEADER });
  const [editing, setEditing] = useState<{ id: string; number: string; draft: boolean } | null>(null);
  // D235 W1: the two workspace settings the order row reads (US-D03.20, US-D03.26).
  const [editAfterConfirm, setEditAfterConfirm] = useState('locked');
  const [invoicingPolicy, setInvoicingPolicy] = useState('delivered');
  // D235 W4: the delivery flow (US-D03.28) and the hold (US-D03.35), both off by default; the margin pref (US-D03.22).
  const [issueMode, setIssueMode] = useState('direct');
  const [allowHold, setAllowHold] = useState(false);
  // D235 W1 (US-D03.34): the year-end Abgrenzung of delivered, uninvoiced goods, offered only under `propose`.
  const [accrualOn, setAccrualOn] = useState(false);
  const [accrualOpen, setAccrualOpen] = useState(false);
  const [proformaOn, setProformaOn] = useState(false);
  const [notifyOn, setNotifyOn] = useState(false);
  const [holding, setHolding] = useState<'hold' | 'release' | null>(null);
  const [marginPref] = usePref<string>('sales_orders.show_margin');
  const showMargin = marginPref === 'on';
  // D235 W4 (US-D03.33, list-bulk): the selection and the outcome of the last bulk step, only under the person pref.
  const [bulkPref] = usePref<string>('sales_orders.bulk_bar');
  const [parcelPref] = usePref<string>('sales_orders.parcel_fields');
  const bulkOn = bulkPref === 'on';
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulkOutcome, setBulkOutcome] = useState<BulkOutcome[] | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);
  // D235 W4 (US-D03.31, slip-bulk): the Lieferscheine picked for one print, under the same pref.
  const [pickedNotes, setPickedNotes] = useState<ReadonlySet<string>>(new Set());
  const [invoicing, setInvoicing] = useState(false);
  const [closing, setClosing] = useState(false);
  const [reversing, setReversing] = useState<{ id: string; number: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [cancelReasons, setCancelReasons] = useState<string[]>(cancelReasonsOf(null));
  const [history, setHistory] = useState<HistoryEvent[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [delivering, setDelivering] = useState(false);
  const [codes, setCodes] = useState<VatCode[]>([]);
  // US-D03.17 (list-views): the shared saved-view picker; the chosen view goes to the list read as savedViewId.
  const [views, setViews] = useState<SavedViewDto[]>([]);
  const [savedViewId, setSavedViewId] = useState<string | null>(null);
  // US-D03.17 (ord-fields): the own fields G00 defines on the order and on the Lieferschein, and the open order's values.
  const [orderDefs, setOrderDefs] = useState<FieldDefDto[]>([]);
  const [noteDefs, setNoteDefs] = useState<FieldDefDto[]>([]);
  const [fieldValues, setFieldValues] = useState<Record<string, unknown>>({});
  const [fieldError, setFieldError] = useState<{ key: string; error: Err } | null>(null);
  const [noteValues, setNoteValues] = useState<Record<string, unknown>>({});
  // A typed field is stored when it is left, and only when it was edited (no write, no audit row, for a mere visit).
  const [dirtyField, setDirtyField] = useState<string | null>(null);

  const canWrite = can(CAP.issue);

  const listFilters = useMemo(
    () => ({
      ...(fromDay === null ? {} : { from: fromDay }),
      ...(toDay === null ? {} : { to: toDay }),
      ...(expectedBefore === null ? {} : { expectedBefore }),
      ...(onlyToInvoice ? { toInvoice: true } : {}),
    }),
    [fromDay, toDay, expectedBefore, onlyToInvoice],
  );

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, contactList, itemList, onHand, backorders, vatCodes, savedViews, soFields, dnFields, editSetting, policySetting, reasonsSetting, issueModeSetting, holdSetting, proformaSetting, notifySetting, accrualSetting] = await Promise.all([
      client.call('sales_order_list', { workspaceId, ...(savedViewId === null ? {} : { savedViewId }), ...listFilters }),
      client.call('list_contacts', { workspaceId }),
      client.call('list_items', { workspaceId }),
      client.call('stock_on_hand', { workspaceId }),
      client.call('sales_order_backorders', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
      client.call('list_saved_views', { workspaceId, entityKind: 'sales_order' }),
      client.call('list_field_defs', { workspaceId, entityKind: 'sales_order' }),
      client.call('list_field_defs', { workspaceId, entityKind: 'delivery_note' }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.edit_after_confirm' }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.invoicing_policy' }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.cancel_reasons' }),
      client.call('settings_get', { workspaceId, key: 'delivery_notes.issue_mode' }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.allow_hold' }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.proforma' }),
      client.call('settings_get', { workspaceId, key: 'delivery_notes.notify_customer' }),
      client.call('settings_get', { workspaceId, key: 'sales_orders.year_end_accrual' }),
    ]);
    if (!isErr(accrualSetting.body)) setAccrualOn(settingValueOf(accrualSetting.body) === 'propose');
    if (!isErr(notifySetting.body)) setNotifyOn(settingValueOf(notifySetting.body) === 'on');
    if (!isErr(proformaSetting.body)) setProformaOn(settingValueOf(proformaSetting.body) === 'on');
    // D235 W4: a refused read keeps today's behaviour (one step, no hold).
    if (!isErr(issueModeSetting.body)) setIssueMode(settingValueOf(issueModeSetting.body) ?? 'direct');
    if (!isErr(holdSetting.body)) setAllowHold(settingValueOf(holdSetting.body) === 'on');
    if (!isErr(reasonsSetting.body)) setCancelReasons(cancelReasonsOf(settingValueOf(reasonsSetting.body)));
    // A refused settings read keeps today's behaviour (locked, delivered): the engine is the gate either way.
    if (!isErr(editSetting.body)) setEditAfterConfirm(settingValueOf(editSetting.body) ?? 'locked');
    if (!isErr(policySetting.body)) setInvoicingPolicy(settingValueOf(policySetting.body) ?? 'delivered');
    // The picker and the own fields degrade honestly: a refused side read leaves them out, the list intact.
    if (!isErr(savedViews.body)) setViews(asArray<SavedViewDto>((savedViews.body as { savedViews?: unknown }).savedViews));
    if (!isErr(soFields.body)) setOrderDefs(parseDefs(soFields.body));
    if (!isErr(dnFields.body)) setNoteDefs(parseDefs(dnFields.body));
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseOrders(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setOrders(parsed);
    if (!isErr(contactList.body)) setContacts(parseContacts(contactList.body));
    if (!isErr(itemList.body)) setItems(parseItems(itemList.body));
    if (!isErr(vatCodes.body)) setCodes(asArray<VatCode>((vatCodes.body as { taxCodes?: unknown }).taxCodes).filter((c) => c.active));
    if (!isErr(onHand.body)) setLocations(asArray<LocationOpt>((onHand.body as { locations?: unknown }).locations));
    if (!isErr(backorders.body)) {
      const bs = asArray<Record<string, unknown>>((backorders.body as { backorders?: unknown }).backorders);
      setBackorderIds(new Set(bs.map((b) => b.salesOrderId as string)));
    }
    setLoading(false);
  }, [client, workspaceId, savedViewId, listFilters]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadDetail = useCallback(
    async (id: string) => {
      if (workspaceId === null) return;
      const [res, values] = await Promise.all([
        client.call('sales_order_get', { workspaceId, salesOrderId: id, ...(showMargin ? { includeMargin: true } : {}) }),
        client.call('list_field_values', { workspaceId, entityKind: 'sales_order', entityId: id }),
      ]);
      if (!isErr(values.body)) {
        const list = asArray<{ key: string; value: unknown }>((values.body as { values?: unknown }).values);
        setFieldValues(Object.fromEntries(list.map((v) => [v.key, v.value])));
      }
      if (!isErr(res.body)) setDetail(parseDetail(res.body));
    },
    [client, workspaceId, showMargin],
  );

  /** US-D03.17: store one own field of the open order; a refusal is marked at that field. */
  const saveField = useCallback(
    async (orderId: string, key: string, value: unknown) => {
      if (workspaceId === null) return;
      const res = await client.call('set_field_value', { workspaceId, entityKind: 'sales_order', entityId: orderId, fieldKey: key, value, idempotencyKey: newKey() });
      setFieldError(isErr(res.body) ? { key, error: res.body } : null);
    },
    [client, workspaceId],
  );

  useEffect(() => {
    if (openId !== null) void loadDetail(openId);
    else setDetail(null);
  }, [openId, loadDetail]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      await load();
      if (openId !== null) await loadDetail(openId);
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load, loadDetail, openId],
  );

  const create = useCallback(async () => {
    const built = lines
      .filter((l) => l.itemId !== '' || l.description.trim() !== '' || l.soLineId !== undefined)
      .map((l) => {
        const qtyUnits = Number.parseInt(l.qty, 10);
        const quantityMilli = Number.isInteger(qtyUnits) && qtyUnits > 0 ? qtyUnits * 1000 : 1000;
        // D235 W1: a confirmed order's line sends its quantity only; a draft's kept line keeps its frozen price.
        if (l.fixed === true && l.soLineId !== undefined) return { soLineId: l.soLineId, quantityMilli };
        if (l.soLineId !== undefined && l.itemId !== '') {
          return { soLineId: l.soLineId, itemId: l.itemId, quantityMilli, ...(l.taxCode !== '' ? { taxCode: l.taxCode } : {}) };
        }
        // D235 W0 (US-D03.11): the chosen code travels (an item prefills its default); a line with none sends none,
        // so the engine fills an item's own and refuses needs_tax_code where a registered book still has none.
        const code = l.taxCode !== '' ? { taxCode: l.taxCode } : {};
        if (l.ancillary === true) return { description: l.description, quantityMilli, unitPriceMinor: toMinor(l.price) ?? -1, ancillary: true };
        return l.itemId !== ''
          ? { itemId: l.itemId, quantityMilli, ...code }
          : { description: l.description, quantityMilli, unitPriceMinor: toMinor(l.price) ?? -1, ...code };
      });
    const head = headerInput(header);
    const body =
      editing === null
        ? await write('sales_order_create', {
            ...(contactId === '' ? {} : { contactId }),
            currency: header.currency,
            ...Object.fromEntries(Object.entries(head).filter(([, v]) => v !== null)),
            lines: built,
            idempotencyKey: newKey(),
          })
        : await write('sales_order_update', {
            salesOrderId: editing.id,
            ...(editing.draft ? { contactId: contactId === '' ? null : contactId, currency: header.currency } : {}),
            ...head,
            lines: built,
            idempotencyKey: newKey(),
          });
    if (body !== null) {
      setCreating(false);
      setEditing(null);
      setContactId('');
      setLines([{ ...EMPTY_LINE }]);
      setHeader({ ...EMPTY_HEADER });
    }
  }, [write, lines, contactId, header, editing]);

  /**
   * US-D03.15 (ful-partial): create the note with exactly the dialog's lines, then issue it with the ship day. A
   * refusal goes back to the dialog (it marks the line); the order re-reads on success.
   */
  const deliver = useCallback(
    async (orderId: string, request: DeliverRequest): Promise<Err | null> => {
      if (workspaceId === null) return null;
      const created = await client.call('delivery_note_create', {
        workspaceId,
        salesOrderId: orderId,
        locationId: request.locationId,
        lines: request.lines,
        ...(request.shipping ?? {}),
        idempotencyKey: newKey(),
      });
      if (isErr(created.body)) return created.body;
      const noteId = (created.body as unknown as { deliveryNote?: { id?: unknown } }).deliveryNote?.id;
      if (typeof noteId !== 'string') return { ok: false, error: 'invalid_reference' } as Err;
      // US-D03.17: the Lieferschein's own fields ride the drafted note before it is issued.
      for (const [fieldKey, value] of Object.entries(noteValues)) {
        if (value === null || value === undefined) continue;
        const set = await client.call('set_field_value', { workspaceId, entityKind: 'delivery_note', entityId: noteId, fieldKey, value, idempotencyKey: newKey() });
        if (isErr(set.body)) {
          await loadDetail(orderId);
          return set.body;
        }
      }
      // D235 W4 (US-D03.28, ful-draft): under draft_first the note stays a draft, a pick list, until «Ausgeben».
      if (issueMode === 'draft_first') {
        setDelivering(false);
        setNoteValues({});
        await load();
        await loadDetail(orderId);
        return null;
      }
      const issued = await client.call('delivery_note_issue', {
        workspaceId,
        deliveryNoteId: noteId,
        actor: 'Studio',
        ...(request.shippedOn === null ? {} : { shippedOn: request.shippedOn }),
        idempotencyKey: newKey(),
      });
      if (isErr(issued.body)) {
        // The drafted note stays a draft (nothing moved); the order shows it and a second try reuses nothing.
        await load();
        await loadDetail(orderId);
        return issued.body;
      }
      setDelivering(false);
      setNoteValues({});
      await load();
      await loadDetail(orderId);
      return null;
    },
    [client, workspaceId, load, loadDetail, noteValues, issueMode],
  );

  /** Open an order below its row, or close it. Switching orders drops the previous order's choices and any write
      refusal, so a stale value never bleeds into a different order's context. */
  const openOrder = useCallback((orderId: string | null) => {
    setOpenId((current) => {
      if (current === orderId) return current;
      setDelivering(false);
      setInvoicing(false);
      setClosing(false);
      setReversing(null);
      setCancelling(false);
      setHolding(null);
      setHistory(null);
      setFieldValues({});
      setFieldError(null);
      setNoteValues({});
      setWriteError(null);
      setDetail(null);
      return orderId;
    });
  }, []);

  const openCreate = useCallback(() => {
    setWriteError(null);
    setEditing(null);
    setContactId('');
    setLines([{ ...EMPTY_LINE }]);
    setHeader({ ...EMPTY_HEADER });
    setCreating(true);
  }, []);

  /** D235 W1 (US-D03.19, US-D03.20): open the editor on a stored order, its lines and header prefilled. */
  const openEdit = useCallback((d: OrderDetail) => {
    const draft = d.order.status === 'draft';
    setWriteError(null);
    setEditing({ id: d.order.id, number: d.order.number, draft });
    setContactId(d.order.contactId ?? '');
    setHeader(headerOf(d.order));
    setLines(
      d.lines.map((l) => ({
        itemId: l.itemId ?? '',
        description: l.description ?? '',
        qty: String(l.qty / 1000),
        price: (l.unitPriceMinor / 100).toFixed(2),
        taxCode: l.taxCode ?? '',
        soLineId: l.id,
        ...(draft ? {} : { fixed: true }),
        ...(l.ancillary ? { ancillary: true } : {}),
      })),
    );
    setCreating(true);
  }, []);

  const contactName = useCallback(
    // A contact the side read did not return reads as such, never as its raw id (K-38).
    (id: string | null) => (id === null ? '-' : contacts.get(id) ?? t('so.unknownContact')),
    [contacts, t],
  );
  const todoCounts = useMemo(() => {
    const out: Record<TodoKey, number> = { confirm: 0, deliver: 0, invoice: 0 };
    for (const o of orders) for (const k of TODO_KEYS) if (isTodo(o, k)) out[k] += 1;
    return out;
  }, [orders]);

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('so.error.permissionDenied.read')} />;

  const errorMessage = (error: Err): string => {
    const known = ['no_lines', 'over_delivery', 'insufficient_stock', 'has_deliveries', 'nothing_to_invoice', 'invalid_transition', 'not_issued', 'invalid_reference', 'unknown_item', 'invalid_qty', 'needs_tax_code', 'field_required', 'below_fulfilled', 'exceeds_order', 'already_invoiced', 'invalid_input', 'needs_customer_email', 'needs_email_config', 'needs_email_transport', 'email_send_failed', 'needs_confirmation', 'totals_unavailable', 'order_on_hold', 'incomplete_delivery'];
    return refusalText(t, error, { own: 'so.error', known, keys: { permission_denied: 'so.error.permissionDenied.write' } });
  };

  /**
   * D235 W4 (US-D03.33, list-bulk): run one per-item verb over the selection, one order after the other. Each call
   * keeps its own gate and refusal, and one refusal never stops the others; the outcome lists every order.
   */
  const runBulk = async (action: BulkAction) => {
    if (workspaceId === null) return;
    setBulkRunning(true);
    const out: BulkOutcome[] = [];
    for (const o of orders.filter((row) => selected.has(row.id))) {
      const verb = action === 'confirm' ? 'sales_order_confirm' : action === 'invoice' ? 'sales_order_invoice' : 'sales_order_render';
      const res = await client.call(verb, { workspaceId, salesOrderId: o.id, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        out.push({ orderId: o.id, number: o.number, ok: false, error: res.body });
        continue;
      }
      if (action === 'print') {
        const body = res.body as { preview?: { base64?: unknown }; artifactDocumentId?: unknown };
        let b64: unknown = body.preview?.base64;
        if (typeof b64 !== 'string' && typeof body.artifactDocumentId === 'string') {
          const file = await client.call('files_get_content', { workspaceId, fileId: body.artifactDocumentId });
          b64 = isErr(file.body) ? null : (file.body as { contentBase64?: unknown }).contentBase64;
        }
        if (typeof b64 === 'string') downloadBase64(b64, 'application/pdf', `${o.number}-AB.pdf`);
      }
      out.push({ orderId: o.id, number: o.number, ok: true, error: null });
    }
    setBulkOutcome(out);
    setBulkRunning(false);
    setSelected(new Set());
    await load();
  };

  /**
   * D235 W4 (US-D03.31, slip-bulk): one `delivery_note_render.deliveryNoteIds[]` over the picked notes, then each
   * filed Lieferschein downloaded as it was filed (read back from E00, never re-rendered).
   */
  const printNotes = async () => {
    if (workspaceId === null) return;
    setBulkRunning(true);
    const res = await client.call('delivery_note_render', { workspaceId, deliveryNoteIds: [...pickedNotes], idempotencyKey: newKey() });
    if (isErr(res.body)) setWriteError(res.body);
    else {
      const rendered = asArray<{ deliveryNoteId: string; ok: boolean; artifactDocumentId?: string }>((res.body as { notes?: unknown }).notes);
      for (const n of rendered) {
        if (!n.ok || typeof n.artifactDocumentId !== 'string') continue;
        const file = await client.call('files_get_content', { workspaceId, fileId: n.artifactDocumentId });
        const b64 = isErr(file.body) ? null : (file.body as { contentBase64?: unknown }).contentBase64;
        if (typeof b64 === 'string') {
          const number = orders.flatMap((o) => o.deliveryNotes).find((x) => x.id === n.deliveryNoteId)?.number ?? n.deliveryNoteId;
          downloadBase64(b64, 'application/pdf', `${number}.pdf`);
        }
      }
    }
    setPickedNotes(new Set());
    setBulkRunning(false);
    await load();
  };

  const statusLabel = (s: string) => t(`so.status.${s}`);
  const statusChip = (s: string) => <Status kind={STATUS_KIND[s] ?? 'neutral'} label={statusLabel(s)} />;
  const visible = orders.filter((o) => {
    if (todo !== null && !isTodo(o, todo)) return false;
    if (onlyBackorders && !backorderIds.has(o.id)) return false;
    if (statusFilter !== null && o.status !== statusFilter) return false;
    const needle = search.trim().toLowerCase();
    return needle === '' || o.number.toLowerCase().includes(needle) || contactName(o.contactId).toLowerCase().includes(needle);
  });
  const lineName = (l: OrderLine) =>
    l.description ?? (l.itemId === null ? '-' : items.find((i) => i.id === l.itemId)?.name ?? t('so.unknownItem'));
  const activeLocations = locations.filter((l) => !l.archived);
  const codeLabel = (code: string | null) => (code === null ? '' : codes.find((c) => c.code === code)?.label ?? code);

  // The list columns: the state first (the shared Status word, then the backorder state as a warn Status word:
  // waiting on stock is an attention state, never the accent), text left, dates in the one date format.
  // D235 W2 (US-D03.32, list-columns): the person's choice of the optional columns (`sales_orders.columns`).
  const OPTIONAL_COLUMNS: Record<string, DataTableColumn<OrderRow>> = {
    orderDate: { key: 'orderDate', header: t('so.field.orderDate'), render: (o) => (o.orderDate === null ? '' : formatDate(o.orderDate)) },
    expectedOn: { key: 'expectedOn', header: t('so.field.expectedOn'), render: (o) => (o.expectedOn === null ? '' : formatDate(o.expectedOn)) },
    total: { key: 'total', header: t('so.column.total'), numeric: true, render: (o) => (o.totalMinor === null ? '' : formatMoney(o.totalMinor, o.currency)) },
    customerReference: { key: 'customerReference', header: t('so.column.customerReference'), render: (o) => o.customerReference ?? '' },
    paid: {
      key: 'paid',
      header: t('so.column.paid'),
      render: (o) =>
        o.paymentStatus === null ? '' : <Status kind={o.paymentStatus === 'paid' ? 'success' : 'pending'} label={t(`so.payment.${o.paymentStatus}`)} />,
    },
  };
  const optionalColumns = orderListColumns(columnsPref).map((c) => OPTIONAL_COLUMNS[c] as DataTableColumn<OrderRow>);

  const columns: DataTableColumn<OrderRow>[] = [
    {
      key: 'status',
      header: t('so.field.status'),
      render: (o) => (
        <span className="so-status">
          {statusChip(o.status)}
          {backorderIds.has(o.id) && <Status kind="warn" label={t('so.badge.backorder')} />}
          {allowHold && o.onHold && <Status kind="warn" label={t('so.badge.onHold')} />}
        </span>
      ),
    },
    { key: 'number', header: t('so.field.number'), render: (o) => <span className="t-num">{o.number}</span> },
    { key: 'contact', header: t('so.field.contact'), render: (o) => contactName(o.contactId) },
    ...optionalColumns,
  ];

  const clearFilters = () => {
    setFromDay(null);
    setToDay(null);
    setExpectedBefore(null);
    setOnlyToInvoice(false);
    setSearch('');
    setStatusFilter(null);
    setOnlyBackorders(false);
    setTodo(null);
  };
  const filtersOn =
    search.trim() !== '' || statusFilter !== null || onlyBackorders || todo !== null || Object.keys(listFilters).length > 0;

  const facets: FilterFacet[] = [
    {
      key: 'status',
      label: t('so.field.status'),
      options: Object.keys(STATUS_KIND).map((status) => ({ value: status, label: statusLabel(status) })),
      value: statusFilter,
      onChange: setStatusFilter,
    },
    {
      key: 'backorders',
      label: t('so.filter.backorders'),
      options: [{ value: '1', label: t('so.filter.backorders') }],
      value: onlyBackorders ? '1' : null,
      onChange: (value) => setOnlyBackorders(value !== null),
    },
    {
      key: 'toInvoice',
      label: t('so.filter.toInvoice'),
      options: [{ value: '1', label: t('so.filter.toInvoice') }],
      value: onlyToInvoice ? '1' : null,
      onChange: (value) => setOnlyToInvoice(value !== null),
    },
  ];

  /** The open order, below its row: the next act, the facts, the positions, the totals, the Lieferscheine. */
  const orderBody = (row: OrderRow): ReactNode => {
    if (detail === null || detail.order.id !== row.id) return <Skeleton rows={3} />;
    const o = detail.order;
    // D235 W1 (US-D03.26): what may still bill follows the invoicing policy, the engine's one ceiling.
    // A charge line bills with its goods (sales_orders.shipping_billed_on), never on its own.
    const billable = detail.lines.some((l) => !l.ancillary && billableQty(l, invoicingPolicy) > 0);
    const openToShip = detail.lines.some((l) => l.outstandingQty > 0);
    // D235 W4 (US-D03.35): an order on hold is neither delivered nor invoiced (the engine refuses order_on_hold).
    const held = allowHold && o.onHold;
    const canDeliver = !held && (o.status === 'confirmed' || o.status === 'partially_delivered') && openToShip;
    const canInvoice =
      !held && billable && (o.status === 'partially_delivered' || o.status === 'delivered' || (invoicingPolicy === 'ordered' && o.status === 'confirmed'));
    const holdable = allowHold && !o.onHold && (o.status === 'draft' || o.status === 'confirmed' || o.status === 'partially_delivered');
    // D235 W1 (US-D03.19, US-D03.20): a draft is always editable; a confirmed order under edit_after_confirm = remainder.
    const editable = o.status === 'draft' || (editAfterConfirm === 'remainder' && o.status !== 'cancelled');
    // «Rest streichen»: something is open and something was delivered or billed (else cancel is the way).
    const closable =
      (o.status === 'confirmed' || o.status === 'partially_delivered') &&
      detail.lines.some((l) => l.qty > Math.max(l.deliveredQty, l.invoicedQty)) &&
      detail.lines.some((l) => Math.max(l.deliveredQty, l.invoicedQty) > 0);
    // D235 W0 (US-D03.10): a delivered service order may still be cancelled while nothing is invoiced and no
    // Lieferschein is issued.
    const cancellable =
      o.status === 'draft' ||
      o.status === 'confirmed' ||
      ((o.status === 'partially_delivered' || o.status === 'delivered') &&
        detail.lines.every((l) => l.invoicedQty === 0) &&
        detail.deliveryNotes.every((n) => n.status !== 'issued'));
    // One primary per view (K-08, D137): the order's next step. Delivering comes before invoicing.
    const primary = o.status === 'draft' ? 'confirm' : canDeliver ? 'deliver' : canInvoice ? 'invoice' : null;
    const cls = (act: string) => (primary === act ? 'btn btn--primary' : 'btn btn--secondary');
    const more: OverflowMenuItem[] = [
      ...(holdable ? [{ key: 'hold', label: t('so.action.hold'), onSelect: () => setHolding('hold') }] : []),
      ...(held ? [{ key: 'release', label: t('so.action.release'), onSelect: () => setHolding('release') }] : []),
      ...(closable ? [{ key: 'closeRest', label: t('so.action.closeRest'), onSelect: () => setClosing(true) }] : []),
      ...(cancellable
        ? [{ key: 'cancel', label: t('so.action.cancel'), danger: true, onSelect: () => setCancelling(true) }]
        : []),
    ];
    // D235 W1 (US-D03.22): the engine's totals are the invoice's own computation; the local rule only stands in
    // when the engine could not price the order.
    const local = orderTotals(detail.lines, codes, o.orderDate);
    const totals = detail.totals === null ? local : { net: detail.totals.netMinor, vat: detail.totals.taxMinor, total: detail.totals.grossMinor };
    const lineColumns: DataTableColumn<OrderLine>[] = [
      {
        key: 'item',
        header: t('so.field.item'),
        render: (l) => (
          <span className="so-status">
            {lineName(l)}
            {l.backorderQty > 0 && <Status kind="warn" label={t('so.badge.backorder')} />}
          </span>
        ),
      },
      { key: 'ordered', header: t('so.field.qty'), numeric: true, render: (l) => units(l.qty) },
      { key: 'delivered', header: t('so.field.delivered'), numeric: true, render: (l) => units(l.deliveredQty) },
      { key: 'invoiced', header: t('so.field.invoiced'), numeric: true, render: (l) => units(l.invoicedQty) },
      { key: 'price', header: t('so.field.price'), numeric: true, render: (l) => formatMoney(l.unitPriceMinor, o.currency) },
      { key: 'tax', header: t('so.field.lineTax'), render: (l) => (l.ancillary ? t('so.field.chargeTax') : codeLabel(l.taxCode)) },
      { key: 'amount', header: t('so.field.amount'), numeric: true, render: (l) => formatMoney(lineNetMinor(l), o.currency) },
      // D235 W4 (US-D03.22, ord-margin): price minus cost price, "–" without a cost price; only under the person pref.
      ...(detail.margin === null
        ? []
        : [
            {
              key: 'margin',
              header: t('so.field.margin'),
              numeric: true,
              render: (l: OrderLine) => {
                const m = detail.margin?.lines.get(l.id);
                return typeof m === 'number' ? formatMoney(m, detail.margin?.currency ?? 'CHF') : '–';
              },
            },
          ]),
    ];
    return (
      <div className="so-order" data-order={o.id}>
        {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
        <div className="so-order-bar">
          {canWrite && o.status === 'draft' && (
            <button type="button" className={cls('confirm')} onClick={() => void write('sales_order_confirm', { salesOrderId: o.id, idempotencyKey: newKey() })}>
              {t('so.action.confirm')}
            </button>
          )}
          {canWrite && canDeliver && (
            <button type="button" className={cls('deliver')} onClick={() => setDelivering(true)}>
              {t('so.action.deliver')}
            </button>
          )}
          {canWrite && canInvoice && (
            <button type="button" className={cls('invoice')} onClick={() => setInvoicing(true)}>
              {t('so.action.invoice')}
            </button>
          )}
          <span className="so-spacer" />
          {canWrite && editable && <IconButton icon="edit" small context={o.number} onClick={() => openEdit(detail)} />}
          {canWrite && (
            <IconButton
              icon="copy"
              small
              name={t('so.action.duplicate')}
              context={o.number}
              onClick={() =>
                void (async () => {
                  const body = await write('sales_order_duplicate', { salesOrderId: o.id, idempotencyKey: newKey() });
                  const id = (body as { salesOrder?: { id?: unknown } } | null)?.salesOrder?.id;
                  if (typeof id === 'string') openOrder(id);
                })()
              }
            />
          )}
          {canWrite && o.status !== 'cancelled' && (
            <IconButton
              icon="open"
              small
              name={t('so.action.confirmation')}
              context={o.number}
              onClick={() =>
                void (async () => {
                  const body = await write('sales_order_render', { salesOrderId: o.id, idempotencyKey: newKey() });
                  const preview = (body as { preview?: { base64?: unknown } } | null)?.preview?.base64;
                  if (typeof preview === 'string') {
                    downloadBase64(preview, 'application/pdf', `${o.number}-AB.pdf`);
                    return;
                  }
                  const fileId = (body as { artifactDocumentId?: unknown } | null)?.artifactDocumentId;
                  if (typeof fileId !== 'string') return;
                  const file = await client.call('files_get_content', { workspaceId, fileId });
                  const b64 = isErr(file.body) ? null : (file.body as { contentBase64?: unknown }).contentBase64;
                  if (typeof b64 === 'string') downloadBase64(b64, 'application/pdf', `${o.number}-AB.pdf`);
                })()
              }
            />
          )}
          {/* D235 W4 (US-D03.30, ord-proforma): the Proformarechnung, only under sales_orders.proforma = on. */}
          {canWrite && proformaOn && o.status !== 'cancelled' && (
            <IconButton
              icon="download"
              small
              name={t('so.action.proforma')}
              context={o.number}
              onClick={() =>
                void (async () => {
                  const body = await write('sales_order_render', { salesOrderId: o.id, kind: 'proforma', idempotencyKey: newKey() });
                  const preview = (body as { preview?: { base64?: unknown } } | null)?.preview?.base64;
                  if (typeof preview === 'string') downloadBase64(preview, 'application/pdf', `${o.number}-PF.pdf`);
                })()
              }
            />
          )}
          {can(CAP.send) && o.status !== 'draft' && o.status !== 'cancelled' && (
            <IconButton
              icon="share"
              small
              name={t('so.action.sendConfirmation')}
              context={o.number}
              onClick={() => void write('sales_order_send', { salesOrderId: o.id, confirmed: true, idempotencyKey: newKey() })}
            />
          )}
          <IconButton
            icon="history"
            small
            name={t('so.action.history')}
            context={o.number}
            onClick={() =>
              void (async () => {
                if (history !== null) {
                  setHistory(null);
                  return;
                }
                const res = await client.call('sales_order_history', { workspaceId, salesOrderId: o.id });
                if (!isErr(res.body)) setHistory(asArray<HistoryEvent>((res.body as { history?: unknown }).history));
              })()
            }
          />
          {canWrite && more.length > 0 && <OverflowMenu label={t('so.action.more')} items={more} portal />}
          <IconButton icon="close" small context={o.number} onClick={() => openOrder(null)} />
        </div>
        <dl className="so-facts">
          <div>
            <dt>{t('so.field.contact')}</dt>
            <dd>{contactName(o.contactId)}</dd>
          </div>
          {o.orderDate !== null && (
            <div>
              <dt>{t('so.field.orderDate')}</dt>
              <dd>{formatDate(o.orderDate)}</dd>
            </div>
          )}
          {o.expectedOn !== null && (
            <div>
              <dt>{t('so.field.expectedOn')}</dt>
              <dd>{formatDate(o.expectedOn)}</dd>
            </div>
          )}
          <div>
            <dt>{t('so.field.currency')}</dt>
            <dd>{o.currency}</dd>
          </div>
          {o.customerReference !== null && (
            <div>
              <dt>{t('so.field.customerReference')}</dt>
              <dd className="t-num">{o.customerReference}</dd>
            </div>
          )}
          {o.paymentTermsDays !== null && (
            <div>
              <dt>{t('so.field.paymentTerms')}</dt>
              <dd className="t-num">{t('so.field.days', { n: String(o.paymentTermsDays) })}</dd>
            </div>
          )}
          {o.deliveryAddress !== null && (
            <div className="so-facts-wide">
              <dt>{t('so.field.deliveryAddress')}</dt>
              <dd className="so-pre">{o.deliveryAddress}</dd>
            </div>
          )}
          {detail.paymentStatus !== null && (
            <div>
              <dt>{t('so.field.payment')}</dt>
              <dd>
                <Status kind={detail.paymentStatus === 'paid' ? 'success' : 'pending'} label={t(`so.payment.${detail.paymentStatus}`)} />
              </dd>
            </div>
          )}
          {detail.creditedMinor > 0 && detail.currentTotalMinor !== null && (
            <div>
              <dt>{t('so.field.currentTotal')}</dt>
              <dd className="t-num">{formatMoney(detail.currentTotalMinor, o.currency)}</dd>
            </div>
          )}
          {o.closedReason !== null && (
            <div className="so-facts-wide">
              <dt>{t('so.field.closedReason')}</dt>
              <dd>{o.closedReason}</dd>
            </div>
          )}
          {o.notes !== null && o.notes !== '' && (
            <div className="so-facts-wide">
              <dt>{t('so.field.notes')}</dt>
              <dd>{o.notes}</dd>
            </div>
          )}
        </dl>
        {orderDefs.length > 0 && (
          <div className="so-fields" role="group" aria-label={t('so.field.own')}>
            {orderDefs.map((def) => (
              <div
                key={def.fieldDefId}
                className="so-field-slot"
                onBlur={() => {
                  if (SAVE_ON_CHANGE.has(def.type) || !canWrite || dirtyField !== def.key) return;
                  setDirtyField(null);
                  void saveField(o.id, def.key, fieldValues[def.key] ?? null);
                }}
              >
                <CustomFieldRow
                  def={def}
                  value={fieldValues[def.key] ?? null}
                  locale={locale}
                  currency={o.currency}
                  disabled={!canWrite}
                  onChange={(value) => {
                    setFieldValues((cur) => ({ ...cur, [def.key]: value }));
                    if (SAVE_ON_CHANGE.has(def.type)) void saveField(o.id, def.key, value);
                    else setDirtyField(def.key);
                  }}
                />
                {fieldError?.key === def.key && (
                  <p className="so-field-error" role="alert">
                    {refusalText(t, fieldError.error, { own: 'so.error', known: [] })}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
        <DataTable
          columns={lineColumns}
          rows={detail.lines}
          rowKey={(l) => l.id}
          caption={t('so.field.lines')}
          footer={[
            { key: 'item', content: t('so.total.net') },
            { key: 'amount', content: formatMoney(totals.net, o.currency) },
          ]}
        />
        <dl className="so-totals">
          <div>
            <dt>{t('so.total.vat')}</dt>
            <dd className="t-num">{formatMoney(totals.vat, o.currency)}</dd>
          </div>
          <div className="so-totals-sum">
            <dt>{t('so.total.gross')}</dt>
            <dd className="t-num">{formatMoney(totals.total, o.currency)}</dd>
          </div>
        </dl>
        {detail.deliveryNotes.length > 0 && (
          <div className="so-notes">
            <h3>{t('so.notes.title')}</h3>
            <ul>
              {detail.deliveryNotes.map((n) => (
                <li key={n.id}>
                  <span className="so-note-number t-num">{n.number}</span>
                  {n.shippedOn !== null && <span className="so-dim">{formatDate(n.shippedOn)}</span>}
                  <Status kind={noteKind(n.status)} label={t(`dn.status.${noteStatusKey(n.status)}`)} />
                  {canWrite && n.status === 'draft' && !held && (
                    <IconButton
                      icon="done"
                      small
                      name={t('dn.action.issue')}
                      context={n.number}
                      onClick={() => void write('delivery_note_issue', { deliveryNoteId: n.id, actor: 'Studio', idempotencyKey: newKey() })}
                    />
                  )}
                  {canWrite && n.status === 'issued' && (
                    <IconButton
                      icon="download"
                      small
                      name={t('dn.action.render')}
                      context={n.number}
                      onClick={() => void write('delivery_note_render', { deliveryNoteId: n.id, idempotencyKey: newKey() })}
                    />
                  )}
                  {/* D235 W4 (US-D03.29, ful-notify): the delivery notice, only under delivery_notes.notify_customer = on. */}
                  {can(CAP.send) && notifyOn && n.status === 'issued' && (
                    <IconButton
                      icon="share"
                      small
                      name={t('dn.action.notify')}
                      context={n.number}
                      onClick={() => void write('delivery_note_notify', { deliveryNoteId: n.id, confirmed: true, idempotencyKey: newKey() })}
                    />
                  )}
                  {canWrite && n.status === 'issued' && (
                    <IconButton icon="restore" small name={t('dn.action.reverse')} context={n.number} onClick={() => setReversing({ id: n.id, number: n.number })} />
                  )}
                  {n.artifactDocumentId !== null && <span className="so-dim">{t('dn.filed')}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {detail.invoices.length > 0 && (
          <div className="so-notes">
            <h3>{t('so.invoices.title')}</h3>
            <ul>
              {detail.invoices.map((d) => (
                <li key={d.id}>
                  <Link className="link-inline t-num" to={`/documents/${d.id}`}>
                    {d.number ?? t(`so.invoices.type.${d.type === 'credit_note' ? 'credit_note' : 'invoice'}`)}
                  </Link>
                  <Status kind={d.status === 'draft' ? 'neutral' : d.status === 'cancelled' ? 'inactive' : 'success'} label={t(`so.invoices.status.${invoiceStatusKey(d.status)}`)} />
                  <span className="so-dim t-num">{formatMoney(d.totalMinor, o.currency)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {invoicing && canWrite && canInvoice && (
          <InvoiceDialog
            orderNumber={o.number}
            lines={detail.lines.filter((l) => !l.ancillary && billableQty(l, invoicingPolicy) > 0).map((l) => ({ id: l.id, name: lineName(l), openQty: billableQty(l, invoicingPolicy) }))}
            onInvoice={async (picked) => {
              const res = await client.call('sales_order_invoice', { workspaceId, salesOrderId: o.id, actor: 'Studio', lines: picked, idempotencyKey: newKey() });
              if (isErr(res.body)) return res.body;
              setInvoicing(false);
              await load();
              await loadDetail(o.id);
              return null;
            }}
            onClose={() => setInvoicing(false)}
            errorText={errorMessage}
          />
        )}
        {holding !== null && canWrite && (
          <ReasonDialog
            title={`${t(holding === 'hold' ? 'so.action.hold' : 'so.action.release')} ${o.number}`}
            actionLabel={t(holding === 'hold' ? 'so.action.hold' : 'so.action.release')}
            onConfirm={async (reason) => {
              const verb = holding === 'hold' ? 'sales_order_hold' : 'sales_order_release';
              const res = await client.call(verb, { workspaceId, salesOrderId: o.id, reason, idempotencyKey: newKey() });
              if (isErr(res.body)) return res.body;
              setHolding(null);
              await load();
              await loadDetail(o.id);
              return null;
            }}
            onClose={() => setHolding(null)}
            errorText={errorMessage}
          />
        )}
        {closing && canWrite && (
          <ReasonDialog
            title={`${t('so.action.closeRest')} ${o.number}`}
            actionLabel={t('so.action.closeRest')}
            onConfirm={async (reason) => {
              const res = await client.call('sales_order_close_remainder', { workspaceId, salesOrderId: o.id, reason, idempotencyKey: newKey() });
              if (isErr(res.body)) return res.body;
              setClosing(false);
              await load();
              await loadDetail(o.id);
              return null;
            }}
            onClose={() => setClosing(false)}
            errorText={errorMessage}
          />
        )}
        {reversing !== null && canWrite && (
          <ReasonDialog
            title={`${t('dn.action.reverse')} ${reversing.number}`}
            actionLabel={t('dn.action.reverse')}
            onConfirm={async (reason) => {
              const res = await client.call('delivery_note_reverse', { workspaceId, deliveryNoteId: reversing.id, reason, idempotencyKey: newKey() });
              if (isErr(res.body)) return res.body;
              setReversing(null);
              await load();
              await loadDetail(o.id);
              return null;
            }}
            onClose={() => setReversing(null)}
            errorText={errorMessage}
          />
        )}
        {cancelling && canWrite && (
          <ReasonDialog
            title={`${t('so.action.cancel')} ${o.number}`}
            actionLabel={t('so.action.cancel')}
            optional
            presets={cancelReasons}
            onConfirm={async (reason) => {
              const res = await client.call('sales_order_cancel', { workspaceId, salesOrderId: o.id, ...(reason === '' ? {} : { reason }), idempotencyKey: newKey() });
              if (isErr(res.body)) return res.body;
              setCancelling(false);
              await load();
              await loadDetail(o.id);
              return null;
            }}
            onClose={() => setCancelling(false)}
            errorText={errorMessage}
          />
        )}
        {history !== null && (
          <div className="so-notes">
            <h3>{t('so.history.title')}</h3>
            <ol className="so-history">
              {history.map((e, i) => (
                <li key={`${e.event}-${i}`}>
                  <span className="so-dim t-num">{formatDate(bookDayOf(e.at))}</span>
                  <span>{t(`so.history.event.${HISTORY_EVENTS.has(e.event) ? e.event : 'other'}`)}</span>
                  {e.ref !== null && e.ref !== undefined && <span className="t-num">{e.ref}</span>}
                  {e.actor !== null && <span className="so-dim">{e.actor}</span>}
                  {e.reason !== null && e.reason !== undefined && <span className="so-dim">{e.reason}</span>}
                </li>
              ))}
            </ol>
          </div>
        )}
        {delivering && canWrite && canDeliver && (
          <DeliverDialog
            orderNumber={o.number}
            lines={detail.lines.filter((l) => l.outstandingQty > 0).map((l) => ({ id: l.id, name: lineName(l), openQty: l.outstandingQty }))}
            locations={activeLocations}
            onDeliver={(request) => deliver(o.id, request)}
            parcelFields={parcelPref === 'on'}
            onClose={() => setDelivering(false)}
            errorText={errorMessage}
            requiredMissing={() => missingRequired(noteDefs, noteValues)}
            extra={
              noteDefs.length > 0 ? (
                <div className="so-fields" role="group" aria-label={t('so.field.own')}>
                  {noteDefs.map((def) => (
                    <CustomFieldRow
                      key={def.fieldDefId}
                      def={def}
                      value={noteValues[def.key] ?? null}
                      locale={locale}
                      onChange={(value) => setNoteValues((cur) => ({ ...cur, [def.key]: value }))}
                    />
                  ))}
                </div>
              ) : undefined
            }
          />
        )}
      </div>
    );
  };

  // D235 W2 (US-D03.32, list-export): the listed orders, as the engine filters them, as a semicolon CSV.
  const exportList = async () => {
    if (workspaceId === null) return;
    const res = await client.call('sales_order_list', { workspaceId, ...(savedViewId === null ? {} : { savedViewId }), ...listFilters, format: 'csv' });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    const csv = (res.body as { csv?: unknown }).csv;
    if (typeof csv === 'string') downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'auftraege.csv');
  };

  const headerActions =
    tab === 'orders' ? (
      <>
        <IconButton icon="download" name={t('so.action.export')} context={t('so.tab.title')} onClick={() => void exportList()} />
        {accrualOn && (
          <IconButton icon="trend" name={t('so.accrual.title')} context={t('so.accrual.context')} onClick={() => setAccrualOpen(true)} />
        )}
        {canWrite && (
          <button type="button" className="btn btn--primary" onClick={openCreate}>
            {t('so.action.new')}
          </button>
        )}
      </>
    ) : undefined;

  const todoLine =
    todoPref === 'off' || loading || failed ? null : (
      <div className="so-todo" role="group" aria-label={t('so.todo.label')}>
        {TODO_KEYS.filter((k) => todoCounts[k] > 0).map((k) => (
          <button
            key={k}
            type="button"
            className="btn btn--ghost btn--sm so-todo-item"
            aria-pressed={todo === k}
            onClick={() => setTodo((cur) => (cur === k ? null : k))}
          >
            {t(`so.todo.${k}`)} <b className="t-num">{todoCounts[k]}</b>
          </button>
        ))}
      </div>
    );

  const notes = orders.flatMap((o) => o.deliveryNotes.map((n) => ({ ...n, order: o })));
  type NoteRow = (typeof notes)[number];
  const noteColumns: DataTableColumn<NoteRow>[] = [
    {
      key: 'status',
      header: t('so.field.status'),
      render: (n) => <Status kind={noteKind(n.status)} label={t(`dn.status.${noteStatusKey(n.status)}`)} />,
    },
    { key: 'number', header: t('so.field.number'), render: (n) => <span className="t-num">{n.number}</span> },
    { key: 'shippedOn', header: t('dn.field.shippedOn'), render: (n) => (n.shippedOn === null ? '' : formatDate(n.shippedOn)) },
    { key: 'order', header: t('dn.field.order'), render: (n) => <span className="t-num">{n.order.number}</span> },
    { key: 'contact', header: t('so.field.contact'), render: (n) => contactName(n.order.contactId) },
    {
      key: 'render',
      header: t('dn.action.render'),
      headerHidden: true,
      render: (n) =>
        canWrite && n.status === 'issued' ? (
          <IconButton
            icon="download"
            small
            name={t('dn.action.render')}
            context={n.number}
            onClick={() => void write('delivery_note_render', { deliveryNoteId: n.id, idempotencyKey: newKey() })}
          />
        ) : null,
    },
  ];

  return (
    <section className="so" aria-labelledby="so-title">
      <PageHead tab={tab} count={loading || failed ? undefined : tab === 'orders' ? visible.length : notes.length} actions={headerActions} />
      {accrualOpen && (
        <YearEndAccrualDialog workspaceId={workspaceId} currency="CHF" canDraft={can(CAP.post)} onClose={() => setAccrualOpen(false)} errorText={errorMessage} />
      )}

      {failed && <ErrorBanner message={t('so.error.transport')} onRetry={() => void load()} />}

      {!failed && tab === 'notes' && (
        <>
          {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
          {bulkOn && canWrite && pickedNotes.size > 0 && (
            <div className="so-bulk" role="toolbar" aria-label={t('so.bulk.label')}>
              <span className="so-dim t-num">{t('so.bulk.count', { n: String(pickedNotes.size) })}</span>
              <button type="button" className="btn btn--secondary" disabled={bulkRunning} onClick={() => void printNotes()}>
                {t('dn.action.renderMany')}
              </button>
              <IconButton icon="close" small name={t('so.bulk.clear')} context={t('so.notes.title')} onClick={() => setPickedNotes(new Set())} />
            </div>
          )}
          <DataTable
            columns={noteColumns}
            rows={notes}
            rowKey={(n) => n.id}
            {...(bulkOn && canWrite
              ? {
                  selection: {
                    isSelected: (n: NoteRow) => pickedNotes.has(n.id),
                    onToggle: (n: NoteRow) =>
                      setPickedNotes((cur) => {
                        const next = new Set(cur);
                        if (next.has(n.id)) next.delete(n.id);
                        else next.add(n.id);
                        return next;
                      }),
                    label: (n: NoteRow) => t('dn.select', { row: n.number }),
                    isDisabled: (n: NoteRow) => n.status !== 'issued',
                    allLabel: t('dn.selectAll'),
                  },
                }
              : {})}
            caption={t('so.notes.title')}
            loading={loading}
            skeletonRows={4}
            emptyState={<EmptyState title={t('dn.empty')} action={{ label: t('dn.action.openOrders'), to: TAB_ROUTES.orders }} />}
          />
        </>
      )}

      {!failed && tab === 'orders' && (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('so.search')}
            searchPlaceholder={t('so.search')}
            onClear={clearFilters}
            clearLabel={t('so.filter.clear')}
            facets={facets}
          >
            <span className="so-dates">
              <DateField value={fromDay} onChange={setFromDay} ariaLabel={t('so.filter.from')} max={toDay} />
              <DateField value={toDay} onChange={setToDay} ariaLabel={t('so.filter.to')} min={fromDay} />
              <DateField value={expectedBefore} onChange={setExpectedBefore} ariaLabel={t('so.filter.expectedBefore')} />
            </span>
            {views.length > 0 ? (
              <SavedViewPicker
                views={views}
                selected={savedViewId}
                label={t('so.savedView')}
                defaultOptionLabel={t('so.savedViewDefault')}
                personalGroupLabel={t('so.savedViewPersonal')}
                sharedGroupLabel={t('so.savedViewShared')}
                onSelect={setSavedViewId}
              />
            ) : null}
          </FilterBar>
          {todoLine}
          {bulkOn && canWrite && selected.size > 0 && (
            <div className="so-bulk" role="toolbar" aria-label={t('so.bulk.label')}>
              <span className="so-dim t-num">{t('so.bulk.count', { n: String(selected.size) })}</span>
              {BULK_ACTIONS.map((a) => (
                <button key={a} type="button" className="btn btn--secondary" disabled={bulkRunning} onClick={() => void runBulk(a)}>
                  {t(`so.bulk.${a}`)}
                </button>
              ))}
              <IconButton icon="close" small name={t('so.bulk.clear')} context={t('so.bulk.label')} onClick={() => setSelected(new Set())} />
            </div>
          )}
          {bulkOutcome !== null && (
            <ul className="so-bulk-outcome" aria-label={t('so.bulk.outcome')}>
              {bulkOutcome.map((r) => (
                <li key={r.orderId}>
                  <span className="t-num">{r.number}</span>
                  {r.ok ? <Status kind="success" label={t('so.bulk.done')} /> : <Status kind="warn" label={r.error === null ? t('so.bulk.refused') : errorMessage(r.error)} />}
                </li>
              ))}
            </ul>
          )}
          <DataTable
            columns={columns}
            rows={visible}
            rowKey={(o) => o.id}
            {...(bulkOn && canWrite
              ? {
                  selection: {
                    isSelected: (o: OrderRow) => selected.has(o.id),
                    onToggle: (o: OrderRow) =>
                      setSelected((cur) => {
                        const next = new Set(cur);
                        if (next.has(o.id)) next.delete(o.id);
                        else next.add(o.id);
                        return next;
                      }),
                    label: (o: OrderRow) => t('so.bulk.select', { row: o.number }),
                    allLabel: t('so.bulk.selectAll'),
                    onToggleAll: (next: boolean) => setSelected(next ? new Set(visible.map((o) => o.id)) : new Set()),
                  },
                }
              : {})}
            caption={t('so.tab.title')}
            loading={loading}
            skeletonRows={4}
            expand={{
              render: orderBody,
              label: (o) => t('so.rowOpen', { row: o.number }),
              openKey: openId,
              onOpenChange: openOrder,
            }}
            emptyState={
              onlyBackorders ? (
                // The filter hides every order: say so and offer the way back, never create (K-33).
                <EmptyState
                  title={t('so.emptyBackorders')}
                  hint={t('so.emptyBackordersHint')}
                  filtered={{ onClear: clearFilters, clearLabel: t('so.filter.clear') }}
                />
              ) : filtersOn ? (
                <EmptyState title={t('so.empty')} filtered={{ onClear: clearFilters, clearLabel: t('so.filter.clear') }} />
              ) : (
                <EmptyState
                  title={t('so.empty')}
                  hint={t('so.emptyHint')}
                  action={canWrite ? { label: t('so.action.new'), onClick: openCreate } : undefined}
                />
              )
            }
          />
        </>
      )}

      {creating && canWrite && (
        <DetailDrawer
          open
          onClose={() => setCreating(false)}
          title={editing === null ? t('so.action.new') : `${t('so.action.edit')} ${editing.number}`}
          closeLabel={t('so.drawer.close')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setCreating(false)}>
                {t('so.editor.discard')}
              </button>
              <button type="submit" form="so-create-form" className="btn btn--primary">
                {t('so.editor.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
          <form
            id="so-create-form"
            className="so-editor"
            aria-label={editing === null ? t('so.action.new') : t('so.action.edit')}
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <Field label={t('so.field.contact')}>
              <Select
                value={contactId}
                onChange={setContactId}
                disabled={editing !== null && !editing.draft}
                options={[
                  { value: '', label: t('so.field.contactPick') },
                  ...[...contacts.entries()].map(([id, name]) => ({ value: id, label: name })),
                ]}
                ariaLabel={t('so.field.contact')}
              />
            </Field>
            {/* D235 W1 (US-D03.21): the header, basics and delivery first; currency, terms, notes and texts under Mehr. */}
            <div className="so-editor-row">
              <Field label={t('so.field.customerReference')}>
                <input
                  type="text"
                  className="field"
                  maxLength={100}
                  value={header.customerReference}
                  onChange={(e) => setHeader({ ...header, customerReference: e.target.value })}
                />
              </Field>
              <Field label={t('so.field.expectedOn')} size="date">
                <DateField value={header.expectedOn} onChange={(v) => setHeader({ ...header, expectedOn: v })} ariaLabel={t('so.field.expectedOn')} />
              </Field>
            </div>
            <Field label={t('so.field.deliveryAddress')}>
              <textarea
                className="field"
                rows={2}
                maxLength={500}
                value={header.deliveryAddress}
                onChange={(e) => setHeader({ ...header, deliveryAddress: e.target.value })}
              />
            </Field>
            <details className="so-editor-more" open={header.currency !== 'CHF' || header.paymentTermsDays !== '' || header.notes !== '' || header.intro !== '' || header.outro !== '' ? true : undefined}>
              <summary>{t('so.editor.more')}</summary>
              <div className="so-editor-row">
                <Field label={t('so.field.currency')} size="short">
                  <Select
                    value={header.currency}
                    onChange={(v) => setHeader({ ...header, currency: v })}
                    disabled={editing !== null && !editing.draft}
                    options={(ORDER_CURRENCIES as readonly string[]).concat(ORDER_CURRENCIES.includes(header.currency as never) ? [] : [header.currency]).map((c) => ({ value: c, label: c }))}
                    ariaLabel={t('so.field.currency')}
                  />
                </Field>
                <Field label={t('so.field.paymentTerms')} size="short">
                  <input
                    type="number"
                    min="0"
                    max="365"
                    className="field t-num"
                    value={header.paymentTermsDays}
                    onChange={(e) => setHeader({ ...header, paymentTermsDays: e.target.value })}
                  />
                </Field>
              </div>
              <Field label={t('so.field.notes')}>
                <textarea className="field" rows={2} value={header.notes} onChange={(e) => setHeader({ ...header, notes: e.target.value })} />
              </Field>
              <Field label={t('so.field.intro')}>
                <textarea className="field" rows={2} value={header.intro} onChange={(e) => setHeader({ ...header, intro: e.target.value })} />
              </Field>
              <Field label={t('so.field.outro')}>
                <textarea className="field" rows={2} value={header.outro} onChange={(e) => setHeader({ ...header, outro: e.target.value })} />
              </Field>
            </details>
            <fieldset className="so-lines">
              <legend>{t('so.field.lines')}</legend>
              {lines.map((line, index) => (
                <div key={index} className="so-line-row">
                  <Select
                    ariaLabel={t('so.field.item')}
                    disabled={line.fixed === true}
                    value={line.ancillary === true ? CHARGE : line.itemId}
                    onChange={(value) => {
                      const next = lines.slice();
                      const was = next[index] as LineDraft;
                      if (value === CHARGE) {
                        // D235 W1 (US-D03.24): a charge line, its words prefilled, its VAT the goods'.
                        next[index] = { ...was, itemId: '', ancillary: true, taxCode: '', description: was.description === '' ? t('so.field.chargeText') : was.description };
                      } else {
                        const item = items.find((i) => i.id === value);
                        next[index] = { ...was, itemId: value, ancillary: false, taxCode: item?.defaultTaxCode ?? was.taxCode };
                      }
                      setLines(next);
                    }}
                    options={[
                      { value: '', label: t('so.field.freeText') },
                      { value: CHARGE, label: t('so.field.charge') },
                      ...items.map((i) => ({ value: i.id, label: i.name })),
                    ]}
                  />
                  {line.itemId === '' && (
                    <input
                      type="text"
                      className="field so-line-desc"
                      disabled={line.fixed === true}
                      aria-label={t('so.field.lineDesc')}
                      placeholder={t('so.field.lineDesc')}
                      value={line.description}
                      onChange={(e) => {
                        const next = lines.slice();
                        next[index] = { ...next[index], description: e.target.value };
                        setLines(next);
                      }}
                    />
                  )}
                  <input
                    type="number"
                    min="1"
                    className="field so-line-qty t-num"
                    aria-label={t('so.field.qty')}
                    value={line.qty}
                    onChange={(e) => {
                      const next = lines.slice();
                      next[index] = { ...next[index], qty: e.target.value };
                      setLines(next);
                    }}
                  />
                  {line.itemId === '' && (
                    <input
                      type="text"
                      inputMode="decimal"
                      className="field so-line-price t-num"
                      disabled={line.fixed === true}
                      aria-label={t('so.field.price')}
                      placeholder="1'500.00"
                      value={line.price}
                      onChange={(e) => {
                        const next = lines.slice();
                        next[index] = { ...next[index], price: e.target.value };
                        setLines(next);
                      }}
                    />
                  )}
                  {line.ancillary !== true && (
                  <TaxCodePicker
                    ariaLabel={t('so.field.lineTax')}
                    codes={codes}
                    direction="sales"
                    value={line.taxCode}
                    disabled={line.fixed === true}
                    invalidCode={writeError?.error === 'needs_tax_code' && (writeError as { position?: unknown }).position === index + 1}
                    onChange={(code) => {
                      const next = lines.slice();
                      next[index] = { ...next[index], taxCode: code };
                      setLines(next);
                    }}
                  />
                  )}
                  {lines.length > 1 && line.fixed !== true && (
                    <IconButton
                      icon="remove"
                      small
                      name={t('so.action.removeLine')}
                      context={String(index + 1)}
                      onClick={() => setLines(lines.filter((_, i) => i !== index))}
                    />
                  )}
                </div>
              ))}
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setLines([...lines, { ...EMPTY_LINE }])}>
                {t('so.action.addLine')}
              </button>
            </fieldset>
          </form>
        </DetailDrawer>
      )}
    </section>
  );
}
export default SalesOrders;
