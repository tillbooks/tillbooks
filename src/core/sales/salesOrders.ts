/**
 * D03, sales orders: the order -> delivery -> invoice fulfilment bridge (spec §4). This file owns the
 * order lifecycle (create, from_quote, confirm, cancel), the invoice hand-off, and the read models;
 * `deliveryNotes.ts` owns the delivery-note verbs and shares the helpers exported here.
 *
 * THE MONEY-PATH DISCIPLINE, stated where it is enforced:
 *  - D03 OPENS NO POSTING PATH (§H-LEDGER, P3). `salesOrderInvoice` delegates to A10 `createDocument`
 *    (type `invoice`, a DRAFT that posts nothing); A11 -> A02 own the only journal entry, at issue.
 *    D03 mints no `postEntry`, stores no total, and computes no VAT.
 *  - NO DOUBLE-BILLING. Each invoiced portion is one `so_line_invoice` row; the engine pre-checks
 *    `Σ qty` per line against `delivered_qty` BEFORE any write, so an over-invoice writes ZERO rows,
 *    and the write's idempotency key plus the `UNIQUE(so_line_id, invoice_line_id)` index make a
 *    replay a no-op. `invoiced_qty` can never exceed `delivered_qty`, which can never exceed `qty`.
 *  - §H-TENANT. Every read scopes to `ctx.workspaceId`; a foreign order/contact/item id resolves to
 *    nothing, so a cross-tenant caller can neither read, mutate, nor invoice another book's order.
 *  - §H-VAT-TRACE. Each line's `tax_code` is resolved ONCE at create (D00 default, P6) and frozen;
 *    it travels unchanged into the A11 invoice line, where A05 resolves the amount at issue.
 *
 * THE TX-ATOMICITY DISCIPLINE (the C02 bug this must not reintroduce): `ctx.store.tx` and
 * `rememberIdempotent` roll back ONLY on a throw. A `run` callback that writes and then RETURNS a P9
 * err commits the partial write while reporting failure. So every refusable condition (wrong state,
 * over-invoice, over-delivery, insufficient stock, no lines) is pre-checked as a pure READ before any
 * write and returns its err directly; the only in-transaction failure (a D01 stock refusal under a
 * race) THROWS to force the rollback and is translated to an err outside the transaction.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createDocument, markConverted, planConversion, readConvertSource, alreadyConvertedNow, ConversionAbort, passWarnings } from './document.js';
import type { ConvertSource } from './document.js';
import type { DocumentLineInput } from './document.js';
import { documentCurrencyFor, contactDocumentGuard } from './contact.js';
// D00 S1: the one line filler replaced D03's own order filler (legacy mode is that code, moved unchanged).
import { fillLines, anyLineFills } from './lineFill.js';
import type { FilledLine, LineFillInput, LineFillScope } from './lineFill.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { findItem, itemOnHand } from '../stock/shared.js';
import { applySavedView } from '../customization/views.js';
import { SO_STATUSES, soCanTransition } from './salesOrderEnums.js';
// D235 W0 (US-D03.9): the one chokepoint that derives what an order line has billed.
import { deriveStatus, issuedQty, refreshOrderLines } from './orderInvoiceLink.js';
// D235 W0 (US-D03.11): the one VAT-code chokepoint shared with A12 and B04.
import { bearsNoVat } from '../vat/saldoGenerations.js';
import { needsTaxCode } from '../vat/needsTaxCode.js';
// D235 W0 (US-D03.12): the Leistungsdatum an invoice line from an order states.
import { planSupplyDates } from './orderSupplyDates.js';
import type { PlannedLine } from './orderSupplyDates.js';
import { salesLineTotals } from './invoice.js';
// D235 W0 (US-D03.13): the invoice note in the customer's language.
import { customerLocale, orderInvoiceNote } from './orderTexts.js';
import type { SoStatus } from './salesOrderEnums.js';
import { isPaymentTermsDays } from '../setup/paymentTerms.js';
import { getSetting } from '../settings/index.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { ITEM_COSTS_CAPABILITY } from './itemStats.js';
import { billableCeiling, invoicingPolicy, orderChargeParts, ruleChargeParts, SHIPPING_BILLED_ON_SETTING } from './orderInvoiceLink.js';
import { bookToday } from '../time/day.js';

// D235 re-critic MAJOR 1: the charge plan lives with the issue guard that recomputes it (one function, never two).
export { SHIPPING_BILLED_ON_SETTING };
export type { ChargePart } from './orderInvoiceLink.js';

// --- Row types ---------------------------------------------------------------------------------

export interface SalesOrderRow {
  id: string;
  workspace_id: string;
  number: string;
  contact_id: string | null;
  quote_id: string | null;
  status: SoStatus;
  currency: string;
  fx_rate: string | null;
  order_date: string;
  expected_on: string | null;
  notes: string | null;
  actor: string | null;
  /** D164: the document-level Leistungsdatum carried from the quote; null when none was stated. */
  supply_date?: string | null;
  /** D235 W1 (US-D03.18, US-D03.21): the order's own header, NULL when it names none. */
  customer_reference?: string | null;
  delivery_address?: string | null;
  payment_terms_days?: number | null;
  intro?: string | null;
  outro?: string | null;
  /** D235 W1 (US-D03.20): who struck the open remainder, when and why. */
  closed_reason?: string | null;
  closed_at?: string | null;
  closed_by?: string | null;
  /** D235 W1 (US-D03.23): who confirmed and who cancelled, when, and why it was cancelled. */
  confirmed_at?: string | null;
  confirmed_by?: string | null;
  cancel_reason?: string | null;
  cancelled_at?: string | null;
  cancelled_by?: string | null;
  /** D235 W2 (US-D03.30): the Auftragsbestätigung filed last and when and to whom it was last mailed. */
  confirmation_file_id?: string | null;
  confirmation_hash?: string | null;
  confirmation_sent_at?: string | null;
  confirmation_sent_to?: string | null;
  /** D235 W4 (US-D03.28): the order's own ship policy; NULL is the workspace setting. */
  ship_policy?: string | null;
  /** D235 W4 (US-D03.35): the hold flag, and who, when and why it was put on hold and released. */
  on_hold?: number;
  hold_reason?: string | null;
  hold_at?: string | null;
  hold_by?: string | null;
  release_reason?: string | null;
  release_at?: string | null;
  release_by?: string | null;
  created_at: string;
}

export interface SoLineRow {
  id: string;
  workspace_id: string;
  sales_order_id: string;
  item_id: string | null;
  description: string | null;
  qty: number;
  unit_price_rappen: number;
  unit_price_base_rappen: number | null;
  fx_rate: string | null;
  tax_code: string | null;
  delivered_qty: number;
  backorder_qty: number;
  invoiced_qty: number;
  sort: number;
  /** D164: the line's own stated Leistungsdatum, carried from the quote line. */
  supply_date?: string | null;
  /** D232 S3a: the end of the line's service period, carried from the quote line (NULL: a single date). */
  supply_period_end?: string | null;
  /** D235 W1 (US-D03.20): the quantity struck off by closing the remainder (thousandths). */
  closed_qty?: number;
  /** D235 W1 (US-D03.24, ord-shipping): 1 for a shipping or packing charge whose VAT follows its goods. */
  ancillary?: number;
  created_at: string;
}

export interface SoLineInput extends LineFillInput {
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor?: number;
  taxCode?: string | null;
  /** D164: carried from a quote line (sales_order_from_quote); not part of the create verb's schema. */
  supplyDate?: string | null;
  /** C02 S5.3: the quote position this line came from (sales_order_from_quote only; not in the schema). */
  sourceLinePosition?: number | null;
  /** D232 S3a: the service period end of the quote line (sales_order_from_quote only; not in the schema). */
  supplyPeriodEnd?: string | null;
  /** D235 W1 (US-D03.24, ord-shipping): a shipping or packing charge; its VAT code follows the goods it goes with. */
  ancillary?: boolean;
}

export interface CreateSalesOrderInput {
  contactId?: string | null;
  lines?: SoLineInput[];
  currency?: string;
  /** D164: carried from the quote's document-level date; not part of the create verb's schema. */
  supplyDate?: string | null;
  quoteId?: string | null;
  expectedOn?: string | null;
  notes?: string | null;
  actor?: string | null;
  idempotencyKey?: string;
  /** D235 W1 (US-D03.18, US-D03.21): the header an order carries to its Lieferschein and invoice. */
  customerReference?: string | null;
  deliveryAddress?: string | null;
  paymentTermsDays?: number | null;
  intro?: string | null;
  outro?: string | null;
}

/** D235 W1 (US-D03.24): a charge line (shipping, packing), from a resolved input or a stored row. */
function chargeLine(l: { ancillary?: boolean | number | undefined }): boolean {
  return l.ancillary === true || l.ancillary === 1;
}

/** Stands in for a charge line's code in the `needs_tax_code` check only; never stored, never invoiced. */
const CHARGE_CODE_PLACEHOLDER = 'follows_goods';


/** The order header fields a create or an update may set, with their column and longest length. */
const HEADER_TEXT: readonly { field: 'customerReference' | 'deliveryAddress' | 'intro' | 'outro' | 'notes'; column: string; max: number }[] = [
  { field: 'customerReference', column: 'customer_reference', max: 100 },
  { field: 'deliveryAddress', column: 'delivery_address', max: 500 },
  { field: 'intro', column: 'intro', max: 20000 },
  { field: 'outro', column: 'outro', max: 20000 },
  { field: 'notes', column: 'notes', max: 2000 },
];

/**
 * D235 W1 (US-D03.18, US-D03.21): validate the header fields a call names and answer the columns to write. An
 * absent field is left alone, `null` (or an empty text) clears it. A text over its length, a Zahlungsfrist outside
 * 0 to 365 days or a Liefertermin that is not a calendar day answers `invalid_input` naming the field.
 */
export function headerColumns(input: Record<string, unknown>): Result | { columns: Record<string, string | number | null> } {
  const columns: Record<string, string | number | null> = {};
  for (const h of HEADER_TEXT) {
    const v = input[h.field];
    if (v === undefined) continue;
    if (v === null) {
      columns[h.column] = null;
      continue;
    }
    if (typeof v !== 'string') return err('invalid_input', { field: h.field, reason: 'a text' });
    const text = h.field === 'customerReference' ? v.trim() : v;
    if (text.length > h.max) return err('invalid_input', { field: h.field, maxLength: h.max });
    columns[h.column] = text.trim() === '' ? null : text;
  }
  if (input.paymentTermsDays !== undefined) {
    if (input.paymentTermsDays !== null && !isPaymentTermsDays(input.paymentTermsDays)) {
      return err('invalid_input', { field: 'paymentTermsDays', reason: 'whole days from 0 to 365' });
    }
    columns.payment_terms_days = input.paymentTermsDays as number | null;
  }
  if (input.expectedOn !== undefined) {
    const day = input.expectedOn;
    if (day !== null && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !isValidRateDate(day))) {
      return err('invalid_input', { field: 'expectedOn', reason: 'an ISO day, YYYY-MM-DD' });
    }
    columns.expected_on = day as string | null;
  }
  // D235 W4 (US-D03.28, ful-ship-policy): the order's own ship policy over `delivery_notes.ship_policy`; null is the
  // workspace setting.
  if (input.shipPolicy !== undefined) {
    if (input.shipPolicy !== null && input.shipPolicy !== 'partial' && input.shipPolicy !== 'complete') {
      return err('invalid_input', { field: 'shipPolicy', reason: 'partial, complete or null' });
    }
    columns.ship_policy = input.shipPolicy as string | null;
  }
  return { columns };
}

// --- Shared helpers (also consumed by deliveryNotes.ts) ----------------------------------------

const NUMBER_PREFIX: Readonly<Record<'sales_order' | 'delivery_note', string>> = {
  sales_order: 'AU',
  delivery_note: 'LS',
};

/**
 * D03's "today": the book's day (`time.zone`, the chokepoint in `src/core/time/day.ts`). Orders, Lieferscheine, their
 * stock movements and the year-end accrual date on it with the whole engine (engine-book-day, 12.12.2026); `UTC`
 * keeps develop's UTC day. An act that already read the clock cuts its day from that instant (`bookToday(ctx, at)`).
 */
export function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

/**
 * Consume the next gap-free number for a kind/year, the A10 `document_number_seq` shape. Runs inside
 * the caller's transaction, so a rolled-back create leaves the counter untouched: the number is spent
 * only on a committed create.
 */
export function nextNumber(ctx: WorkspaceContext, kind: 'sales_order' | 'delivery_note', year: string): string {
  const row = ctx.store.db
    .prepare('SELECT next_value FROM d03_number_seq WHERE workspace_id = ? AND kind = ? AND year = ?')
    .get(ctx.workspaceId, kind, year) as { next_value: number } | undefined;
  const value = row?.next_value ?? 1;
  if (row === undefined) {
    ctx.store.db
      .prepare('INSERT INTO d03_number_seq (workspace_id, kind, year, next_value) VALUES (?, ?, ?, ?)')
      .run(ctx.workspaceId, kind, year, value + 1);
  } else {
    ctx.store.db
      .prepare('UPDATE d03_number_seq SET next_value = ? WHERE workspace_id = ? AND kind = ? AND year = ?')
      .run(value + 1, ctx.workspaceId, kind, year);
  }
  return `${NUMBER_PREFIX[kind]}-${year}-${String(value).padStart(4, '0')}`;
}

/** Write validated header columns onto one order (within the caller's transaction). */
function writeHeader(ctx: WorkspaceContext, orderId: string, columns: Record<string, string | number | null>): void {
  const names = Object.keys(columns);
  if (names.length === 0) return;
  ctx.store.db
    .prepare(`UPDATE sales_order SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
    .run(...names.map((n) => columns[n] ?? null), ctx.workspaceId, orderId);
}

/** The order row, scoped to this workspace (§H-TENANT), or undefined when it is not this tenant's. */
export function readOrder(ctx: WorkspaceContext, id: unknown): SalesOrderRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM sales_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as SalesOrderRow | undefined;
}

/** The order's lines in display order. */
export function readLines(ctx: WorkspaceContext, orderId: string): SoLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort, rowid')
    .all(ctx.workspaceId, orderId) as SoLineRow[];
}

/** Is this line stock-tracked? A free-text line (no item) or a non-stock item is a service line. */
export function lineIsStockTracked(ctx: WorkspaceContext, line: SoLineRow): boolean {
  if (typeof line.item_id !== 'string' || line.item_id.length === 0) return false;
  const item = findItem(ctx, line.item_id);
  return item !== undefined && item.track_stock === 1;
}

/** The single status derivation (Pattern P7), owned by the invoice chokepoint (`orderInvoiceLink.ts`). */
export { deriveStatus };

/** A COMMANDED terminal state: the quantity-derived status must never move it. `deriveStatus` cannot emit
 * `cancelled`, so a cancelled order that still carried a draft note would otherwise be silently resurrected to
 * `delivered` the moment that note issued. `invoiced` is no longer terminal here (D235 W0, US-D03.9): it means
 * an ISSUED invoice and falls back to the delivery status when that quantity is released. */
const TERMINAL_SO_STATUSES: ReadonlySet<SoStatus> = new Set(['cancelled']);

/**
 * Write the derived status onto the order row (within the caller's transaction) and return it. A NO-OP on
 * a cancelled order: a derived status never overrides a commanded terminal state, so a stray issue can never
 * un-cancel it. `invoiced` is read through the chokepoint: only issued invoices count.
 */
export function applyDerivedStatus(ctx: WorkspaceContext, orderId: string): SoStatus {
  const order = readOrder(ctx, orderId);
  if (order !== undefined && TERMINAL_SO_STATUSES.has(order.status)) return order.status;
  const status = deriveStatus(readLines(ctx, orderId), (l) => issuedQty(ctx, l.id));
  ctx.store.db
    .prepare('UPDATE sales_order SET status = ? WHERE workspace_id = ? AND id = ?')
    .run(status, ctx.workspaceId, orderId);
  return status;
}

function mapLine(l: SoLineRow) {
  return {
    id: l.id,
    itemId: l.item_id,
    description: l.description,
    qty: l.qty,
    unitPriceMinor: l.unit_price_rappen,
    unitPriceBaseMinor: l.unit_price_base_rappen,
    fxRate: l.fx_rate,
    taxCode: l.tax_code,
    deliveredQty: l.delivered_qty,
    backorderQty: l.backorder_qty,
    invoicedQty: l.invoiced_qty,
    outstandingQty: l.qty - l.delivered_qty,
    closedQty: l.closed_qty ?? 0,
    ancillary: l.ancillary === 1,
    sort: l.sort,
  };
}

function mapOrder(o: SalesOrderRow) {
  return {
    id: o.id,
    number: o.number,
    contactId: o.contact_id,
    quoteId: o.quote_id,
    status: o.status,
    currency: o.currency,
    fxRate: o.fx_rate,
    orderDate: o.order_date,
    expectedOn: o.expected_on,
    notes: o.notes,
    customerReference: o.customer_reference ?? null,
    deliveryAddress: o.delivery_address ?? null,
    paymentTermsDays: o.payment_terms_days ?? null,
    intro: o.intro ?? null,
    outro: o.outro ?? null,
    closed: o.closed_at == null ? null : { reason: o.closed_reason ?? null, at: o.closed_at, by: o.closed_by ?? null },
    cancelled: o.cancelled_at == null ? null : { reason: o.cancel_reason ?? null, at: o.cancelled_at, by: o.cancelled_by ?? null },
    // D235 W2 (US-D03.30): the Auftragsbestätigung filed last, and its last send.
    confirmationFileId: o.confirmation_file_id ?? null,
    confirmationSent: o.confirmation_sent_at == null ? null : { at: o.confirmation_sent_at, to: o.confirmation_sent_to ?? null },
    // D235 W4 (US-D03.28): the order's own ship policy, null for the workspace setting.
    shipPolicy: o.ship_policy ?? null,
    // D235 W4 (US-D03.35): the hold, with who, when and why.
    onHold: o.on_hold === 1,
    hold: o.hold_at == null ? null : { reason: o.hold_reason ?? null, at: o.hold_at, by: o.hold_by ?? null },
    released: o.release_at == null ? null : { reason: o.release_reason ?? null, at: o.release_at, by: o.release_by ?? null },
  };
}

/** D235 W1 (US-D03.22, ord-totals): the order's totals exactly as one invoice of all of it would post. */
export function orderTotalsOf(ctx: WorkspaceContext, order: SalesOrderRow, lines: readonly SoLineRow[], readDay: string = today(ctx)) {
  // A line without a Leistungsdatum is taxed at D03's day of this read (one read for every line); a verb that answers
  // its view hands its own act day (critic r1 sweep on sales-book-day).
  const day = (l: SoLineRow) => l.supply_date ?? order.supply_date ?? readDay;
  const goods = lines.filter((l) => !chargeLine(l));
  const charges = goods.length === 0 ? [] : orderChargeParts(ctx, lines);
  const firstDay = goods[0] !== undefined ? day(goods[0]) : readDay;
  return salesLineTotals(ctx, [
    ...goods.map((l) => ({ itemId: l.item_id, netMinor: Math.round((l.qty * l.unit_price_rappen) / 1000), taxCode: l.tax_code, supplyDate: day(l) })),
    ...charges.map((c) => ({ itemId: c.line.item_id, netMinor: Math.round((c.qty * (c.unitPriceMinor ?? c.line.unit_price_rappen)) / 1000), taxCode: c.taxCode, supplyDate: firstDay })),
  ]);
}

/**
 * D235 W1 (US-D03.22, ord-paid, ret-total): whether the order's ISSUED invoices are paid (A14 derives the
 * document's `partially_paid` and `settled`), and what they bill after issued credit notes. Absent while no
 * invoice is issued: never "bezahlt" for nothing.
 */
function orderMoneyOf(ctx: WorkspaceContext, docs: readonly { id: string; type: string; status: string; total_minor: number }[]) {
  const invoices = docs.filter((d) => d.type === 'invoice' && d.status !== 'draft' && d.status !== 'cancelled');
  if (invoices.length === 0) return {};
  const settled = invoices.filter((d) => d.status === 'settled').length;
  const partly = invoices.some((d) => d.status === 'partially_paid');
  const paymentStatus = settled === invoices.length ? 'paid' : settled > 0 || partly ? 'partly_paid' : 'open';
  const invoicedTotalMinor = invoices.reduce((n, d) => n + d.total_minor, 0);
  const ids = invoices.map((d) => d.id);
  const credited = (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(total_minor), 0) AS n FROM document
          WHERE workspace_id = ? AND type = 'credit_note' AND status NOT IN ('draft', 'cancelled')
            AND credited_document_id IN (${ids.map(() => '?').join(', ')})`,
      )
      .get(ctx.workspaceId, ...ids) as { n: number }
  ).n;
  return { paymentStatus, invoicedTotalMinor, creditedMinor: credited, currentTotalMinor: invoicedTotalMinor - credited };
}

/** The full order read model: the order, its lines, its delivery notes, and its invoice links. */
export function orderView(ctx: WorkspaceContext, id: string, day: string = today(ctx)): Result {
  const order = readOrder(ctx, id);
  if (order === undefined) return err('not_found', { salesOrderId: id });
  const policy = invoicingPolicy(ctx);
  const notes = ctx.store.db
    .prepare('SELECT id, number, location_id, status, issued_at, shipped_on, artifact_document_id FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, id) as {
    id: string;
    number: string;
    location_id: string | null;
    status: string;
    issued_at: string | null;
    shipped_on: string | null;
    artifact_document_id: string | null;
  }[];
  const invoiceLinks = ctx.store.db
    .prepare('SELECT DISTINCT invoice_id FROM so_line_invoice WHERE workspace_id = ? AND so_line_id IN (SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ?)')
    .all(ctx.workspaceId, ctx.workspaceId, id) as { invoice_id: string }[];
  // D235 W1 (US-D03.18, use-origin): the documents the order's lines are linked to, with number, status and total.
  const linked = ctx.store.db
    .prepare(
      `SELECT d.id, d.type, d.number, d.status, d.total_minor, d.created_at FROM document d
        WHERE d.workspace_id = ? AND d.id IN (SELECT DISTINCT l.invoice_id FROM so_line_invoice l
              JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
             WHERE l.workspace_id = ? AND sl.sales_order_id = ?)
        ORDER BY d.created_at, d.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, id) as { id: string; type: string; number: string | null; status: string; total_minor: number }[];
  // A credit note linked to the order's lines counts against the invoice it credits, not as a document of its own.
  return ok({
    salesOrder: mapOrder(order),
    // D235 W1 (US-D03.26): each line's billable open quantity through the one ceiling, so no reader re-derives it.
    lines: readLines(ctx, id).map((l) => ({ ...mapLine(l), billableQty: Math.max(0, billableCeiling(policy, l) - l.invoiced_qty) })),
    deliveryNotes: notes.map((n) => ({
      id: n.id,
      number: n.number,
      locationId: n.location_id,
      status: n.status,
      issuedAt: n.issued_at,
      shippedOn: n.shipped_on ?? n.issued_at,
      artifactDocumentId: n.artifact_document_id,
    })),
    invoiceIds: invoiceLinks.map((r) => r.invoice_id),
    invoices: linked.map((d) => ({ id: d.id, type: d.type, number: d.number, status: d.status, totalMinor: d.total_minor })),
    totals: orderTotalsOf(ctx, order, readLines(ctx, id), day),
    ...orderMoneyOf(ctx, linked),
  });
}

// --- Line resolution (create) ------------------------------------------------------------------

/**
 * Resolve each line's price and tax code EXACTLY ONCE and snapshot them as literals (P6/P2), through the one
 * filler (`lineFill.ts`). Legacy mode (no `fillFromItem`) is D03's own former filler, unchanged: a positive
 * integer quantity (`invalid_qty`), a named item that does not exist is `unknown_item` (US-D03.1), a
 * stock-tracked line ships in whole units, an explicit `unitPriceMinor` wins, else the item line is priced
 * through D00's resolver at today and a free-text line without a price is refused; the tax code is the
 * explicit one, else the item's A05 default, else null. The one difference: a resolved price in another
 * currency than the order's is refused (`currency_mismatch`). `fillFromItem: true` is US-D00.7's fill.
 */
function resolveLines(ctx: WorkspaceContext, lines: SoLineInput[], scope: Omit<LineFillScope, 'verb'>): Result {
  const res = fillLines(ctx, lines, { verb: 'sales_order', ...scope });
  if (!res.ok) return res;
  return ok({ lines: (res as unknown as { lines: FilledLine[] }).lines });
}

// --- Verbs -------------------------------------------------------------------------------------

/**
 * US-D03.1: draft a sales order with resolved, frozen lines. Posts nothing. A EUR order snapshots the
 * CHF/txn `fx_rate` for the §H-FX trace when a rate is on record (never a refusal at order time: A11
 * resolves the authoritative conversion at issue). An order with zero lines is a legal draft; `confirm`
 * is what refuses an empty order.
 */
export function createSalesOrder(ctx: WorkspaceContext, input: CreateSalesOrderInput): Result {
  const contactId = input.contactId ?? null;
  if (contactId !== null) {
    const c = ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, contactId) as { id: string } | undefined;
    if (c === undefined) return err('invalid_reference', { field: 'contactId', contactId });
    // K2 integration critic 23.11.2026 (probes P2/P4): an order on a merged tombstone could never be
    // invoiced (createDocument refuses the tombstone) nor follow a later merge (already_merged). It is
    // refused here naming the survivor, the same answer createDocument gives. salesOrderFromQuote
    // writes its order through this function, so the conversion is held by the same guard.
    const guard = contactDocumentGuard(ctx, contactId, undefined);
    if (guard !== null && 'ok' in guard && guard.ok === false && guard.error === 'contact_merged') return guard;
  }
  // D235 W1 (US-D03.21): the header fields are validated before anything else is resolved.
  const header = headerColumns(input as unknown as Record<string, unknown>);
  if ('ok' in header) return header;
  // US-C00.10 (K2): an unnamed order currency is the contact's under contacts.document_currency = contact.
  const currency = input.currency ?? documentCurrencyFor(ctx, contactId);
  // D235 W1 (US-D03.21, ord-currency): a currency the Studio picker or an agent names is a three-letter code.
  if (!/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency', reason: 'an ISO 4217 code' });
  if (anyLineFills(input.lines) && typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_create');
    if (replay !== undefined) return replay;
  }
  // ONE read of the order's day (critic r2 on the recurring book's day), used for its price day, its FX rate, its
  // number year, its `order_date` and the `needs_tax_code` day, so the order is priced on the day it is dated. The day
  // is the book's day (engine-book-day), the same calendar as the quote it may come from and the stock it moves.
  // The row's `created_at` is the same instant (critic r1 sweep), so its book day is the order date.
  const createdAt = ctx.clock.now();
  const orderDate = bookToday(ctx, createdAt);
  const resolvedLines = resolveLines(ctx, input.lines ?? [], {
    legacyContactId: contactId,
    contactId,
    currency,
    supplyDate: input.supplyDate ?? null,
    documentDate: orderDate,
  });
  if (!resolvedLines.ok) return resolvedLines;
  // C02 S5.3: the D00 filler answers one line per input line, in order; the quote position a converted
  // line came from is the input's own (only `salesOrderFromQuote` sets it), re-attached by index. D232
  // S3a's service period end is re-attached the same way when the filler answered without it.
  const inputLines = input.lines ?? [];
  const lines = (resolvedLines as unknown as {
    lines: { itemId: string | null; description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null; supplyDate: string | null; supplyPeriodEnd?: string | null }[];
  }).lines.map((line, index) => ({
    ...line,
    sourceLinePosition: inputLines[index]?.sourceLinePosition ?? null,
    supplyPeriodEnd: line.supplyPeriodEnd ?? inputLines[index]?.supplyPeriodEnd ?? null,
    // D235 W1 (US-D03.24): a charge line stores no code of its own; the invoice gives it its goods' codes.
    ...(inputLines[index]?.ancillary === true ? { ancillary: true, taxCode: null } : {}),
  }));
  // D235 W0 (US-D03.11): in a VAT-registered book every line carries a code (the item's default was filled
  // above when the line named none); a free-text line without one would bill 0 %. A charge line is exempt from
  // this check by position (its code follows its goods at the invoice), so the positions stay the caller's.
  const missingCode = needsTaxCode(ctx, lines.map((l) => (chargeLine(l) ? { taxCode: CHARGE_CODE_PLACEHOLDER } : l)), input.quoteId != null ? { quoteId: input.quoteId } : {}, orderDate);
  if (missingCode) return missingCode;

  // §H-FX trace: snapshot the CHF/txn rate ONCE when foreign and a rate is on record. A missing rate
  // is not a refusal here (unlike a posting), because D03 posts nothing: it stores what it knows.
  let fxRate: string | null = null;
  if (currency !== baseCurrencyOf(ctx)) {
    const r = resolveFxRate(ctx, { currency, date: orderDate });
    if (r.ok) fxRate = (r as unknown as { resolved: { rate: string } }).resolved.rate;
  }

  const run = (): Result => {
    const year = orderDate.slice(0, 4);
    const id = ctx.ids.next('so');
    const number = nextNumber(ctx, 'sales_order', year);
    const at = createdAt;
    ctx.store.db
      .prepare(
        `INSERT INTO sales_order
           (id, workspace_id, number, contact_id, quote_id, status, currency, fx_rate, order_date, expected_on, notes, actor, supply_date, created_at)
         VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        number,
        contactId,
        input.quoteId ?? null,
        currency,
        fxRate,
        orderDate,
        input.expectedOn ?? null,
        input.notes ?? null,
        input.actor ?? ctx.actor,
        input.supplyDate ?? null,
        at,
      );
    writeHeader(ctx, id, header.columns);
    const insert = ctx.store.db.prepare(
      `INSERT INTO so_line
         (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, unit_price_base_rappen, fx_rate, tax_code, delivered_qty, backorder_qty, invoiced_qty, sort, supply_date, source_line_position, supply_period_end, created_at, ancillary)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?)`,
    );
    lines.forEach((line, index) => {
      insert.run(
        ctx.ids.next('soline'),
        ctx.workspaceId,
        id,
        line.itemId,
        line.description,
        line.quantityMilli,
        line.unitPriceMinor,
        fxRate,
        line.taxCode,
        index + 1,
        line.supplyDate,
        line.sourceLinePosition,
        line.supplyPeriodEnd,
        at,
        chargeLine(line) ? 1 : 0,
      );
    });
    return orderView(ctx, id, orderDate);
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'sales_order_create', run);
  }
  return ctx.store.tx(run);
}

/**
 * US-D03.1: raise an order from an accepted C02 quote, through A10's ONE conversion plan (C02 S5.1 to
 * S5.3), so this path and `convertDocument` can never disagree:
 *  - the lines are the chokepoint's (`convertLineSet`): every required line plus the picked options,
 *    or the listed `positions`, each copied by `copyLine(row, 'convert')` with its source position;
 *  - the quote flips `accepted -> converted` in the SAME transaction that writes the order (S5.2 (a)),
 *    so the drawer stops offering Rechnung and Auftrag and `quotes_convert` refuses;
 *  - a quote that already has a target of any kind refuses `already_converted` naming it, unless this
 *    is the same conversion (a sales order of the same positions), which returns the FIRST order.
 * A quote that is neither accepted nor converted keeps its historic `quote_not_accepted`.
 */
export function salesOrderFromQuote(
  ctx: WorkspaceContext,
  input: { quoteId?: string; positions?: number[]; idempotencyKey?: string },
): Result {
  if (typeof input.quoteId !== 'string' || input.quoteId.length === 0) {
    return err('invalid_input', { field: 'quoteId' });
  }
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  // A completed conversion replays before any state guard (§H-IDEMPOTENT), so a retry returns the
  // first order rather than an `already_converted` on a state it already produced.
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'sales_order_from_quote');
    if (replay !== undefined) return replay;
  }

  const quote = readConvertSource(ctx, input.quoteId);
  if (quote === undefined) return err('not_found', { documentId: input.quoteId });
  if (quote.type !== 'quote') return err('not_a_quote', { quoteId: input.quoteId, type: quote.type });

  const quoteId = input.quoteId;

  // The plan, the order and the quote's flip run in ONE transaction (S5.2 (a); critic, 23.11.2026: a
  // plan read before it could be stale by the time the order was written). Every refusal throws out of
  // it, so nothing is written and nothing is memoised.
  const run = (): Result => {
    const fresh = readConvertSource(ctx, quoteId) as ConvertSource;
    const plan = planConversion(ctx, fresh, 'sales_order', 'accepted', input.positions, () =>
      err('quote_not_accepted', { quoteId, status: fresh.status }),
    );
    if (plan.action === 'refuse') throw new ConversionAbort(plan.result);
    if (plan.action === 'replay') return orderView(ctx, plan.target.id);

    const lines: SoLineInput[] = plan.lines.map((l) => ({
      itemId: l.itemId ?? null,
      description: l.description ?? null,
      quantityMilli: l.quantityMilli ?? 1000,
      unitPriceMinor: l.unitPriceMinor,
      // D235 W0 (US-D03.11): a quote line without a code passes NO code, so an item line takes the item's
      // default (an explicit null used to skip it and bill 0 %).
      ...(l.taxCode != null && l.taxCode !== '' ? { taxCode: l.taxCode } : {}),
      // D164: a clone keeps the line's own Leistungsdatum ...
      supplyDate: l.supplyDate ?? null,
      sourceLinePosition: l.sourceLinePosition ?? null,
      // D232 S3a: ... and its service period end.
      supplyPeriodEnd: l.supplyPeriodEnd ?? null,
    }));
    // ... and the document-level one, so the invoice this order becomes posts at the quote's dates.
    // D235 W1 (US-D03.18, use-header-carry): the quote's header and footer text travel with it. The quote names
    // no customer reference, delivery address or terms of its own yet (A10 US-A10.10, US-A10.11, not built): the
    // order then takes the contact's, as an invoice does.
    const texts = ctx.store.db.prepare('SELECT intro, outro FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, quoteId) as
      | { intro: string | null; outro: string | null }
      | undefined;
    const createInput: CreateSalesOrderInput = {
      contactId: fresh.contact_id,
      lines,
      currency: fresh.currency,
      quoteId,
      supplyDate: fresh.supply_date ?? null,
      ...(texts?.intro != null ? { intro: texts.intro } : {}),
      ...(texts?.outro != null ? { outro: texts.outro } : {}),
    };
    const created = createSalesOrder(ctx, createInput);
    if (!created.ok) throw new ConversionAbort(created);
    if (!markConverted(ctx, fresh)) throw new ConversionAbort(alreadyConvertedNow(ctx, fresh));
    return created;
  };
  try {
    return key !== undefined
      ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_from_quote', run)
      : ctx.store.tx(run);
  } catch (e) {
    if (e instanceof ConversionAbort) return e.result;
    throw e;
  }
}


/**
 * US-D03.2: confirm a draft order and snapshot stock allocation. Non-stock (service, free-text) lines
 * are auto-delivered at confirm (`delivered_qty = qty`, NO stock movement, OP2 untouched), which is
 * what makes them invoiceable without a delivery note. A stock-tracked line's `backorder_qty` is
 * `max(0, ordered - D01 on-hand)` at confirm (a snapshot, P5). The order then lands in `delivered`
 * (pure-service), `partially_delivered` (mixed) or `confirmed` (all stock, nothing shipped).
 */
export function confirmSalesOrder(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; idempotencyKey?: string },
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_confirm');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status !== 'draft') {
    return err('invalid_transition', { from: order.status, to: 'confirmed', salesOrderId: order.id });
  }
  const lines = readLines(ctx, order.id);
  if (lines.length === 0) return err('no_lines', { salesOrderId: order.id });

  const run = (): Result => {
    for (const line of lines) {
      if (lineIsStockTracked(ctx, line)) {
        const availableUnits = itemOnHand(ctx, line.item_id as string);
        const orderedUnits = Math.floor(line.qty / 1000);
        const backorderUnits = Math.max(0, orderedUnits - availableUnits);
        ctx.store.db
          .prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?')
          .run(backorderUnits * 1000, ctx.workspaceId, line.id);
      } else {
        // A service line is delivered on confirmation: no shelf, no movement (OP2 untouched).
        ctx.store.db
          .prepare('UPDATE so_line SET delivered_qty = qty, backorder_qty = 0 WHERE workspace_id = ? AND id = ?')
          .run(ctx.workspaceId, line.id);
      }
    }
    applyDerivedStatus(ctx, order.id);
    // D235 W1 (US-D03.23, ord-history): who confirmed, and when.
    // One read (critic r1 sweep): the confirmed instant and the answer's day are the same moment.
    const confirmedAt = ctx.clock.now();
    ctx.store.db.prepare('UPDATE sales_order SET confirmed_at = ?, confirmed_by = ? WHERE workspace_id = ? AND id = ?').run(confirmedAt, ctx.actor, ctx.workspaceId, order.id);
    const view = orderView(ctx, order.id, bookToday(ctx, confirmedAt));
    const status = (view as unknown as { salesOrder: { status: SoStatus } }).salesOrder.status;
    // Null-collapse event ids (the D01 low-stock precedent): the automation event fires ONLY on the
    // transition that actually happened, so a rule triggers once per real move, never per verb call.
    return ok({
      ...(view as unknown as Record<string, unknown>),
      confirmedOrderId: order.id,
      partiallyDeliveredOrderId: status === 'partially_delivered' ? order.id : null,
      deliveredOrderId: status === 'delivered' ? order.id : null,
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'sales_order_confirm', run);
  }
  return ctx.store.tx(run);
}

/**
 * US-D03.6: cancel an order that will not ship. `draft`, `confirmed`, and (D235 W0, US-D03.10) a
 * `partially_delivered` or `delivered` order while no quantity is invoiced; an order with any
 * ISSUED delivery note is refused with `has_deliveries`, because shipped goods come back through an
 * explicit D01 `return` movement, never by erasing the order (§H-AUDIT spirit). Guarded BEFORE the
 * transaction, so a refusal writes zero rows.
 */
export function cancelSalesOrder(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; idempotencyKey?: string; reason?: unknown },
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_cancel');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  // The more specific refusal wins: an order with any ISSUED delivery note names `has_deliveries`
  // (shipped goods come back through a D01 return move, §H-AUDIT) rather than the generic
  // `invalid_transition`. Checked BEFORE the transition guard so the operator gets the actionable
  // message. A delivered/partially_delivered order always trips this; the transition guard below then
  // covers the note-less terminal states (a pure-service invoiced order).
  const issued = ctx.store.db
    .prepare("SELECT COUNT(*) AS n FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? AND status = 'issued'")
    .get(ctx.workspaceId, order.id) as { n: number };
  if (issued.n > 0) return err('has_deliveries', { salesOrderId: order.id, issued: issued.n });
  if (!soCanTransition(order.status, 'cancelled')) {
    return err('invalid_transition', { from: order.status, to: 'cancelled', salesOrderId: order.id });
  }
  // D235 W0 (US-D03.10): an order whose service lines were delivered at confirm may still be cancelled, but
  // never while any quantity is billed, a draft invoice included (the chokepoint's committed quantity).
  const billed = readLines(ctx, order.id).filter((l) => l.invoiced_qty > 0);
  if (billed.length > 0) {
    return err('invalid_transition', { from: order.status, to: 'cancelled', salesOrderId: order.id, reason: 'invoiced', soLineIds: billed.map((l) => l.id) });
  }
  // D235 W1 (US-D03.23, ord-cancel-reason): an optional reason (D204), an entry of sales_orders.cancel_reasons or
  // free text, recorded with who and when.
  let cancelReason: string | null = null;
  if (input.reason !== undefined && input.reason !== null) {
    if (typeof input.reason !== 'string') return err('invalid_input', { field: 'reason', reason: 'a text' });
    if (input.reason.trim().length > REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });
    cancelReason = input.reason.trim() === '' ? null : input.reason.trim();
  }

  const run = (): Result => {
    const cancelledAt = ctx.clock.now();
    ctx.store.db
      .prepare("UPDATE sales_order SET status = 'cancelled', cancel_reason = ?, cancelled_at = ?, cancelled_by = ? WHERE workspace_id = ? AND id = ?")
      .run(cancelReason, cancelledAt, ctx.actor, ctx.workspaceId, order.id);
    // D235 W0 (US-D03.10): the service lines a confirm delivered fall back to nothing delivered. A stock line's
    // delivered quantity is zero here by construction (no issued note); nothing moved, nothing to take back.
    ctx.store.db
      .prepare('UPDATE so_line SET delivered_qty = 0 WHERE workspace_id = ? AND sales_order_id = ?')
      .run(ctx.workspaceId, order.id);
    // Void every un-issued (draft) delivery note with the order. Spec §7's DN_STATUS is
    // `draft -> issued | cancelled(draft-only)`: a draft note is a plan that has moved no stock, so it
    // dies with the order rather than lingering as an orphan a caller could still try to issue. An ISSUED
    // note is never here (the `has_deliveries` guard above already refused the cancel). This is the
    // primary defence; `issueDeliveryNote`'s order-status pre-check and `applyDerivedStatus`'s terminal
    // guard are the belt and braces if a note ever reaches issue by another path.
    const voided = ctx.store.db
      .prepare("UPDATE delivery_note SET status = 'cancelled' WHERE workspace_id = ? AND sales_order_id = ? AND status = 'draft'")
      .run(ctx.workspaceId, order.id).changes;
    const view = orderView(ctx, order.id, bookToday(ctx, cancelledAt));
    return ok({ ...(view as unknown as Record<string, unknown>), cancelledOrderId: order.id, voidedDraftNotes: voided });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'sales_order_cancel', run);
  }
  return ctx.store.tx(run);
}

/** D235 W4 (US-D03.35, ful-hold): the workspace key that switches order holds on (`off` default, `on`). */
export const ALLOW_HOLD_SETTING = 'sales_orders.allow_hold';

function holdAllowed(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, ALLOW_HOLD_SETTING) === 'on';
}

/**
 * D235 W4 (US-D03.35, ful-hold): THE ONE hold guard, read by `delivery_note_create`, `delivery_note_issue` and
 * `sales_order_invoice` before any write. Under `sales_orders.allow_hold = off` (default) no refusal exists, as the
 * story states, so an order held while the key was on is free again once a person switches it off.
 */
export function orderHoldRefusal(ctx: WorkspaceContext, order: SalesOrderRow | undefined): Result | null {
  if (order === undefined || order.on_hold !== 1) return null;
  if (!holdAllowed(ctx)) return null;
  return err('order_on_hold', { salesOrderId: order.id, reason: order.hold_reason ?? null, since: order.hold_at ?? null });
}

/**
 * D235 W4 (US-D03.35, ful-hold): put an order on hold (`sales_order_hold`) or release it (`sales_order_release`), each
 * with a required audited reason, recorded on the order (the last hold and release) and as one audit row. POSTS
 * NOTHING and changes no quantity (P3); an issued Lieferschein stays issued. Refused `invalid_state` when the key is
 * off (`reason: hold_off`), on a cancelled, delivered or invoiced order, a hold of a held order and a release of
 * one that is not held.
 */
function setOrderHold(
  ctx: WorkspaceContext,
  verb: 'sales_order_hold' | 'sales_order_release',
  input: { salesOrderId?: string; reason?: unknown; idempotencyKey?: string },
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, verb);
    if (replay !== undefined) return replay;
  }
  if (!holdAllowed(ctx)) return err('invalid_state', { reason: 'hold_off', setting: ALLOW_HOLD_SETTING });
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  const reason = auditedReason(input.reason);
  if (typeof reason !== 'string') return reason;
  const hold = verb === 'sales_order_hold';
  if (hold) {
    if (order.status !== 'draft' && order.status !== 'confirmed' && order.status !== 'partially_delivered') {
      return err('invalid_state', { salesOrderId: order.id, status: order.status, reason: 'not_holdable' });
    }
    if (order.on_hold === 1) return err('invalid_state', { salesOrderId: order.id, reason: 'already_on_hold' });
  } else if (order.on_hold !== 1) {
    return err('invalid_state', { salesOrderId: order.id, reason: 'not_on_hold' });
  }
  const run = (): Result => {
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        hold
          ? 'UPDATE sales_order SET on_hold = 1, hold_reason = ?, hold_at = ?, hold_by = ? WHERE workspace_id = ? AND id = ?'
          : 'UPDATE sales_order SET on_hold = 0, release_reason = ?, release_at = ?, release_by = ? WHERE workspace_id = ? AND id = ?',
      )
      .run(reason, at, ctx.actor, ctx.workspaceId, order.id);
    appendAuditLog(
      { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
      { entityKind: 'sales_order', entityId: order.id, action: `${hold ? 'hold' : 'release'}: ${reason.slice(0, 200)}`, actor: ctx.actor, at },
    );
    const view = orderView(ctx, order.id, bookToday(ctx, at));
    return ok({ ...(view as unknown as Record<string, unknown>), ...(hold ? { heldOrderId: order.id } : { releasedOrderId: order.id }) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, verb, run);
  }
  return ctx.store.tx(run);
}

export function holdSalesOrder(ctx: WorkspaceContext, input: { salesOrderId?: string; reason?: unknown; idempotencyKey?: string }): Result {
  return setOrderHold(ctx, 'sales_order_hold', input);
}

export function releaseSalesOrder(ctx: WorkspaceContext, input: { salesOrderId?: string; reason?: unknown; idempotencyKey?: string }): Result {
  return setOrderHold(ctx, 'sales_order_release', input);
}

/** D235 W1 (US-D03.20, ord-edit-confirmed): the workspace key naming whether a confirmed order may still change. */
export const EDIT_AFTER_CONFIRM_SETTING = 'sales_orders.edit_after_confirm';

/** An order line named by an update: an existing line by `soLineId` (its new quantity), else a new line. */
export interface SoLineUpdate extends SoLineInput {
  soLineId?: string;
}

export interface UpdateSalesOrderInput extends Omit<CreateSalesOrderInput, 'lines' | 'quoteId' | 'supplyDate' | 'actor'> {
  salesOrderId?: string;
  lines?: SoLineUpdate[];
}

/** The longest a closing or a reversal reason may be (the order-override bound). */
export const REASON_MAX = 500;

/** A required, audited reason: trimmed, 1 to 500 characters, else `invalid_input` naming the field. */
export function auditedReason(reason: unknown): string | Result {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length === 0) return err('invalid_input', { field: 'reason', reason: 'required' });
  if (text.length > REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });
  return text;
}

/**
 * Re-take a line's backorder snapshot (stock lines: open units minus D01 on-hand) and deliver a service line at
 * once (as confirm does), within the caller's transaction.
 */
function retakeLine(ctx: WorkspaceContext, lineId: string): void {
  const line = ctx.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lineId) as SoLineRow | undefined;
  if (line === undefined) return;
  if (lineIsStockTracked(ctx, line)) {
    const openUnits = Math.max(0, Math.floor((line.qty - line.delivered_qty) / 1000));
    const backorder = Math.max(0, openUnits - itemOnHand(ctx, line.item_id as string));
    ctx.store.db.prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?').run(backorder * 1000, ctx.workspaceId, line.id);
  } else {
    ctx.store.db.prepare('UPDATE so_line SET delivered_qty = qty, backorder_qty = 0 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, line.id);
  }
}

/**
 * D235 W1 (US-D03.19, US-D03.20; rows ord-edit-draft, ord-edit-confirmed): correct an order.
 *
 * A DRAFT takes the create whitelist: contact, currency, header fields and lines. Named `lines` replace the
 * draft's lines; a line naming its `soLineId` keeps its frozen price and VAT code unless the call states new ones,
 * so only a changed line is re-priced (a new item or a new line is resolved through the one filler, as at create).
 *
 * A CONFIRMED order (confirmed, partly delivered, delivered, invoiced) changes only under
 * `sales_orders.edit_after_confirm = remainder`; `locked` (the default, today's rule) refuses `invalid_transition`.
 * Then the header fields may change, an existing line's quantity may change but never below what is delivered or
 * committed to an invoice (`below_fulfilled`), and a new line is appended; the contact and the currency stay. A
 * stock line keeps whole units. The backorder snapshot is re-taken and the status re-derived through the W0
 * chokepoint. A cancelled order refuses `invalid_transition` always.
 *
 * Every refusal is a pure read before the transaction (the tx-atomicity discipline). An update naming no field
 * changes nothing and answers the order.
 */
export function updateSalesOrder(ctx: WorkspaceContext, input: UpdateSalesOrderInput): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'sales_order_update');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status === 'cancelled') return err('invalid_transition', { from: order.status, to: 'updated', salesOrderId: order.id });
  const draft = order.status === 'draft';
  if (!draft && getSetting<string>(ctx, EDIT_AFTER_CONFIRM_SETTING) !== 'remainder') {
    return err('invalid_transition', { from: order.status, to: 'updated', salesOrderId: order.id, setting: EDIT_AFTER_CONFIRM_SETTING, value: 'locked' });
  }
  const header = headerColumns(input as unknown as Record<string, unknown>);
  if ('ok' in header) return header;
  const columns: Record<string, string | number | null> = { ...header.columns };
  // ONE read of the edit day (the book's day, critic r1 sweep): a new currency's FX rate, an added line's price and the
  // `needs_tax_code` day below all read it.
  const editDay = today(ctx);

  // The contact and the currency: a draft's only.
  let contactId = order.contact_id;
  if (input.contactId !== undefined && input.contactId !== order.contact_id) {
    if (!draft) return err('invalid_transition', { from: order.status, to: 'updated', field: 'contactId', salesOrderId: order.id });
    contactId = input.contactId ?? null;
    if (contactId !== null) {
      const c = ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId);
      if (c === undefined) return err('invalid_reference', { field: 'contactId', contactId });
      const guard = contactDocumentGuard(ctx, contactId, undefined);
      if (guard !== null && 'ok' in guard && guard.ok === false && guard.error === 'contact_merged') return guard;
    }
    columns.contact_id = contactId;
  }
  let currency = order.currency;
  if (input.currency !== undefined && input.currency !== order.currency) {
    if (!draft) return err('invalid_transition', { from: order.status, to: 'updated', field: 'currency', salesOrderId: order.id });
    if (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency)) return err('invalid_input', { field: 'currency', reason: 'an ISO 4217 code' });
    currency = input.currency;
    columns.currency = currency;
    let fxRate: string | null = null;
    if (currency !== baseCurrencyOf(ctx)) {
      const r = resolveFxRate(ctx, { currency, date: editDay });
      if (r.ok) fxRate = (r as unknown as { resolved: { rate: string } }).resolved.rate;
    }
    columns.fx_rate = fxRate;
  }

  const existing = readLines(ctx, order.id);
  const byId = new Map(existing.map((l) => [l.id, l]));
  /** The quantity changes of existing lines (confirmed) or the full new line set (draft). */
  const qtyChanges: { line: SoLineRow; qty: number }[] = [];
  let newLines: { itemId: string | null; description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null; supplyDate: string | null; supplyPeriodEnd?: string | null; ancillary?: boolean }[] = [];
  let replaceAll = false;
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines)) return err('invalid_input', { field: 'lines', reason: 'a list' });
    const toResolve: SoLineInput[] = [];
    const seen = new Set<string>();
    for (const [index, l] of input.lines.entries()) {
      const id = l?.soLineId;
      if (id !== undefined) {
        const was = typeof id === 'string' ? byId.get(id) : undefined;
        if (was === undefined || seen.has(was.id)) return err('invalid_input', { field: `lines[${index}].soLineId`, soLineId: id });
        seen.add(was.id);
        if (!draft) {
          // A confirmed line: only its quantity moves, never below what was delivered or committed to an invoice.
          const qty = l.quantityMilli ?? was.qty;
          if (typeof qty !== 'number' || !Number.isInteger(qty) || qty <= 0) return err('invalid_qty', { field: `lines[${index}].quantityMilli`, qty });
          if (lineIsStockTracked(ctx, was) && qty % 1000 !== 0) return err('invalid_qty', { field: `lines[${index}].quantityMilli`, qty, reason: 'whole units' });
          const floor = Math.max(was.delivered_qty, was.invoiced_qty);
          if (qty < floor) {
            return err('below_fulfilled', { field: `lines[${index}].quantityMilli`, soLineId: was.id, quantityMilli: qty, deliveredQty: was.delivered_qty, invoicedQty: was.invoiced_qty, minQuantityMilli: floor });
          }
          if (qty !== was.qty) qtyChanges.push({ line: was, qty });
          continue;
        }
        // A draft line kept by id: an unchanged item keeps its frozen price and code unless the call names new ones.
        const sameItem = (l.itemId ?? was.item_id) === was.item_id;
        toResolve.push({
          itemId: l.itemId !== undefined ? l.itemId : was.item_id,
          description: l.description !== undefined ? l.description : was.description,
          quantityMilli: l.quantityMilli ?? was.qty,
          ...(l.unitPriceMinor !== undefined ? { unitPriceMinor: l.unitPriceMinor } : sameItem ? { unitPriceMinor: was.unit_price_rappen } : {}),
          ...(l.taxCode !== undefined ? { taxCode: l.taxCode } : sameItem && was.tax_code !== null ? { taxCode: was.tax_code } : {}),
          ...(l.supplyDate !== undefined ? { supplyDate: l.supplyDate } : was.supply_date != null ? { supplyDate: was.supply_date } : {}),
          ...(l.supplyPeriodEnd !== undefined ? { supplyPeriodEnd: l.supplyPeriodEnd } : was.supply_period_end != null ? { supplyPeriodEnd: was.supply_period_end } : {}),
          ...(was.ancillary === 1 ? { ancillary: true } : {}),
        });
        continue;
      }
      const { soLineId: _drop, ...fresh } = l as SoLineUpdate;
      void _drop;
      toResolve.push(fresh);
    }
    if (draft) replaceAll = true;
    if (toResolve.length > 0) {
      // A line added to an order prices on D03's day of the edit, as before the filler lost its clock (critic r2):
      // pricing it on the stored `order_date` instead would be a new behaviour, not taken in this unit.
      const resolved = resolveLines(ctx, toResolve, { legacyContactId: contactId, contactId, currency, supplyDate: order.supply_date ?? null, documentDate: editDay });
      if (!resolved.ok) return resolved;
      newLines = (resolved as unknown as { lines: typeof newLines }).lines.map((line, index) => ({
        ...line,
        supplyPeriodEnd: line.supplyPeriodEnd ?? toResolve[index]?.supplyPeriodEnd ?? null,
        ...(toResolve[index]?.ancillary === true ? { ancillary: true, taxCode: null } : {}),
      }));
      const missingCode = needsTaxCode(ctx, newLines.map((l) => (chargeLine(l) ? { taxCode: CHARGE_CODE_PLACEHOLDER } : l)), { salesOrderId: order.id }, editDay);
      if (missingCode) return missingCode;
    }
  }

  if (Object.keys(columns).length === 0 && qtyChanges.length === 0 && newLines.length === 0 && !replaceAll) return orderView(ctx, order.id, editDay);

  const run = (): Result => {
    writeHeader(ctx, order.id, columns);
    const fxRate = (columns.fx_rate as string | null | undefined) ?? order.fx_rate;
    if (replaceAll) {
      ctx.store.db.prepare('DELETE FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').run(ctx.workspaceId, order.id);
    }
    for (const c of qtyChanges) {
      ctx.store.db.prepare('UPDATE so_line SET qty = ? WHERE workspace_id = ? AND id = ?').run(c.qty, ctx.workspaceId, c.line.id);
    }
    const nextSort = replaceAll ? 1 : existing.reduce((n, l) => Math.max(n, l.sort), 0) + 1;
    const insert = ctx.store.db.prepare(
      `INSERT INTO so_line
         (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, unit_price_base_rappen, fx_rate, tax_code, delivered_qty, backorder_qty, invoiced_qty, sort, supply_date, source_line_position, supply_period_end, created_at, ancillary)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, 0, ?, ?, NULL, ?, ?, ?)`,
    );
    const added: string[] = [];
    newLines.forEach((line, index) => {
      const id = ctx.ids.next('soline');
      added.push(id);
      insert.run(id, ctx.workspaceId, order.id, line.itemId, line.description, line.quantityMilli, line.unitPriceMinor, fxRate, line.taxCode, nextSort + index, line.supplyDate, line.supplyPeriodEnd ?? null, ctx.clock.now(), chargeLine(line) ? 1 : 0);
    });
    if (!draft) {
      for (const id of [...qtyChanges.map((c) => c.line.id), ...added]) retakeLine(ctx, id);
      refreshOrderLines(ctx, [...qtyChanges.map((c) => c.line.id), ...added]);
      applyDerivedStatus(ctx, order.id);
    }
    return ok({ ...(orderView(ctx, order.id, editDay) as unknown as Record<string, unknown>), updatedOrderId: order.id });
  };
  return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_update', run) : ctx.store.tx(run);
}

/**
 * D235 W1 (US-D03.20, ord-close-short): strike the open remainder that will not ship ("Rest streichen"), with a
 * required audited reason. Each open line's quantity falls to what was delivered, or to what is committed to an
 * invoice when that is more (`invoicing_policy = ordered` may bill ahead of delivery); the struck quantity is kept
 * on the line (`closed_qty`) and the reason, actor and time on the order. The remainder leaves the backorder list
 * and can never be invoiced, because the billable ceiling follows the new quantity. Draft and cancelled orders
 * refuse `invalid_transition`; an order with nothing open answers the order unchanged.
 */
export function closeSalesOrderRemainder(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; reason?: unknown; idempotencyKey?: string },
): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'sales_order_close_remainder');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status === 'draft' || order.status === 'cancelled') {
    return err('invalid_transition', { from: order.status, to: 'remainder_closed', salesOrderId: order.id });
  }
  const reason = auditedReason(input.reason);
  if (typeof reason !== 'string') return reason;
  const open = readLines(ctx, order.id)
    .map((l) => ({ line: l, keep: Math.max(l.delivered_qty, l.invoiced_qty) }))
    .filter((o) => o.line.qty > o.keep);
  if (open.length === 0) return ok({ ...(orderView(ctx, order.id) as unknown as Record<string, unknown>), remainderClosedOrderId: null, closedLines: 0 });
  // Nothing delivered or billed at all: striking everything is a cancellation, never a closed order worth zero.
  if (readLines(ctx, order.id).every((l) => Math.max(l.delivered_qty, l.invoiced_qty) === 0)) {
    return err('invalid_transition', { from: order.status, to: 'remainder_closed', salesOrderId: order.id, reason: 'nothing_fulfilled', instead: 'sales_order_cancel' });
  }

  const run = (): Result => {
    const at = ctx.clock.now();
    const strike = ctx.store.db.prepare(
      'UPDATE so_line SET closed_qty = closed_qty + (qty - ?), qty = ?, backorder_qty = 0 WHERE workspace_id = ? AND id = ?',
    );
    for (const o of open) strike.run(o.keep, o.keep, ctx.workspaceId, o.line.id);
    ctx.store.db
      .prepare('UPDATE sales_order SET closed_reason = ?, closed_at = ?, closed_by = ? WHERE workspace_id = ? AND id = ?')
      .run(reason, at, ctx.actor, ctx.workspaceId, order.id);
    refreshOrderLines(ctx, open.map((o) => o.line.id));
    applyDerivedStatus(ctx, order.id);
    return ok({ ...(orderView(ctx, order.id, bookToday(ctx, at)) as unknown as Record<string, unknown>), remainderClosedOrderId: order.id, closedLines: open.length });
  };
  return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_close_remainder', run) : ctx.store.tx(run);
}

/**
 * US-D03.5: convert delivered-but-uninvoiced qty into an A11 DRAFT invoice. Delegates to A10
 * `createDocument` (type `invoice`); D03 mints no journal entry and stores no totals (P3). Each
 * invoiced portion is one `so_line_invoice` link row (`Σ qty` per line can never exceed
 * `delivered_qty`), so a line invoiced across two partial invoices carries two rows, never an
 * overwritten FK. NO DOUBLE-BILLING: the invoiceable remainder is pre-checked BEFORE any write, so
 * invoicing a fully-invoiced line writes zero rows and returns `nothing_to_invoice`.
 */
export function salesOrderInvoice(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; actor?: string; idempotencyKey?: string; lines?: unknown },
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_invoice');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status === 'draft' || order.status === 'cancelled') {
    return err('invalid_transition', { from: order.status, to: 'invoiced', salesOrderId: order.id });
  }
  // D235 W4 (US-D03.35, ful-hold): an order on hold is not invoiced (the one hold guard, before any write).
  const held = orderHoldRefusal(ctx, order);
  if (held !== null) return held;
  const lines = readLines(ctx, order.id);
  // The invoiceable remainder per line, computed as a pure read BEFORE any write (the no-double-bill
  // pre-check): the ceiling (D235 W1, US-D03.26: delivered, or ordered under sales_orders.invoicing_policy =
  // ordered) minus what is already committed. Zero across all lines is a structured refusal.
  const policy = invoicingPolicy(ctx);
  const open = lines.map((l) => ({ line: l, qty: billableCeiling(policy, l) - l.invoiced_qty }));
  // D235 W1 (US-D03.26, inv-subset): `lines[]` bills a chosen part, each named line at most its open quantity.
  const picked = pickInvoiceLines(input.lines, open);
  if ('ok' in picked) return picked;
  // D235 W1 (US-D03.24): a charge line bills by the one rule; a call naming it states the quantity the rule bills
  // of it (D03 §11 re-cut: per code, capped at what the allocation leaves open, never re-ratioed).
  const named = new Set(Array.isArray(input.lines) ? (input.lines as { soLineId?: unknown }[]).map((l) => l?.soLineId) : []);
  const goodsBillable = picked.billable.filter((b) => b.qty > 0 && (!chargeLine(b.line) || named.has(b.line.id)));
  const requested = new Map(goodsBillable.filter((b) => chargeLine(b.line)).map((b) => [b.line.id, b.qty] as [string, number]));
  // D235 re-critic MAJOR 1: the ONE rule the issue guard recomputes and compares the draft with.
  const charges = ruleChargeParts(ctx, lines, goodsBillable.filter((b) => !chargeLine(b.line)), requested);
  const billable = goodsBillable;
  if (billable.length === 0) return err('nothing_to_invoice', { salesOrderId: order.id });
  // D235 W0 (US-D03.11): an order line written before the guard without a code refuses here, so nothing drafts
  // at 0 % from old data.
  // ONE read of the act's day (critic r1 sweep): the registration check and the answer's order totals.
  const invoiceDay = today(ctx);
  const missingCode = needsTaxCode(ctx, billable.map((b) => ({ taxCode: chargeLine(b.line) ? CHARGE_CODE_PLACEHOLDER : b.line.tax_code })), { salesOrderId: order.id }, invoiceDay);
  if (missingCode) {
    const position = (missingCode as unknown as { position: number }).position;
    return { ...missingCode, soLineId: billable[position - 1]?.line.id ?? null } as Result;
  }

  // D235 W0 (US-D03.12): each billable line becomes one invoice line per VAT era (or per Lieferschein under
  // sales_orders.supply_date_lines = per_delivery), dated by the quote's stated date, else the ship days.
  const goodsPlanned = planSupplyDates(ctx, billable.filter((b) => !chargeLine(b.line)));
  // The charge counts as delivered with the goods: it states the first Leistungsdatum of this invoice. Where that is a day without VAT duty
  // and other goods of the invoice are taxed, it goes with the first taxed ones: its split over the codes is the whole invoice's.
  const datedDay = goodsPlanned.find((p) => p.supplyDate !== null)?.supplyDate ?? null;
  const taxedGoods = datedDay !== null && bearsNoVat(ctx, datedDay) ? goodsPlanned.find((p) => !bearsNoVat(ctx, p.supplyDate ?? invoiceDay)) : undefined;
  const firstDay = taxedGoods === undefined ? datedDay : taxedGoods.supplyDate;
  const planned: (PlannedLine & { taxCode?: string | null; unitPriceMinor?: number })[] = [
    ...goodsPlanned,
    ...charges.map((c) => ({
      line: c.line,
      qty: c.qty,
      supplyDate: firstDay,
      supplyPeriodEnd: null,
      notes: [],
      taxCode: c.taxCode,
      ...(c.unitPriceMinor !== undefined ? { unitPriceMinor: c.unitPriceMinor } : {}),
    })),
  ];
  // D235 W0 (US-D03.13): the note names the order and the Lieferscheine this invoice bills, each once, in the
  // order they shipped, in the customer's language (never the German literal it used to be).
  const shipped = new Map<string, string>();
  for (const p of planned) for (const n of p.notes) if (!shipped.has(n.number)) shipped.set(n.number, n.day);
  const notes = [...shipped.entries()].map(([number, day]) => ({ number, day })).sort((a, b) => (a.day === b.day ? a.number.localeCompare(b.number) : a.day.localeCompare(b.day)));
  const invoiceNote = orderInvoiceNote(customerLocale(ctx, order.contact_id, 'invoice'), order.number, notes, order.customer_reference ?? null);

  const run = (): Result => {
    const invoiceLines: DocumentLineInput[] = planned.map((p) => ({
      itemId: p.line.item_id,
      description: p.line.description,
      quantityMilli: p.qty,
      // Critic m2: a charge part split across codes carries the price that makes the parts add up to the charge.
      unitPriceMinor: p.unitPriceMinor ?? p.line.unit_price_rappen,
      // D235 W1 (US-D03.24): a charge part carries the code of the goods it goes with.
      taxCode: p.taxCode !== undefined ? p.taxCode : p.line.tax_code,
      // D164: the order line's own Leistungsdatum travels onto the invoice line (D235: else its ship day) ...
      supplyDate: p.supplyDate,
      // D232 S3a: ... with its period end (absent on a single-date line).
      ...(p.supplyPeriodEnd != null ? { supplyPeriodEnd: p.supplyPeriodEnd } : {}),
    }));
    const created = createDocument(ctx, {
      type: 'invoice',
      contactId: order.contact_id,
      currency: order.currency,
      // ... and the order's document-level one onto the invoice (lineSupplyDate prices at both).
      supplyDate: order.supply_date ?? null,
      lines: invoiceLines,
      notes: invoiceNote,
      // D235 W1 (US-D03.18): the order's header and footer text and its Zahlungsfrist, frozen on the draft.
      intro: order.intro ?? null,
      outro: order.outro ?? null,
      paymentTermsDays: order.payment_terms_days ?? null,
      // K2 integration critic 23.11.2026: invoicing a confirmed order continues it; an archived customer
      // is recorded as an audited override, never a refusal.
      overrideReason: `Fortsetzung: Rechnung zu Auftrag ${order.number}`,
    });
    if (!created.ok) throw new SalesOrderAbort(created);
    const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
    const invoiceId = invoice.document.id;
    // The created invoice lines are in the SAME order as `planned`, so pairing by index maps each
    // so_line portion to its freshly minted invoice line. One link row per invoiced portion.
    const insertLink = ctx.store.db.prepare(
      `INSERT INTO so_line_invoice (id, workspace_id, so_line_id, invoice_id, invoice_line_id, qty, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    planned.forEach((b, index) => {
      const invoiceLineId = invoice.lines[index]?.id;
      if (invoiceLineId === undefined) throw new SalesOrderAbort(err('invoice_line_missing', { position: index + 1 }));
      insertLink.run(
        ctx.ids.next('soli'),
        ctx.workspaceId,
        b.line.id,
        invoiceId,
        invoiceLineId,
        b.qty,
        input.idempotencyKey ?? null,
        ctx.clock.now(),
      );
    });
    // D235 W0 (US-D03.9): the chokepoint re-derives the committed quantity from the live link rows. A DRAFT
    // commits the quantity (no second draft can bill it) but the order reaches `invoiced` only at issue.
    refreshOrderLines(ctx, planned.map((b) => b.line.id));
    const status = applyDerivedStatus(ctx, order.id);
    const view = orderView(ctx, order.id, invoiceDay);
    return ok({
      ...(view as unknown as Record<string, unknown>),
      invoiceId,
      invoicedOrderId: status === 'invoiced' ? order.id : null,
      ...passWarnings(created),
    });
  };

  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'sales_order_invoice', run);
    }
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

/**
 * D235 W1 (US-D03.26, inv-subset): which order lines and how much an invoice bills. Absent: every line's open
 * quantity. Present: only the named lines, each `quantityMilli` a positive integer no larger than the line's open
 * quantity (`exceeds_order`, the issue guard's code); an unknown or repeated
 * `soLineId` answers `invalid_input`. A pure read.
 */
function pickInvoiceLines(
  requested: unknown,
  open: readonly { line: SoLineRow; qty: number }[],
): Result | { billable: { line: SoLineRow; qty: number }[] } {
  if (requested === undefined) return { billable: open.map((o) => ({ ...o })) };
  if (!Array.isArray(requested) || requested.length === 0) return err('invalid_input', { field: 'lines', reason: 'a non-empty list' });
  const byId = new Map(open.map((o) => [o.line.id, o]));
  const seen = new Set<string>();
  const out: { line: SoLineRow; qty: number }[] = [];
  for (const [index, r] of requested.entries()) {
    const soLineId = (r as { soLineId?: unknown })?.soLineId;
    const qty = (r as { quantityMilli?: unknown })?.quantityMilli;
    const found = typeof soLineId === 'string' ? byId.get(soLineId) : undefined;
    if (found === undefined || seen.has(found.line.id)) return err('invalid_input', { field: `lines[${index}].soLineId`, soLineId });
    seen.add(found.line.id);
    const want = qty === undefined ? Math.max(0, found.qty) : qty;
    if (typeof want !== 'number' || !Number.isInteger(want) || want <= 0) return err('invalid_qty', { field: `lines[${index}].quantityMilli`, qty });
    if (want > found.qty) {
      return err('exceeds_order', { field: `lines[${index}].quantityMilli`, soLineId: found.line.id, quantityMilli: want, maxQuantityMilli: Math.max(0, found.qty) });
    }
    out.push({ line: found.line, qty: want });
  }
  // The invoice keeps the order's line order whatever order the request named them in.
  out.sort((a, b) => a.line.sort - b.line.sort);
  return { billable: out };
}

/** D235 W1 (US-D03.23, ord-cancel-reason): the workspace list of cancel reasons the Studio offers. */
export const CANCEL_REASONS_SETTING = 'sales_orders.cancel_reasons';

/**
 * D235 W1 (US-D03.23, ord-history): the order's own timeline, oldest first, read from the records the order path
 * writes (no second log): created, confirmed, each Lieferschein issued and reversed, each linked document's
 * status moves (A10's history), the remainder struck, the order cancelled; each with actor, time and, where one was
 * given, the reason. A read (`read_sales`).
 */
export function salesOrderHistory(ctx: WorkspaceContext, input: { salesOrderId?: string }): Result {
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  const events: { at: string; event: string; actor: string | null; ref?: string | null; reason?: string | null }[] = [];
  events.push({ at: order.created_at, event: 'created', actor: order.actor });
  if (order.confirmed_at != null) events.push({ at: order.confirmed_at, event: 'confirmed', actor: order.confirmed_by ?? null });
  const notes = ctx.store.db
    .prepare('SELECT number, issued_at, actor, reversed_at, reversed_by, reversed_reason FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, order.id) as { number: string; issued_at: string | null; actor: string | null; reversed_at: string | null; reversed_by: string | null; reversed_reason: string | null }[];
  for (const n of notes) {
    if (n.issued_at !== null) events.push({ at: n.issued_at, event: 'delivered', actor: n.actor, ref: n.number });
    if (n.reversed_at !== null) events.push({ at: n.reversed_at, event: 'delivery_reversed', actor: n.reversed_by, ref: n.number, reason: n.reversed_reason });
  }
  const moves = ctx.store.db
    .prepare(
      `SELECT h.to_status, h.actor, h.at, d.number, d.type FROM document_status_history h
         JOIN document d ON d.workspace_id = h.workspace_id AND d.id = h.document_id
        WHERE h.workspace_id = ? AND h.document_id IN (SELECT DISTINCT l.invoice_id FROM so_line_invoice l
              JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
             WHERE l.workspace_id = ? AND sl.sales_order_id = ?)
        ORDER BY h.at, h.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, order.id) as { to_status: string; actor: string | null; at: string; number: string | null; type: string }[];
  for (const m of moves) {
    const kind = m.type === 'credit_note' ? 'credit_note' : 'invoice';
    events.push({ at: m.at, event: `${kind}_${m.to_status}`, actor: m.actor, ref: m.number });
  }
  if (order.closed_at != null) events.push({ at: order.closed_at, event: 'remainder_closed', actor: order.closed_by ?? null, reason: order.closed_reason ?? null });
  if (order.cancelled_at != null) events.push({ at: order.cancelled_at, event: 'cancelled', actor: order.cancelled_by ?? null, reason: order.cancel_reason ?? null });
  // A day-only stamp (issued_at) sorts as the start of that day; the sort is stable, so equal times keep their order.
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return ok({ salesOrderId: order.id, number: order.number, history: events });
}

/**
 * D235 W1 (US-D03.19, ord-duplicate): copy an order into a new DRAFT for the same or another customer. Item lines
 * are re-priced through the one filler (the new customer's prices, today) with the item's VAT code; free-text and
 * charge lines keep their text, price and code. The header texts, terms and notes travel; the customer's order
 * number and the delivery address do not (they belong to the old order), nor any quantity delivered or billed.
 */
export function duplicateSalesOrder(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; contactId?: string | null; idempotencyKey?: string },
): Result {
  const source = readOrder(ctx, input.salesOrderId);
  if (source === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  const lines: SoLineInput[] = readLines(ctx, source.id).map((l) =>
    l.item_id !== null && !chargeLine(l)
      ? { itemId: l.item_id, quantityMilli: l.qty + (l.closed_qty ?? 0) }
      : {
          description: l.description,
          quantityMilli: l.qty + (l.closed_qty ?? 0),
          unitPriceMinor: l.unit_price_rappen,
          ...(chargeLine(l) ? { ancillary: true } : l.tax_code !== null ? { taxCode: l.tax_code } : {}),
        },
  );
  const contactId = input.contactId !== undefined ? input.contactId : source.contact_id;
  return createSalesOrder(ctx, {
    contactId,
    lines,
    ...(contactId === source.contact_id ? { currency: source.currency } : {}),
    paymentTermsDays: source.payment_terms_days ?? null,
    intro: source.intro ?? null,
    outro: source.outro ?? null,
    notes: source.notes,
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  });
}

/** Abort the transaction so a partial write rolls back and nothing is memoised (the A10 pattern). */
export class SalesOrderAbort {
  constructor(public readonly result: Result) {}
}

// --- Read models -------------------------------------------------------------------------------

/** D235 W2 (US-D03.32, list-filter): the list's own filters, each carried by a saved view like status and contact. */
export interface SalesOrderListInput {
  status?: string;
  contactId?: string;
  savedViewId?: string;
  /** Orders dated on or after this day (`order_date`, ISO). */
  from?: string;
  /** Orders dated on or before this day. */
  to?: string;
  /** Orders whose Liefertermin (`expected_on`) is on or before this day; an order naming none is not listed. */
  expectedBefore?: string;
  /** true: only orders with something open to invoice; false: only those with nothing open. */
  toInvoice?: boolean;
  /** US-D03.32 (list-export): `csv` adds the listed rows as a semicolon CSV with a header row. */
  format?: string;
}

const LIST_DATE_FILTERS = ['from', 'to', 'expectedBefore'] as const;

/** The list's export columns, in the person pref's words (`sales_orders.columns`), de-CH headers. */
const CSV_COLUMNS: readonly { key: string; header: string; cell: (o: Record<string, unknown>) => string }[] = [
  { key: 'number', header: 'Nummer', cell: (o) => String(o.number ?? '') },
  { key: 'status', header: 'Status', cell: (o) => String(o.status ?? '') },
  { key: 'contact', header: 'Kunde', cell: (o) => String(o.contactName ?? '') },
  { key: 'orderDate', header: 'Bestelldatum', cell: (o) => String(o.orderDate ?? '') },
  { key: 'expectedOn', header: 'Liefertermin', cell: (o) => String(o.expectedOn ?? '') },
  { key: 'customerReference', header: 'Bestellnummer des Kunden', cell: (o) => String(o.customerReference ?? '') },
  { key: 'currency', header: 'Währung', cell: (o) => String(o.currency ?? '') },
  { key: 'total', header: 'Total', cell: (o) => (typeof o.totalMinor === 'number' ? (o.totalMinor / 100).toFixed(2) : '') },
  { key: 'paid', header: 'Bezahlt', cell: (o) => String(o.paymentStatus ?? '') },
  { key: 'toInvoice', header: 'Zu fakturieren', cell: (o) => (o.toInvoice === true ? 'ja' : 'nein') },
];

/**
 * One CSV cell. A value a spreadsheet would read as a formula (it starts with =, +, -, @, a tab or a CR) is
 * neutralised with a leading single quote FIRST (CSV formula injection: a customer name or order number is typed
 * by people), then a cell holding a quote, the semicolon or a line break is quoted.
 */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** US-D03 reads: list orders, filtered by status, contact, order date, Liefertermin and what is open to invoice
 * (P5). A `sales_order` saved view (G00) merges its stored filters UNDERNEATH any filter named explicitly here. */
export function listSalesOrders(ctx: WorkspaceContext, input: SalesOrderListInput): Result {
  for (const key of LIST_DATE_FILTERS) {
    const v = input[key];
    if (v !== undefined && (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !isValidRateDate(v))) {
      return err('invalid_input', { field: key, reason: 'a day as YYYY-MM-DD' });
    }
  }
  if (input.toInvoice !== undefined && typeof input.toInvoice !== 'boolean') return err('invalid_input', { field: 'toInvoice', reason: 'true or false' });
  if (input.format !== undefined && input.format !== 'csv') return err('invalid_input', { field: 'format', reason: 'csv or absent' });
  const viewed = applySavedView(ctx, 'sales_order', {
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.contactId !== undefined ? { contactId: input.contactId } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.expectedBefore !== undefined ? { expectedBefore: input.expectedBefore } : {}),
    ...(input.toInvoice !== undefined ? { toInvoice: input.toInvoice } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as { status?: string; contactId?: string; from?: unknown; to?: unknown; expectedBefore?: unknown; toInvoice?: unknown };
  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof f.status === 'string' && f.status.length > 0) {
    clauses.push('status = ?');
    params.push(f.status);
  }
  if (typeof f.contactId === 'string' && f.contactId.length > 0) {
    clauses.push('contact_id = ?');
    params.push(f.contactId);
  }
  // A saved view's stored day is re-checked like a typed one: a malformed stored filter never reaches SQL as text.
  const day = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && isValidRateDate(v) ? v : null);
  if (day(f.from) !== null) {
    clauses.push('substr(order_date, 1, 10) >= ?');
    params.push(day(f.from));
  }
  if (day(f.to) !== null) {
    clauses.push('substr(order_date, 1, 10) <= ?');
    params.push(day(f.to));
  }
  if (day(f.expectedBefore) !== null) {
    clauses.push('expected_on IS NOT NULL AND substr(expected_on, 1, 10) <= ?');
    params.push(day(f.expectedBefore));
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM sales_order WHERE ${clauses.join(' AND ')} ORDER BY order_date DESC, created_at DESC, rowid DESC`)
    .all(...params) as SalesOrderRow[];
  // D235 layout A: what the Zu-tun line and the Lieferscheine tab read, in two reads over the same tenant fence
  // (never one read per order). `toInvoice`: a delivered quantity no invoice has committed yet (the W0 chokepoint
  // caches the committed quantity in `invoiced_qty`, drafts included, so two drafts never bill one quantity).
  const billable = new Set(
    (
      ctx.store.db
        .prepare(
          invoicingPolicy(ctx) === 'ordered'
            ? 'SELECT DISTINCT sales_order_id AS id FROM so_line WHERE workspace_id = ? AND qty > invoiced_qty'
            : 'SELECT DISTINCT sales_order_id AS id FROM so_line WHERE workspace_id = ? AND delivered_qty > invoiced_qty',
        )
        .all(ctx.workspaceId) as { id: string }[]
    ).map((r) => r.id),
  );
  const notes = new Map<string, { id: string; number: string; status: string; shippedOn: string | null }[]>();
  for (const n of ctx.store.db
    .prepare('SELECT id, sales_order_id, number, status, issued_at, shipped_on FROM delivery_note WHERE workspace_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId) as { id: string; sales_order_id: string; number: string; status: string; issued_at: string | null; shipped_on: string | null }[]) {
    const list = notes.get(n.sales_order_id) ?? [];
    list.push({ id: n.id, number: n.number, status: n.status, shippedOn: n.shipped_on ?? n.issued_at });
    notes.set(n.sales_order_id, list);
  }
  // D235 W2 (US-D03.32, list-columns): the Total (as the invoice of all of it would post, the one computation) and
  // whether its issued invoices are paid, per row, through the same reads the order's own detail uses.
  const linkedDocs = ctx.store.db.prepare(
    `SELECT d.id, d.type, d.status, d.total_minor FROM document d
      WHERE d.workspace_id = ? AND d.id IN (SELECT DISTINCT l.invoice_id FROM so_line_invoice l
            JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
           WHERE l.workspace_id = ? AND sl.sales_order_id = ?)`,
  );
  const contactName = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
  const wantToInvoice = typeof f.toInvoice === 'boolean' ? f.toInvoice : undefined;
  const salesOrders = rows
    .map((o) => ({ o, toInvoice: o.status !== 'cancelled' && o.status !== 'draft' && billable.has(o.id) }))
    .filter((r) => wantToInvoice === undefined || r.toInvoice === wantToInvoice)
    .map(({ o, toInvoice }) => {
      const totals = orderTotalsOf(ctx, o, readLines(ctx, o.id));
      const money = orderMoneyOf(ctx, linkedDocs.all(ctx.workspaceId, ctx.workspaceId, o.id) as { id: string; type: string; status: string; total_minor: number }[]);
      return {
        ...mapOrder(o),
        toInvoice,
        deliveryNotes: notes.get(o.id) ?? [],
        totalMinor: totals?.grossMinor ?? null,
        paymentStatus: (money as { paymentStatus?: string }).paymentStatus ?? null,
      };
    });
  if (input.format === 'csv') {
    const withNames = salesOrders.map((o) => ({
      ...o,
      contactName: o.contactId === null ? '' : ((contactName.get(ctx.workspaceId, o.contactId) as { name: string } | undefined)?.name ?? ''),
    }));
    const csv = [CSV_COLUMNS.map((c) => csvCell(c.header)).join(';'), ...withNames.map((o) => CSV_COLUMNS.map((c) => csvCell(c.cell(o))).join(';'))].join('\r\n');
    return ok({ salesOrders, csv, mime: 'text/csv', filename: 'auftraege.csv' });
  }
  return ok({ salesOrders });
}

/**
 * D211: how many orders `listSalesOrders` lists for each of `statuses`, summed, as one COUNT over the
 * same table and tenant fence (the area figure "to deliver" is `confirmed` + `partially_delivered`).
 */
export function countSalesOrders(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
    .get(ctx.workspaceId, ...statuses) as { n: number };
  return row.n;
}

/** US-D03 read: one order with its lines, delivery notes and invoice links. `savedViewId` is accepted
 * for the G00 coverage-read seam over the `delivery_note` kind (the `project_get` precedent): the
 * order detail is where a delivery note's custom-field columns surface. */
export function getSalesOrder(ctx: WorkspaceContext, input: { salesOrderId?: string; savedViewId?: string; includeMargin?: unknown }): Result {
  if (typeof input.salesOrderId !== 'string' || input.salesOrderId.length === 0) {
    return err('invalid_input', { field: 'salesOrderId' });
  }
  const view = orderView(ctx, input.salesOrderId);
  if (!view.ok || input.includeMargin !== true) return view;
  // The margin reads the item cost prices (purchase costs): the same right `item_sales_summary` gates them behind
  // (ITEM_COSTS_CAPABILITY). Without it the order reads as before, with `margin: null` and `costsVisible: false`.
  const costsVisible = ctx.capabilities.assert(ITEM_COSTS_CAPABILITY).ok;
  return ok({ ...(view as unknown as Record<string, unknown>), costsVisible, margin: costsVisible ? orderMargin(ctx, input.salesOrderId) : null });
}

/**
 * D235 W4 (US-D03.22, ord-margin): the margin a person sees under the pref `sales_orders.show_margin`, read only
 * when asked (`includeMargin`). Per line the net amount (in the base currency: a foreign line's frozen base
 * price) minus the item's cost price (`item.cost_price_minor`, the Einstandspreis, base currency) times the
 * quantity; a line without an item or without a cost price has none (null, the Studio shows "–") and the order's
 * margin is then the sum over the lines that have one, with `complete: false`. A read: it posts and stores nothing.
 * Only called for a principal holding ITEM_COSTS_CAPABILITY (`getSalesOrder`).
 *
 * Lager round 3 (25.11.2026): the figure is FORWARD-LOOKING, the margin at today's Einstandspreis, not the cost
 * the goods left the stock with (J03 values the stock; a delivery note moves no cost). `costBasis` names that
 * on the wire and the Studio column reads "Marge zum Einstandspreis". The logic is unchanged.
 */
function orderMargin(ctx: WorkspaceContext, orderId: string) {
  const cost = ctx.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?');
  const lines = readLines(ctx, orderId).map((l) => {
    const c = typeof l.item_id === 'string' ? (cost.get(ctx.workspaceId, l.item_id) as { cost_price_minor: number | null } | undefined) : undefined;
    const unit = l.unit_price_base_rappen ?? l.unit_price_rappen;
    if (c === undefined || typeof c.cost_price_minor !== 'number') return { soLineId: l.id, marginMinor: null as number | null };
    return { soLineId: l.id, marginMinor: Math.round((l.qty * unit) / 1000) - Math.round((l.qty * c.cost_price_minor) / 1000) };
  });
  const known = lines.filter((l) => l.marginMinor !== null);
  return {
    lines,
    totalMinor: known.reduce((sum, l) => sum + (l.marginMinor ?? 0), 0),
    complete: known.length === lines.length,
    currency: baseCurrencyOf(ctx),
    costBasis: 'einstandspreis' as const,
  };
}

/**
 * US-D03.2/4: the backorder list. Every line with `backorder_qty > 0`, joined against current D01
 * on-hand so an operator (or an agent polling after a D02 receipt) sees which backorders are coverable
 * now. An empty list is not an error.
 */
export function listBackorders(ctx: WorkspaceContext, _input: Record<string, unknown>): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT sl.id AS so_line_id, sl.item_id, sl.description, sl.qty, sl.delivered_qty, sl.backorder_qty,
              so.id AS sales_order_id, so.number
         FROM so_line sl JOIN sales_order so ON so.id = sl.sales_order_id AND so.workspace_id = sl.workspace_id
        WHERE sl.workspace_id = ? AND sl.backorder_qty > 0 AND so.status NOT IN ('cancelled', 'invoiced')
        ORDER BY so.order_date, so.number`,
    )
    .all(ctx.workspaceId) as {
    so_line_id: string;
    item_id: string | null;
    description: string | null;
    qty: number;
    delivered_qty: number;
    backorder_qty: number;
    sales_order_id: string;
    number: string;
  }[];
  const backorders = rows.map((r) => {
    const availableUnits = typeof r.item_id === 'string' ? itemOnHand(ctx, r.item_id) : 0;
    const backorderUnits = Math.floor(r.backorder_qty / 1000);
    return {
      salesOrderId: r.sales_order_id,
      number: r.number,
      soLineId: r.so_line_id,
      itemId: r.item_id,
      description: r.description,
      backorderQty: r.backorder_qty,
      availableNow: availableUnits * 1000,
      coverableNow: availableUnits >= backorderUnits,
    };
  });
  return ok({ backorders });
}

/** The set of legal SO statuses, exported for the Studio's §H-ENUM mirror. */
export const SALES_ORDER_STATUSES = SO_STATUSES;
