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

import { RATE_ONE, convertMinor, parseRate } from '../fx/rateMath.js';
import { costOfLine, stampSoLines } from './lineStamp.js';
import { PRICED_IN, closeSoLineQuantity, decidedKeysOf, forgetTraces, insertSoLine, updateSoLineQuantity } from './lineWriter.js';
import { WRITTEN, carriedStamps, copiedStamp, writtenOf } from './writtenAccount.js';
import { NO_TRACE, TRACE, keepTrace, newTrace, readTrace, type TraceWord } from './priceTrace.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { createDocument, markConverted, planConversion, readConvertSource, alreadyConvertedNow, ConversionAbort, passWarnings } from './document.js';
import type { ConvertSource } from './document.js';
import type { DocumentLineInput } from './document.js';
import { documentCurrencyFor, contactDocumentGuard, readContact, OVERRIDE_REASON_MAX, recordArchivedContactOverride } from './contact.js';
import { orderVersion } from './orderVersion.js';
import { returnedQty } from './orderCredit.js';
import { carriesQuoteTexts, copyOrderParts, orderTable } from './orderParts.js';
import { amountOfSalesOrder } from './customerExposure.js';
import { customerLeavesRecord } from './customerRecordWas.js';
import { finishGuard, recordCustomerOverride } from './customerStanding.js';
import type { StandingPass } from './customerStanding.js';
// D00 S1: the one line filler replaced D03's own order filler (legacy mode is that code, moved unchanged).
import { fillLines, anyLineFills } from './lineFill.js';
import { soLineStamps, hasUnitStamp } from './lineCopy.js';
import { PRICE_ORIGINS, REPRICE_LINES_SETTING, unitPriceWarnings, withMove, type FactorMoved, type PriceOrigin, type TypedPriceKept } from './linePrice.js';
import { factorMove, priceDayOf, type FactorMove } from './priceDay.js';
import { STOCK, copiedLine, currencyDecision, decideLines, decideRefill, unitLabelOf, storedSoLines } from './lineDecision.js';
import { stockInLineUnits, stockUnitOf, unitsOn } from './itemUnits.js';
import { ceilMilli, convertedPrice, exactInUnit, factorsOf, inStockUnit, lessExact, namedUnit, priceRounded, stockUnitNamed, whole } from './unitMath.js';
import type { ConvertedPrice } from './unitMath.js';
import type { FilledLine, LineFillInput, LineFillScope } from './lineFill.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { findItem } from '../stock/shared.js';
import { moreThanFree, onHandForLine } from '../stock/itemStock.js';
import { lotsOfOrder, settleAsks, settleOrder } from '../stock/lotAsks.js';
import { applySavedView } from '../customization/views.js';
import { SO_STATUSES, soCanTransition } from './salesOrderEnums.js';
// D235 W0 (US-D03.9): the one chokepoint that derives what an order line has billed.
import { deriveStatus, issuedQty, refreshOrderLines } from './orderInvoiceLink.js';
// D235 W0 (US-D03.11): the one VAT-code chokepoint shared with A12 and B04.
import { needsTaxCode } from '../vat/needsTaxCode.js';
// D235 W0 (US-D03.12): the Leistungsdatum an invoice line from an order states.
import { planSupplyDates } from './orderSupplyDates.js';
import { dateCharges } from './chargeDays.js';
import type { PlannedLine } from './orderSupplyDates.js';
import { AGREED, agreedOfOrderLine } from './agreedPrice.js';
import { salesLineTotals } from './invoice.js';
// D235 W0 (US-D03.13): the invoice note in the customer's language.
import { customerLocale, orderInvoiceNote } from './orderTexts.js';
import type { SoStatus } from './salesOrderEnums.js';
import { isPaymentTermsDays, judgeTermsRule, termsRuleAnswer } from '../setup/paymentTerms.js';
import { getSetting } from '../settings/index.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { ITEM_COSTS_CAPABILITY } from './itemStats.js';
import { billableCeiling, billedExact, committedAtLeast, invoicingPolicy, orderChargeParts, ruleChargeParts, ruleChargePlan, SHIPPING_BILLED_ON_SETTING } from './orderInvoiceLink.js';
import { bookToday } from '../time/day.js';
import { convertEdge, convertsFrom, type ConvertEdge } from '../customization/process/convertTable.js';
import { moveStatus, tryMoveStatus } from '../customization/process/statusDoor.js';
import { liftOnce, REASON_MAX } from './companyRuleOverride.js';
import { callOffOn, closedAgreement, drawsOfOrder, judgeOverAgreed, overAgreed } from './agreementDraw.js';
import { orderTrail, recordConfirmationTakenBack, recordOrderChange, type OrderChange } from './orderTrail.js';
import { dayInput, dayOptions, lineDayFields, lineDaysInput, orderDayFields, WANTED_DATE_SETTING, writeLineDays, type DayOptions, type LineDays } from './orderDays.js';
import { draftFollows } from './draftLineHooks.js';
import { lineGross, type LineDiscount } from './lineAmount.js';
import { aboveLineRefusal, DISCOUNT, saysOtherDiscount, settleDiscount } from './lineDiscount.js';
import { billedNotAsAgreed, discountedOrderLine, discountOfOrderCopy, forOrderLine, orderDiscountAnswer, orderLineNet, partLayer } from './orderDiscount.js';

/** K6: the quote-to-sales-order row of the one convert table (`accepted`). */
const QUOTE_TO_ORDER = convertEdge('quote', 'sales_order') as ConvertEdge;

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
  /** US-D03.37: the day the customer asked for; `expected_on` is the day we promised. */
  wanted_on?: string | null;
  notes: string | null;
  actor: string | null;
  /** D164: the document-level Leistungsdatum carried from the quote; null when none was stated. */
  supply_date?: string | null;
  /** D235 W1 (US-D03.18, US-D03.21): the order's own header, NULL when it names none. */
  customer_reference?: string | null;
  /** US-D03.52: what the order is about, and whether its quote's headings and texts stand on it. */
  title?: string | null;
  quote_texts?: number;
  delivery_address?: string | null;
  payment_terms_days?: number | null;
  payment_terms_rule?: string | null;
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
  /** D00 G1 (US-D00.37, R1): the line's factor to the stock unit, stamped at fill; null: the stock unit. */
  unit_num?: number | null;
  unit_den?: number | null;
  /** D00 S1/G1: the printed unit (G0 stamp) and, with `unit_num`, the line's G1 unit; the price row the fill used. */
  stamp_unit?: string | null;
  price_row_id?: string | null;
  /** D04.2: how the line's price was made (`price_trace`). */
  price_trace_id?: string | null;
  /** V7: the account the line was written with (`writtenAccount.ts`). */
  written_account_id?: string | null;
  /** US-D00.37: where the price came from; null while units are off and on a line from before (`orderPriceOrigin`). */
  price_origin?: string | null;
  /** US-D00.37: 1 for a line that came from the offer, 0 for any other; null as `price_origin` (`fromOffer`). */
  from_offer?: number | null;
  /** D235 W1 (US-D03.24, ord-shipping): 1 for a shipping or packing charge whose VAT follows its goods. */
  ancillary?: number;
  /** US-D03.37: the line's own days, asked for and promised; null follows the order. */
  wanted_on?: string | null;
  promised_on?: string | null;
  /** US-D03.43: the agreement line it was called off from. */
  agreement_line_id?: string | null;
  /** D04.3a: the discount typed on the line (`lineDiscount.ts`); null without one. */
  discount_kind?: string | null;
  discount_value?: number | null;
  discount_qty?: number | null;
  created_at: string;
  /** C02 S5.3: the position of the quote line this line came from. */
  source_line_position?: number | null;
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
  /** US-D03.37: the line's own days, asked for and promised (`sales_orders.line_dates`). */
  wantedOn?: string | null;
  promisedOn?: string | null;
}

export interface CreateSalesOrderInput {
  contactId?: string | null;
  lines?: SoLineInput[];
  currency?: string;
  /** D164: carried from the quote's document-level date; not part of the create verb's schema. */
  supplyDate?: string | null;
  quoteId?: string | null;
  expectedOn?: string | null;
  /** US-D03.48 and D343: why an archived, blocked, paused, no longer active, late or over-limit customer gets this order (audited). */
  overrideReason?: unknown;
  /** US-D03.37: the day the customer asked for (`sales_orders.wanted_date`). */
  wantedOn?: string | null;
  notes?: string | null;
  actor?: string | null;
  idempotencyKey?: string;
  /** D235 W1 (US-D03.18, US-D03.21): the header an order carries to its Lieferschein and invoice. */
  customerReference?: string | null;
  title?: string | null;
  deliveryAddress?: string | null;
  paymentTermsDays?: number | null;
  /** A00 §12: how the order's days are counted; absent keeps, null is plain days. */
  paymentTermsRule?: string | null;
  intro?: string | null;
  outro?: string | null;
}

/** D235 W1 (US-D03.24): a charge line (shipping, packing), from a resolved input or a stored row. */
/** US-D03.48: an order for an archived customer is made with a word (`warn`, default) or asks for a reason (`ask`). */
export const ARCHIVED_CONTACT_SETTING = 'sales_orders.archived_contact';

function chargeLine(l: { ancillary?: boolean | number | undefined }): boolean {
  return l.ancillary === true || l.ancillary === 1;
}

/** Stands in for a charge line's code in the `needs_tax_code` check only; never stored, never invoiced. */
const CHARGE_CODE_PLACEHOLDER = 'follows_goods';


/** The order header fields a create or an update may set, with their column and longest length. */
const HEADER_TEXT: readonly { field: 'title' | 'customerReference' | 'deliveryAddress' | 'intro' | 'outro' | 'notes'; column: string; max: number }[] = [
  { field: 'title', column: 'title', max: 20000 },
  { field: 'customerReference', column: 'customer_reference', max: 100 },
  { field: 'deliveryAddress', column: 'delivery_address', max: 500 },
  { field: 'intro', column: 'intro', max: 20000 },
  { field: 'outro', column: 'outro', max: 20000 },
  { field: 'notes', column: 'notes', max: 2000 },
];

/**
 * D235 W1 (US-D03.18, US-D03.21): validate the header fields a call names and answer the columns to write. An
 * absent field is left alone, `null` (or an empty text) clears it. A text over its length, a Zahlungsfrist outside
 * 0 to 365 days or a Liefertermin that is not a calendar day answers `invalid_input` naming the field. `stored` is the
 * order a patch lands on: a terms rule without days counts the days already there (A00 §12).
 */
export function headerColumns(input: Record<string, unknown>, days: DayOptions, stored?: Record<string, unknown>): Result | { columns: Record<string, string | number | null> } {
  const columns: Record<string, string | number | null> = {};
  for (const h of HEADER_TEXT) {
    const v = input[h.field];
    // US-D03.52: what the order already says is no change, so a long reference of its quote refuses no later edit.
    if (v === undefined || (stored !== undefined && v === stored[h.column])) continue;
    if (v === null) {
      columns[h.column] = null;
      continue;
    }
    if (typeof v !== 'string') return err('invalid_input', { field: h.field, reason: 'a text' });
    const text = h.field === 'customerReference' || h.field === 'title' ? v.trim() : v;
    if (text.length > h.max) return err('invalid_input', { field: h.field, maxLength: h.max });
    columns[h.column] = text.trim() === '' ? null : text;
  }
  if (input.paymentTermsDays !== undefined) {
    if (input.paymentTermsDays !== null && !isPaymentTermsDays(input.paymentTermsDays)) {
      return err('invalid_input', { field: 'paymentTermsDays', reason: 'whole days from 0 to 365' });
    }
    columns.payment_terms_days = input.paymentTermsDays as number | null;
  }
  const terms = judgeTermsRule(
    'paymentTermsRule',
    { days: input.paymentTermsDays as number | null | undefined, rule: input.paymentTermsRule as string | null | undefined },
    { days: (stored?.payment_terms_days as number | null | undefined) ?? null },
  );
  if ('refusal' in terms) return terms.refusal;
  if (terms.write !== undefined) columns.payment_terms_rule = terms.write;
  if (input.expectedOn !== undefined) {
    const d = dayInput(input.expectedOn, 'expectedOn');
    if ('ok' in d) return d;
    columns.expected_on = d.day;
  }
  // US-D03.37: the day the customer asked for, beside the promise.
  if (input.wantedOn !== undefined) {
    if (!days.wanted) return err('setting_off', { setting: WANTED_DATE_SETTING, field: 'wantedOn' });
    const d = dayInput(input.wantedOn, 'wantedOn');
    if ('ok' in d) return d;
    columns.wanted_on = d.day;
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

const NUMBER_PREFIX: Readonly<Record<D03Kind, string>> = {
  sales_order: 'AU',
  delivery_note: 'LS',
  sales_agreement: 'RA',
  stock_request: 'LA',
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
export function nextNumber(ctx: WorkspaceContext, kind: D03Kind, year: string): string {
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
  return formatD03Number(kind, year, value);
}

/** The series of `d03_number_seq`: orders, delivery notes and, each under its own setting, agreements and stock requests. */
export type D03Kind = 'sales_order' | 'delivery_note' | 'sales_agreement' | 'stock_request';

export function formatD03Number(kind: D03Kind, year: string, value: number): string {
  return `${NUMBER_PREFIX[kind]}-${year}-${String(value).padStart(4, '0')}`;
}

/** The highest number a series has used in a year (its counter less one), 0 when none. */
export function usedD03Number(ctx: WorkspaceContext, kind: D03Kind, year: string): number {
  const next = ctx.store.db.prepare('SELECT next_value FROM d03_number_seq WHERE workspace_id = ? AND kind = ? AND year = ?').pluck().get(ctx.workspaceId, kind, year) as number | undefined;
  return (next ?? 1) - 1;
}

/** Let a series go on from `value`, forward only (G04 item 17: a restored company behind the last number of its source). */
export function continueD03Numbers(ctx: WorkspaceContext, kind: D03Kind, year: string, value: number): void {
  ctx.store.db
    .prepare(
      `INSERT INTO d03_number_seq (workspace_id, kind, year, next_value) VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, kind, year) DO UPDATE SET next_value = MAX(next_value, excluded.next_value)`,
    )
    .run(ctx.workspaceId, kind, year, value);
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
  // K6: the derived status through the one status door (a derived move; the same status is a touch).
  if (order !== undefined) moveStatus(ctx, { family: 'sales_order', id: orderId, from: order.status, to: status, derived: true });
  return status;
}

function mapLine(ctx: WorkspaceContext, l: SoLineRow) {
  // G1 re-cut v3.1 (point 5): a stamped line answers its triple, so a client resends it whole with the line id. A line
  // without a stamp answers no key (units off: the view is byte-identical, D278).
  const st = soLineStamps(l);
  return {
    id: l.id,
    ...(hasUnitStamp(st) ? { unit: st.unit, unitNum: st.unitNum, unitDen: st.unitDen } : {}),
    // D00 G1 v4.3 (R1, q1): an L1 line's label, units on only, never the stock unit's G0 print stamp.
    ...unitLabelOf(ctx, l.item_id, l.stamp_unit, l.unit_num),
    itemId: l.item_id,
    description: l.description,
    qty: l.qty,
    unitPriceMinor: l.unit_price_rappen,
    ...orderDiscountAnswer(ctx, l),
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
    // US-D03.43: the agreement line it was called off from; absent on every other line and while the setting is off.
    ...(typeof l.agreement_line_id === 'string' && callOffOn(ctx) ? { agreementLineId: l.agreement_line_id } : {}),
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
    title: o.title ?? null,
    customerReference: o.customer_reference ?? null,
    deliveryAddress: o.delivery_address ?? null,
    paymentTermsDays: o.payment_terms_days ?? null,
    ...termsRuleAnswer('paymentTermsRule', o.payment_terms_rule),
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
    ...goods.map((l) => ({ itemId: l.item_id, netMinor: orderLineNet(ctx, l), taxCode: l.tax_code, supplyDate: day(l) })),
    ...charges.map((c) => ({ itemId: c.line.item_id, netMinor: lineGross(c.qty, c.unitPriceMinor ?? c.line.unit_price_rappen), taxCode: c.taxCode, supplyDate: firstDay })),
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

/** The order's table as a list of rows, only when something stands between its lines. */
function tableView(ctx: WorkspaceContext, order: SalesOrderRow, lines: readonly SoLineRow[]): { table?: unknown[] } {
  const rows = orderTable(ctx, order, lines);
  if (rows.every((r) => r.kind === 'line')) return {};
  return { table: rows.map((r) => (r.kind === 'line' ? { kind: 'line', soLineId: r.line.id } : { kind: r.part.kind, label: r.part.label, body: r.part.body, ...(r.part.hidden ? { hidden: true } : {}) })) };
}

/** `off` (default) or `on`: single lines of a Lieferschein may be taken back (US-D03.40). */
export const REVERSE_LINES_SETTING = 'delivery_notes.reverse_lines';

/** US-D03.40: the lines of each note of an order, so one of them can be taken back; only where the company does that. */
function noteLinesOf(ctx: WorkspaceContext, orderId: string): Map<string, Record<string, unknown>[]> | null {
  if (getSetting<string>(ctx, REVERSE_LINES_SETTING) !== 'on') return null;
  const rows = ctx.store.db
    .prepare(
      `SELECT dl.delivery_note_id AS noteId, dl.id, dl.so_line_id AS soLineId, dl.qty, lot.number AS lotNumber, serial.number AS serialNumber, dl.return_movement_id AS back FROM dn_line dl
         JOIN delivery_note dn ON dn.workspace_id = dl.workspace_id AND dn.id = dl.delivery_note_id
         LEFT JOIN lot ON lot.workspace_id = dl.workspace_id AND lot.id = dl.lot_id
         LEFT JOIN serial ON serial.workspace_id = dl.workspace_id AND serial.id = dl.serial_id
        WHERE dl.workspace_id = ? AND dn.sales_order_id = ? ORDER BY dl.rowid`,
    )
    .all(ctx.workspaceId, orderId) as { noteId: string; back: string | null }[];
  const of = new Map<string, Record<string, unknown>[]>();
  for (const { noteId, back, ...line } of rows) of.set(noteId, [...(of.get(noteId) ?? []), { ...line, takenBack: back !== null }]);
  return of;
}

/** The full order read model: the order, its lines, its delivery notes, and its invoice links. */
export function orderView(ctx: WorkspaceContext, id: string, day: string = today(ctx)): Result {
  const order = readOrder(ctx, id);
  if (order === undefined) return err('not_found', { salesOrderId: id });
  const policy = invoicingPolicy(ctx);
  const days = dayOptions(ctx);
  const notes = ctx.store.db
    .prepare('SELECT id, number, location_id, status, issued_at, shipped_on, artifact_document_id, carrier, tracking_number, tracking_url, packages, weight_grams FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, id) as {
    id: string;
    number: string;
    location_id: string | null;
    status: string;
    issued_at: string | null;
    shipped_on: string | null;
    artifact_document_id: string | null;
    carrier: string | null;
    tracking_number: string | null;
    tracking_url: string | null;
    packages: number | null;
    weight_grams: number | null;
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
  const noteLines = noteLinesOf(ctx, id);
  // A credit note linked to the order's lines counts against the invoice it credits, not as a document of its own.
  return ok({
    salesOrder: { ...mapOrder(order), ...orderDayFields(days, order) },
    // US-D03.51: what a change of this order says it was made on (`sales_order_update.expectedVersion`).
    version: orderVersion(order, readLines(ctx, id)),
    // D235 W1 (US-D03.26): each line's billable open quantity through the one ceiling, so no reader re-derives it.
    lines: readLines(ctx, id).map((l) => ({ ...mapLine(ctx, l), ...lineDayFields(days, l), billableQty: Math.max(0, billableCeiling(policy, l) - l.invoiced_qty), returnedQty: returnedQty(ctx, l.id) })),
    // US-D03.52: the lines with the headings, texts and subtotals between them; absent when there are none.
    ...tableView(ctx, order, readLines(ctx, id)),
    deliveryNotes: notes.map((n) => ({
      id: n.id,
      number: n.number,
      locationId: n.location_id,
      status: n.status,
      issuedAt: n.issued_at,
      shippedOn: n.shipped_on ?? n.issued_at,
      artifactDocumentId: n.artifact_document_id,
      shipping: { carrier: n.carrier, trackingNumber: n.tracking_number, trackingUrl: n.tracking_url, packages: n.packages, weightGrams: n.weight_grams },
      ...(noteLines === null ? {} : { lines: noteLines.get(n.id) ?? [] }),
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
  const res = fillLines(ctx, lines, { verb: 'sales_order', ...scope, explain: true });
  if (!res.ok) return res;
  return ok({ lines: (res as unknown as { lines: FilledLine[] }).lines });
}

/** D04.2: what a filled order line says about its trace: the price was asked just now, else what `from` says, else none. */
function traceOfFill(line: object, currency: string, from: object | undefined): TraceWord {
  const asked = (line as { [PRICED_IN]?: unknown })[PRICED_IN];
  if (asked !== undefined && asked !== null) return newTrace(currency);
  return (from as { [TRACE]?: TraceWord } | undefined)?.[TRACE] ?? NO_TRACE;
}

/** Whether TILL asked the price of a filled order line just now. */
export const askedNow = (line: object): boolean => ((line as { [PRICED_IN]?: unknown })[PRICED_IN] ?? null) !== null;

/** The origin of a line of an edited order: asked just now, else the one it had while its price is the same number, else typed. */
const keptOrigin = (line: { unitPriceMinor: number }, was: { origin: PriceOrigin; priceMinor: number } | null | undefined): PriceOrigin =>
  askedNow(line) ? 'calculated' : was?.priceMinor === line.unitPriceMinor ? was.origin : 'typed';

/**
 * US-D00.37: where a stored order line's price came from. A line from before the column: from the offer its order was made
 * from, calculated while it still holds the price of its trace, else typed.
 */
function orderPriceOrigin(ctx: WorkspaceContext, order: { quote_id: string | null }, l: SoLineRow): PriceOrigin {
  if ((PRICE_ORIGINS as readonly unknown[]).includes(l.price_origin)) return l.price_origin as PriceOrigin;
  if (order.quote_id !== null) return 'source';
  return readTrace(ctx, l.price_trace_id ?? null)?.priceMinor === l.unit_price_rappen ? 'calculated' : 'typed';
}

/**
 * US-D00.37: whether an order line came from the offer its order was made from. The size of its box was agreed there and
 * stays, also when its price is typed over; so this is asked of the line, never of its price.
 */
const fromOffer = (order: { quote_id: string | null }, l: SoLineRow): boolean => (typeof l.from_offer === 'number' ? l.from_offer === 1 : order.quote_id !== null);

/**
 * D04.3a: the discount of each line about to be written (`sent` as the caller sent it, `was` the stored line it is), refused
 * by name on a charge and above the line. An amount is agreed for the quantity its line has now (`forOrderLine`).
 */
function settleOrderDiscounts(
  ctx: WorkspaceContext,
  lines: readonly { quantityMilli: number; unitPriceMinor: number }[],
  sent: readonly unknown[],
  was: readonly (SoLineRow | undefined)[],
  positions: readonly number[],
): { ok: true; discounts: (LineDiscount | null)[]; roundedAway: number[] } | { ok: false; result: Result } {
  const roundedAway: number[] = [];
  const discounts: (LineDiscount | null)[] = [];
  for (const [index, line] of lines.entries()) {
    const position = positions[index] ?? index + 1;
    const stored = was[index];
    const settled = settleDiscount(ctx, line, sent[index], stored === undefined ? undefined : discountedOrderLine(ctx, stored), position);
    if (!settled.ok) return settled;
    if (settled.discount !== null && chargeLine(line as { ancillary?: boolean })) {
      return { ok: false, result: err('discount_not_on_charge', { field: 'discount', position, reason: 'a shipping or packing charge is split over the VAT codes of its goods and takes no discount: lower its price' }) };
    }
    const discount = forOrderLine(settled.discount, line.quantityMilli);
    const refused = aboveLineRefusal(line.quantityMilli, line.unitPriceMinor, discount, position);
    if (refused !== null) return { ok: false, result: refused };
    if (settled.roundedAway) roundedAway.push(position);
    discounts.push(discount);
  }
  return { ok: true, discounts, roundedAway };
}

// --- Verbs -------------------------------------------------------------------------------------

/**
 * US-D03.1: draft a sales order with resolved, frozen lines. Posts nothing. A EUR order snapshots the
 * CHF/txn `fx_rate` for the §H-FX trace when a rate is on record (never a refusal at order time: A11
 * resolves the authoritative conversion at issue). An order with zero lines is a legal draft; `confirm`
 * is what refuses an empty order.
 */
export function createSalesOrder(
  ctx: WorkspaceContext,
  input: CreateSalesOrderInput,
  internal?: { priceRows?: readonly (string | null | undefined)[]; customer?: Pick<CustomerWord, 'overrideCustomer' | 'allowMoreThanAgreed'> },
): Result {
  const contactId = input.contactId ?? null;
  if (contactId !== null) {
    // A retry answers the first order, also when the customer was archived in between (§H-IDEMPOTENT).
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_create');
      if (replay !== undefined) return replay;
    }
    const c = ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, contactId) as { id: string } | undefined;
    if (c === undefined) return err('invalid_reference', { field: 'contactId', contactId });
    // K2 integration critic 23.11.2026 (probes P2/P4): an order on a merged tombstone could never be
    // invoiced (createDocument refuses the tombstone) nor follow a later merge (already_merged). It is
    // refused here naming the survivor, the same answer createDocument gives. salesOrderFromQuote
    // writes its order through this function, so the conversion is held by the same guard.
    const merged = contactDocumentGuard(ctx, contactId, undefined, { archivedPasses: true });
    if (merged !== null && 'ok' in merged) return merged;
  }
  // D235 W1 (US-D03.21): the header fields are validated before anything else is resolved, and so are the days
  // (US-D03.37), of the order and of each line.
  const days = dayOptions(ctx);
  const header = headerColumns(input as unknown as Record<string, unknown>, days);
  if ('ok' in header) return header;
  const lineDays: LineDays[] = [];
  for (const [index, l] of (input.lines ?? []).entries()) {
    const d = lineDaysInput(days, l ?? {}, `lines[${index}]`);
    if ('ok' in d) return d;
    lineDays.push(d.days);
  }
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
  // D00 G1 v4.4: every line through THE decider (`lineDecision.ts`); a copied line arrives decided already.
  const decidedLines = decideLines(ctx, [], (input.lines ?? []) as unknown as Record<PropertyKey, unknown>[], { idKey: 'soLineId', context: 'create', scope: { supplyDate: input.supplyDate ?? null, documentDate: orderDate } });
  if (!decidedLines.ok) return decidedLines.result;
  const resolvedLines = resolveLines(ctx, decidedLines.lines as unknown as SoLineInput[], {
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
    // D00 G1 (R1, critic F1): the price row a copied quote line keeps (E1), the engine's and never a caller's: it
    // arrives only through `internal`, as the stamp it is; a line the fill priced keeps the row the fill answered.
    ...(typeof internal?.priceRows?.[index] === 'string' && (line as { priceRowId?: unknown }).priceRowId === undefined ? { priceRowId: internal.priceRows[index] } : {}),
    // D04.2: the trace of a price asked just now, else the one the copied line had (a symbol: the engine's own).
    [TRACE]: traceOfFill(line, currency, inputLines[index]),
    ...writtenOf(inputLines[index]),
    priceOrigin: (askedNow(line) ? 'calculated' : input.quoteId != null ? 'source' : 'typed') as PriceOrigin,
    fromOffer: input.quoteId != null,
  }));
  // D235 W0 (US-D03.11): in a VAT-registered book every line carries a code (the item's default was filled
  // above when the line named none); a free-text line without one would bill 0 %. A charge line is exempt from
  // this check by position (its code follows its goods at the invoice), so the positions stay the caller's.
  const missingCode = needsTaxCode(ctx, lines.map((l) => (chargeLine(l) ? { taxCode: CHARGE_CODE_PLACEHOLDER } : l)), input.quoteId != null ? { quoteId: input.quoteId } : {}, orderDate);
  if (missingCode) return missingCode;

  const settled = settleOrderDiscounts(ctx, lines, inputLines, [], []);
  if (!settled.ok) return settled.result;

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
    const createdLineIds: string[] = [];
    lines.forEach((line, index) => {
      const soLineId = ctx.ids.next('soline');
      createdLineIds.push(soLineId);
      insertSoLine(ctx, {
        ...(line as unknown as FilledLine),
        id: soLineId,
        salesOrderId: id,
        itemId: line.itemId,
        description: line.description,
        qty: line.quantityMilli,
        unitPriceRappen: line.unitPriceMinor,
        fxRate,
        taxCode: line.taxCode,
        sort: index + 1,
        supplyDate: line.supplyDate,
        sourceLinePosition: line.sourceLinePosition,
        supplyPeriodEnd: line.supplyPeriodEnd,
        createdAt: at,
        ancillary: chargeLine(line),
        priceOrigin: line.priceOrigin,
        fromOffer: line.fromOffer,
        discount: settled.discounts[index] ?? null,
      });
      writeLineDays(ctx, soLineId, lineDays[index] ?? {});
    });
    // D00 US-D00.56: each line keeps the cost of the day it was created (the order margin reads the stamp).
    stampSoLines(ctx, createdLineIds);
    const said = judgeOrderCustomer(ctx, id, { ...internal?.customer, overrideReason: input.overrideReason });
    const answer = orderView(ctx, id, orderDate);
    return { ...answer, ...passWarnings(answer, said) } as Result;
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return orAborted(() => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_create', run));
  }
  return orAborted(() => ctx.store.tx(run));
}

/** What a call says about the customer, and whether its reason was asked for by the agreement too (US-D03.43). */
interface CustomerWord {
  overrideCustomer?: unknown;
  overrideReason?: unknown;
  allowMoreThanAgreed?: unknown;
}

/**
 * D343 (C00 §2d): may this customer still order? Asked once the order's lines are written, because only then is its
 * gross amount exact (a charge takes its goods' codes); a refusal rolls the whole order back, its number included.
 */
function judgeOrderCustomer(ctx: WorkspaceContext, orderId: string, word: CustomerWord): unknown[] {
  const order = readOrder(ctx, orderId) as SalesOrderRow;
  if (order.contact_id === null) return [];
  const contactId = order.contact_id;
  // One reason never answers a question nobody was shown: said for more than was agreed, it needs the customer named too.
  const elsewhere = word.allowMoreThanAgreed === true && word.overrideCustomer !== true;
  const reason = elsewhere ? undefined : word.overrideReason;
  const archived = readContact(ctx, contactId)?.archived === 1;
  // US-D03.48: `warn` makes the order without a reason and keeps one that is given; `ask` wants it. Asked in one question with
  // the customer's own state, so the refusal names both.
  const asks = getSetting<string>(ctx, ARCHIVED_CONTACT_SETTING) === 'ask';
  const guard = contactDocumentGuard(ctx, contactId, reason, {
    archivedPasses: !asks && (typeof reason !== 'string' || reason.trim() === ''),
    ask: { document: 'order', amount: () => amountOfSalesOrder(ctx, order) },
  });
  if (guard !== null && 'ok' in guard) {
    throw new SalesOrderAbort({
      ...guard,
      ...(elsewhere && 'overrideWith' in guard ? { overrideWith: 'overrideCustomer, overrideReason' } : {}),
      ...(!guard.ok && guard.error === 'contact_archived' ? { setting: ARCHIVED_CONTACT_SETTING } : {}),
    } as Result);
  }
  // `warn` asked nothing, so a reason given for more than was agreed is kept with the archived customer too (US-D03.48).
  const beside = elsewhere && archived && typeof word.overrideReason === 'string' ? word.overrideReason.trim() : '';
  if (beside.length > OVERRIDE_REASON_MAX) throw new SalesOrderAbort(err('invalid_input', { field: 'overrideReason', maxLength: OVERRIDE_REASON_MAX }));
  const kept = guard?.archivedOverride ?? (beside === '' ? null : beside);
  if (kept !== null) recordArchivedContactOverride(ctx, { contactId, documentId: orderId, reason: kept, entityKind: 'sales_order' });
  recordCustomerOverride(ctx, { contactId, kind: 'sales_order', id: orderId, label: 'Auftrag', pass: guard?.standing ?? null });
  return [...(guard?.standing?.warnings ?? []), ...(archived ? [{ code: 'contact_archived', contactId }] : [])];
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
  input: { quoteId?: string; positions?: number[]; overrideReason?: unknown; idempotencyKey?: string },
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
    // K6: the source status comes from the one convert table (`quote` to `sales_order`: `accepted`, as before).
    const plan = planConversion(ctx, fresh, 'sales_order', QUOTE_TO_ORDER.from[0] as 'accepted', input.positions, () =>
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
      // D00 G1 v4.1 (E1): the copy's decision (`copyLine`): the quote line's stamp and price, kept.
      ...decidedKeysOf(l),
      // D04.2: the order line keeps how the quote line's price was made.
      [TRACE]: l[TRACE],
      ...writtenOf(l),
      // D04.3a: and the discount the quote gave it.
      ...(l[DISCOUNT] != null ? { [DISCOUNT]: l[DISCOUNT] } : {}),
    })) as SoLineInput[];
    // ... and the document-level one, so the invoice this order becomes posts at the quote's dates.
    // D235 W1 (US-D03.18, use-header-carry): the quote's header and footer text travel with it, and (US-D03.52) its title,
    // the customer's reference and what stands between its lines. It names no delivery address or terms of its own: the
    // order then takes the contact's, as an invoice does.
    const texts = ctx.store.db.prepare('SELECT intro, outro, title, customer_reference FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, quoteId) as
      | { intro: string | null; outro: string | null; title: string | null; customer_reference: string | null }
      | undefined;
    const carry = carriesQuoteTexts(ctx);
    const createInput: CreateSalesOrderInput = {
      contactId: fresh.contact_id,
      lines,
      currency: fresh.currency,
      quoteId,
      supplyDate: fresh.supply_date ?? null,
      ...(texts?.intro != null ? { intro: texts.intro } : {}),
      ...(texts?.outro != null ? { outro: texts.outro } : {}),
      overrideReason: input.overrideReason,
    };
    const created = createSalesOrder(ctx, createInput, { priceRows: plan.lines.map((l) => l.priceRowId) });
    if (!created.ok) throw new ConversionAbort(created);
    if (!markConverted(ctx, fresh)) throw new ConversionAbort(alreadyConvertedNow(ctx, fresh));
    if (!carry) return created;
    // Written as the quote has them: a quote's title and reference know no longest length, and none refuses the order.
    const orderId = (created as unknown as { salesOrder: { id: string } }).salesOrder.id;
    writeHeader(ctx, orderId, { title: texts?.title ?? null, customer_reference: texts?.customer_reference ?? null, quote_texts: 1 });
    return { ...created, ...orderView(ctx, orderId) } as Result;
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
  input: { salesOrderId?: string; allowMoreThanFree?: unknown; overrideCustomer?: unknown; overrideReason?: unknown; idempotencyKey?: string },
): Result {
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => confirmSalesOrderLocked(ctx, input));
}

function confirmSalesOrderLocked(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; allowMoreThanFree?: unknown; overrideCustomer?: unknown; overrideReason?: unknown; idempotencyKey?: string },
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
  const stockItems = lines.filter((l) => lineIsStockTracked(ctx, l)).map((l) => l.item_id as string);

  const run = (): Result => {
    // D343: a draft from before a block is asked about it here, and the limit counts with the lines it is confirmed with.
    const standing = finishOrder(ctx, order.contact_id, input, { amount: () => amountOfSalesOrder(ctx, order), entity: { kind: 'sales_order', id: order.id } });
    const oversold = judgeOversell(ctx, order.id, stockItems, input);
    for (const line of lines) {
      if (lineIsStockTracked(ctx, line)) {
        ctx.store.db
          .prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?')
          .run(backlogOf(ctx, line, line.qty), ctx.workspaceId, line.id);
      } else {
        // A service line is delivered on confirmation: no shelf, no movement (OP2 untouched).
        ctx.store.db
          .prepare('UPDATE so_line SET delivered_qty = qty, backorder_qty = 0 WHERE workspace_id = ? AND id = ?')
          .run(ctx.workspaceId, line.id);
      }
    }
    applyDerivedStatus(ctx, order.id);
    retakeBacklogs(ctx, stockItems);
    if (order.contact_id !== null) recordCustomerOverride(ctx, { contactId: order.contact_id, kind: 'sales_order', id: order.id, label: 'Auftrag', pass: standing });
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
      ...warningsOf(oversold.items.length > 0 ? [{ code: 'more_than_free', items: oversold.items }] : [], standing),
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return orAborted(() => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_confirm', run));
  }
  return orAborted(() => ctx.store.tx(run));
}

/** What stands on a confirmation and keeps it from being taken back (US-D03.56), in the order the refusal names it. */
export type FollowedBy = 'delivery_note' | 'invoice' | 'purchase' | 'accrual' | 'remainder_closed' | 'confirmation_paper';

/**
 * Everything that followed the confirmation of this order, each with the records a reader looks at next. Pure read. A note
 * and an invoice count as long as they are on record, a reversed or cancelled one too: they name the lines of the order,
 * and a draft's lines are written anew on the next edit. A deleted draft left no row.
 */
function followedConfirmation(ctx: WorkspaceContext, order: SalesOrderRow): { by: FollowedBy; ids: string[]; numbers: string[] }[] {
  const out: { by: FollowedBy; ids: string[]; numbers: string[] }[] = [];
  const found = (by: FollowedBy, sql: string, ...params: string[]): void => {
    const rows = ctx.store.db.prepare(sql).all(...params) as { id: string; number: string | null }[];
    if (rows.length > 0) out.push({ by, ids: rows.map((r) => r.id), numbers: rows.flatMap((r) => (r.number === null ? [] : [r.number])) });
  };
  found('delivery_note', 'SELECT id, number FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? ORDER BY created_at, rowid', ctx.workspaceId, order.id);
  // Any document an order line is linked to: a draft and a cancelled one count, a deleted draft took its links with it.
  found(
    'invoice',
    `SELECT DISTINCT d.id, d.number FROM so_line_invoice l
       JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
       JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
      WHERE l.workspace_id = ? AND sl.sales_order_id = ? ORDER BY d.created_at, d.id`,
    ctx.workspaceId,
    order.id,
  );
  // The direct delivery ordered for it, and the purchase request raised for one of its lines.
  found(
    'purchase',
    `SELECT id, number FROM purchase_order WHERE workspace_id = ? AND sales_order_id = ? AND status <> 'cancelled'
     UNION ALL
     SELECT r.id, r.number FROM requisition_source s
       JOIN requisition r ON r.workspace_id = s.workspace_id AND r.id = s.requisition_id
       JOIN so_line sl ON sl.workspace_id = s.workspace_id AND sl.id = s.source_id
      WHERE s.workspace_id = ? AND s.source_kind = 'sales_order_line' AND sl.sales_order_id = ? AND r.status NOT IN ('cancelled', 'rejected')`,
    ctx.workspaceId,
    order.id,
    ctx.workspaceId,
    order.id,
  );
  // The year-end accrual of what it delivered (`yearEndAccrual.ts` writes the reference).
  const ref = `sales_order:${order.id}:`;
  const accruals = ctx.store.db
    .prepare("SELECT id FROM accrual WHERE workspace_id = ? AND substr(source_ref, 1, ?) = ? AND status IN ('draft', 'posted') ORDER BY rowid")
    .all(ctx.workspaceId, ref.length, ref) as { id: string }[];
  if (accruals.length > 0) out.push({ by: 'accrual', ids: accruals.map((a) => a.id), numbers: [] });
  if (order.closed_at != null) out.push({ by: 'remainder_closed', ids: [], numbers: [] });
  // The Auftragsbestätigung was filed (every send files it first) or sent: the paper says the order is confirmed.
  if (order.confirmation_file_id != null || order.confirmation_sent_at != null) {
    out.push({ by: 'confirmation_paper', ids: order.confirmation_file_id == null ? [] : [order.confirmation_file_id], numbers: [] });
  }
  return out;
}

/**
 * US-D03.56: take the confirmation of an order back, so that it is a draft again. Only while NOTHING followed it: a
 * delivery note or a document billed from it (reversed and cancelled ones too), a purchase raised for it, a year-end accrual, a struck remainder or a
 * filed or sent Auftragsbestätigung refuses `confirmation_followed` (`reason` the first, `followedBy` all of them), and
 * nothing is written. An order in another state than a confirmation leaves is refused `invalid_transition`.
 *
 * It undoes what `confirmSalesOrderLocked` wrote and nothing else: the status, who confirmed and when, the service lines
 * delivered on confirmation, and the backlog of this order and of those waiting behind it. What an order promises is
 * read off its status, so the goods are free again by themselves. With no note, invoice or live direct delivery, every
 * delivered quantity left IS the confirmation's own; a line is never asked whether its article keeps stock TODAY.
 * The records stay: the number, the reasons and the notes about the customer, a hold, the trail with both acts. The
 * reasons given until now no longer answer for this order (`answersFor`), so confirming it again asks again.
 */
export function unconfirmSalesOrder(ctx: WorkspaceContext, input: { salesOrderId?: string; idempotencyKey?: string }): Result {
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => unconfirmSalesOrderLocked(ctx, input));
}

function unconfirmSalesOrderLocked(ctx: WorkspaceContext, input: { salesOrderId?: string; idempotencyKey?: string }): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'sales_order_unconfirm');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  // What followed is judged first: an invoiced order says that it is billed, not only that its status is wrong.
  const followed = order.status === 'draft' || order.status === 'cancelled' ? [] : followedConfirmation(ctx, order);
  const first = followed[0];
  if (first !== undefined) return err('confirmation_followed', { salesOrderId: order.id, reason: first.by, followedBy: followed });
  if (!soCanTransition(order.status, 'draft')) return err('invalid_transition', { from: order.status, to: 'draft', salesOrderId: order.id });

  const run = (): Result => {
    const at = ctx.clock.now();
    recordConfirmationTakenBack(ctx, order.id, { at: order.confirmed_at ?? null, by: order.confirmed_by ?? null }, at);
    moveStatus(ctx, { family: 'sales_order', id: order.id, from: order.status, to: 'draft', set: { confirmed_at: null, confirmed_by: null } });
    ctx.store.db.prepare('UPDATE so_line SET delivered_qty = 0, backorder_qty = 0 WHERE workspace_id = ? AND sales_order_id = ?').run(ctx.workspaceId, order.id);
    retakeBacklogs(ctx, stockItemsOf(ctx, order.id));
    return ok({ ...(orderView(ctx, order.id, bookToday(ctx, at)) as unknown as Record<string, unknown>), unconfirmedOrderId: order.id });
  };
  return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_unconfirm', run) : ctx.store.tx(run);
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
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => cancelSalesOrderLocked(ctx, input));
}

function cancelSalesOrderLocked(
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
  const billed = readLines(ctx, order.id).filter((l) => committedAtLeast(ctx, l.id) > 0);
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
    // K6: the cancel through the one status door (`soCanTransition`, judged above on the same row).
    moveStatus(ctx, {
      family: 'sales_order',
      id: order.id,
      from: order.status,
      to: 'cancelled',
      set: { cancel_reason: cancelReason, cancelled_at: cancelledAt, cancelled_by: ctx.actor },
    });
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
    // K6: each draft note is voided through the one status door (`draft -> cancelled`, DN_TRANSITIONS).
    const draftNotes = ctx.store.db
      .prepare("SELECT id FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? AND status = 'draft' ORDER BY rowid")
      .all(ctx.workspaceId, order.id) as { id: string }[];
    let voided = 0;
    for (const n of draftNotes) {
      if (tryMoveStatus(ctx, { family: 'delivery_note', id: n.id, from: 'draft', to: 'cancelled' }).moved) voided += 1;
    }
    settleOrder(ctx, order.id, 'order_ended');
    retakeBacklogs(ctx, stockItemsOf(ctx, order.id));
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
  return ctx.store.tx(() => setOrderHold(ctx, 'sales_order_hold', input));
}

export function releaseSalesOrder(ctx: WorkspaceContext, input: { salesOrderId?: string; reason?: unknown; idempotencyKey?: string }): Result {
  return ctx.store.tx(() => setOrderHold(ctx, 'sales_order_release', input));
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
  /** D01 §13: one audited exception from `stock.oversell` = refuse. */
  allowMoreThanFree?: unknown;
  /** US-D03.43: one audited exception from `sales_orders.call_off_over` = refuse. */
  allowMoreThanAgreed?: unknown;
  overrideReason?: unknown;
  /** US-D03.51: the `version` the caller read with the order; another one now is refused `order_changed`. */
  expectedVersion?: unknown;
  /** D343: a confirmed order that grows for a customer who is blocked or over the limit, with `overrideReason`. */
  overrideCustomer?: unknown;
}

export { REASON_MAX };

/** A required, audited reason: trimmed, 1 to 500 characters, else `invalid_input` naming the field. */
export function auditedReason(reason: unknown): string | Result {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length === 0) return err('invalid_input', { field: 'reason', reason: 'required' });
  if (text.length > REASON_MAX) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });
  return text;
}

/**
 * The backlog of a stock line in thousandths: what of `openQty` the shelf does not cover, in whole units of the line (30
 * pieces cover 2 boxes of 12). Never more than what is open: a shelf below zero (US-D03.46) is short for the warehouse, and
 * purchasing counts that by itself, but this customer waits for no more than was ordered.
 */
export function backlogOf(ctx: WorkspaceContext, line: SoLineRow, openQty: number): number {
  const openUnits = Math.max(0, Math.floor(openQty / 1000));
  const covered = Math.max(0, stockInLineUnits(line, onHandForLine(ctx, { ...line, item_id: line.item_id as string })));
  return Math.max(0, openUnits - covered) * 1000;
}

/**
 * Re-take a line's backorder snapshot (stock lines: open units minus D01 on-hand) and deliver a service line at
 * once (as confirm does), within the caller's transaction.
 */
export function retakeLine(ctx: WorkspaceContext, lineId: string): void {
  const line = ctx.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, lineId) as SoLineRow | undefined;
  if (line === undefined) return;
  if (lineIsStockTracked(ctx, line)) {
    ctx.store.db.prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?').run(backlogOf(ctx, line, line.qty - line.delivered_qty), ctx.workspaceId, line.id);
  } else {
    ctx.store.db.prepare('UPDATE so_line SET delivered_qty = qty, backorder_qty = 0 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, line.id);
  }
}

export function stockItemsOf(ctx: WorkspaceContext, orderId: string): string[] {
  return readLines(ctx, orderId).filter((l) => lineIsStockTracked(ctx, l)).map((l) => l.item_id as string);
}

/**
 * D01 §13: with `sales_orders.backorder_after_reserved` on, one order's change moves what is left for the orders served
 * after it, so the backlog of every open line of the same items is taken again. Off it does nothing.
 */
export function retakeBacklogs(ctx: WorkspaceContext, itemIds: readonly string[]): void {
  if (getSetting<boolean>(ctx, 'sales_orders.backorder_after_reserved') !== true) return;
  const open = ctx.store.db.prepare(
    `SELECT l.id AS id FROM so_line l JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
      WHERE l.workspace_id = ? AND l.item_id = ? AND o.status NOT IN ('draft', 'cancelled') AND l.qty > l.delivered_qty`,
  );
  for (const itemId of new Set(itemIds)) {
    for (const l of open.all(ctx.workspaceId, itemId) as { id: string }[]) retakeLine(ctx, l.id);
  }
}

/** The ask for one exception from `stock.oversell` = refuse (D172, D287), on a confirm and on an update alike. */
interface OversellAsk {
  allowMoreThanFree?: unknown;
  overrideReason?: unknown;
}

/** D01 §13: `stock.oversell`, inside the write. A refusal takes the whole act back; an exception is recorded. */
function judgeOversell(ctx: WorkspaceContext, orderId: string, itemIds: readonly string[], ask: OversellAsk): ReturnType<typeof moreThanFree> {
  const oversold = moreThanFree(ctx, orderId, itemIds);
  if (oversold.mode !== 'refuse' || oversold.items.length === 0) return oversold;
  const decided = liftOnce(ctx, { field: 'allowMoreThanFree', asked: ask.allowMoreThanFree, reason: ask.overrideReason }, err('more_than_free', { salesOrderId: orderId, items: oversold.items }));
  if ('refusal' in decided) throw new SalesOrderAbort(decided.refusal);
  // The whole reason: the audit log is the only place that keeps it.
  appendAuditLog(
    { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
    { entityKind: 'sales_order', entityId: orderId, action: `more_than_free: ${decided.reason}`, actor: ctx.actor, at: ctx.clock.now() },
  );
  return oversold;
}

/** D343: the second question about the customer, on an order that is confirmed or grows after it. Throws the refusal. */
function finishOrder(
  ctx: WorkspaceContext,
  contactId: string | null,
  input: { overrideCustomer?: unknown; overrideReason?: unknown },
  ask: Pick<Parameters<typeof finishGuard>[1]['ask'], 'amount' | 'entity' | 'counted'>,
): StandingPass | null {
  if (contactId === null) return null;
  const judged = finishGuard(ctx, { contactId, ask: { document: 'order', ...ask }, overrideCustomer: input.overrideCustomer, overrideReason: input.overrideReason });
  if ('refusal' in judged) throw new SalesOrderAbort(judged.refusal);
  return judged.pass;
}

const warningsOf = (own: readonly unknown[], pass: StandingPass | null): { warnings?: unknown[] } => {
  const all = [...own, ...(pass?.warnings ?? [])];
  return all.length > 0 ? { warnings: all } : {};
};

/** The write, with a refusal thrown inside it answered instead of thrown on. */
function orAborted(run: () => Result): Result {
  try {
    return run();
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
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
  // D00 G1 v4.5 (r8 critic m1, design v4.1 m2): the stored lines are read and decided INSIDE the write transaction, so
  // a second process on the book file can never change them between the decision and the write. A refusal writes
  // nothing and is never memoised (the memo is written only by the write itself, inside).
  return orAborted(() => ctx.store.tx(() => updateSalesOrderLocked(ctx, input)));
}

/** US-D03.51: a change made on an order that somebody else changed meanwhile is refused, when the caller says what it read. */
export function changedSince(ctx: WorkspaceContext, order: SalesOrderRow, expected: unknown): Result | null {
  if (expected === undefined) return null;
  if (typeof expected !== 'string' || expected.length === 0) return err('invalid_input', { field: 'expectedVersion' });
  const version = orderVersion(order, readLines(ctx, order.id));
  return version === expected ? null : err('order_changed', { salesOrderId: order.id, expectedVersion: expected, version });
}

function updateSalesOrderLocked(ctx: WorkspaceContext, input: UpdateSalesOrderInput): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'sales_order_update');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  const changed = changedSince(ctx, order, input.expectedVersion);
  if (changed !== null) return changed;
  if (order.status === 'cancelled') return err('invalid_transition', { from: order.status, to: 'updated', salesOrderId: order.id });
  const draft = order.status === 'draft';
  if (!draft && getSetting<string>(ctx, EDIT_AFTER_CONFIRM_SETTING) !== 'remainder') {
    return err('invalid_transition', { from: order.status, to: 'updated', salesOrderId: order.id, setting: EDIT_AFTER_CONFIRM_SETTING, value: 'locked' });
  }
  const days = dayOptions(ctx);
  const header = headerColumns(input as unknown as Record<string, unknown>, days, order as unknown as Record<string, unknown>);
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
      const merged = contactDocumentGuard(ctx, contactId, undefined, { archivedPasses: true });
      if (merged !== null && 'ok' in merged) return merged;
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
  let newLines: { itemId: string | null; description: string | null; quantityMilli: number; unitPriceMinor: number; taxCode: string | null; supplyDate: string | null; supplyPeriodEnd?: string | null; ancillary?: boolean; sourceLinePosition?: number | null; priceOrigin: PriceOrigin }[] = [];
  let replaceAll = false;
  // US-D03.37: the days of each line to write, in the order of `newLines`, and those a confirmed line changes.
  const newDays: LineDays[] = [];
  // US-D03.43: the agreement line a kept line was called off from, in the order of `newLines`. Another item, customer or
  // currency is not what was agreed: the line leaves the agreement and gives its quantity back.
  const calledFrom: (string | null)[] = [];
  const dayChanges: { id: string; days: LineDays }[] = [];
  // D04.2: a line that stays keeps how its price was made, while the order keeps its customer and its currency.
  const sameBuyer = contactId === order.contact_id && currency === order.currency;
  const keptTraces: TraceWord[] = [];
  /** US-D00.37: the origin a kept line had, taken again while its price is neither asked nor another one. */
  const keptOrigins: ({ origin: PriceOrigin; priceMinor: number } | null)[] = [];
  /** US-D00.37: whether a kept line still is the one the offer named: the same article in the same unit. */
  const keptOffered: boolean[] = [];
  // D04.3a: what the caller sent, the stored line it is and its position, beside `toResolve`.
  const said: { sent: unknown; was: SoLineRow | undefined; position: number }[] = [];
  let newDiscounts: (LineDiscount | null)[] = [];
  let roundedAway: number[] = [];
  const follows = getSetting<string>(ctx, REPRICE_LINES_SETTING) !== 'keep';
  const factorMoved: FactorMoved[] = [];
  const typedKept: TypedPriceKept[] = [];
  const repricedFrom = new Map<number, { lineId: string; position: number; beforeMinor: number }>();
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines)) return err('invalid_input', { field: 'lines', reason: 'a list' });
    const toResolve: SoLineInput[] = [];
    // US-D03.52: a kept line keeps the line of the quote it came from, so the quote's headings stay above it.
    const cameFrom: (number | null)[] = [];
    const seen = new Set<string>();
    // D00 G1 v4.4: a line is decided against the stored line whose soLineId it sends, exactly, never the line at its
    // position (`lineDecision.ts`). With `items.units` on, an unknown soLineId is refused `line_id_unknown`; with it
    // off, `invalid_input` as before (D278).
    const on = unitsOn(ctx);
    for (const [index, l] of input.lines.entries()) {
      const id = l?.soLineId;
      const stated = lineDaysInput(days, l ?? {}, `lines[${index}]`);
      if ('ok' in stated) return stated;
      if (id !== undefined) {
        const was = typeof id === 'string' ? byId.get(id) : undefined;
        if (was === undefined && on) {
          return err('line_id_unknown', { field: `lines[${index}].soLineId`, position: index + 1, lineId: id, reason: 'the id names no line of this order: read the order and send the ids it answers, or leave the id out for a new line' });
        }
        if (was === undefined || seen.has(was.id)) return err('invalid_input', { field: `lines[${index}].soLineId`, soLineId: id });
        seen.add(was.id);
        if (!draft) {
          // A confirmed line: only its quantity moves, never below what was delivered or committed to an invoice.
          const qty = l.quantityMilli ?? was.qty;
          if (typeof qty !== 'number' || !Number.isInteger(qty) || qty <= 0) return err('invalid_qty', { field: `lines[${index}].quantityMilli`, qty });
          if (lineIsStockTracked(ctx, was) && qty % 1000 !== 0) return err('invalid_qty', { field: `lines[${index}].quantityMilli`, qty, reason: 'whole units' });
          const floor = Math.max(was.delivered_qty, committedAtLeast(ctx, was.id));
          if (qty < floor) {
            return err('below_fulfilled', { field: `lines[${index}].quantityMilli`, soLineId: was.id, quantityMilli: qty, deliveredQty: was.delivered_qty, invoicedQty: was.invoiced_qty, minQuantityMilli: floor });
          }
          const other = saysOtherDiscount(l.discount, discountedOrderLine(ctx, was), qty, index + 1);
          if (!other.ok) return other.result;
          if (other.other) return err('invalid_transition', { from: order.status, to: 'updated', field: 'discount', position: index + 1, soLineId: was.id, salesOrderId: order.id });
          if (qty !== was.qty) qtyChanges.push({ line: was, qty });
          if (Object.keys(stated.days).length > 0) dayChanges.push({ id: was.id, days: stated.days });
          continue;
        }
        // A draft line kept by id: the field merge (description, VAT code, dates) is the order's own. The unit and the
        // price are THE decider's (units on); units off (D278) an unchanged item keeps its frozen price, as on develop.
        const sameItem = (l.itemId ?? was.item_id) === was.item_id;
        cameFrom.push(was.source_line_position ?? null);
        calledFrom.push(sameBuyer && sameItem ? (was.agreement_line_id ?? null) : null);
        // The line is written anew, so its stored days travel, also while a setting hides them.
        newDays.push({ wanted_on: was.wanted_on ?? null, promised_on: was.promised_on ?? null, ...stated.days });
        said.push({ sent: l, was, position: index + 1 });
        // «gilt ab» (US-D00.37): a line whose day moves over a change of its unit counts what the unit holds on the new day.
        // A calculated price is asked again, a typed one stays. A line that came from an offer, or that stays with the
        // agreement it was called off from (US-D03.43), keeps what was agreed: unit, factor and price.
        const origin = orderPriceOrigin(ctx, order, was);
        const kept = sameItem && sameUnitAsStored(l, was);
        const offered = kept && fromOffer(order, was);
        const agreed = offered || (kept && sameBuyer && was.agreement_line_id != null);
        const restated = l.unitPriceMinor === undefined || l.unitPriceMinor === was.unit_price_rappen;
        const asks = (restated && origin === 'calculated') || (l.fillFromItem === true && l.unitPriceMinor === undefined);
        // A kept price is a number in the old currency: in another one the line is left to the decider, which refuses it by name.
        const priceless = !asks && l.unitPriceMinor === undefined && currency !== order.currency;
        const move = kept && follows && !agreed && !priceless ? orderLineMove(ctx, was, l.supplyDate, order.supply_date ?? null, editDay) : null;
        const asked = move !== null && asks;
        if (move !== null) {
          factorMoved.push({ lineId: was.id, position: index + 1, ...move });
          if (asked) repricedFrom.set(toResolve.length, { lineId: was.id, position: index + 1, beforeMinor: was.unit_price_rappen });
          else if (restated) typedKept.push({ lineId: was.id, position: index + 1, priceMinor: was.unit_price_rappen, fromUnit: move.unit, toUnit: move.unit });
        }
        toResolve.push({
          soLineId: was.id,
          itemId: l.itemId !== undefined ? l.itemId : was.item_id,
          description: l.description !== undefined ? l.description : was.description,
          quantityMilli: l.quantityMilli ?? was.qty,
          ...(asked ? {} : l.unitPriceMinor !== undefined ? { unitPriceMinor: l.unitPriceMinor } : (!on && sameItem) || (move !== null && !asked) ? { unitPriceMinor: was.unit_price_rappen } : {}),
          // A fill on a kept line re-prices it for its own stamp (B3), units on; units off the line keeps its frozen
          // price and text as on develop, which never filled a line named by its soLineId (D278).
          ...((on && l.fillFromItem === true) || asked ? { fillFromItem: true } : {}),
          ...(l.unit !== undefined ? { unit: l.unit } : {}),
          ...(l.unitNum !== undefined ? { unitNum: l.unitNum } : {}),
          ...(l.unitDen !== undefined ? { unitDen: l.unitDen } : {}),
          ...(move !== null ? { unit: move.unit, unitNum: move.to.num, unitDen: move.to.den } : {}),
          ...(l.taxCode !== undefined ? { taxCode: l.taxCode } : sameItem && was.tax_code !== null ? { taxCode: was.tax_code } : {}),
          ...(l.supplyDate !== undefined ? { supplyDate: l.supplyDate } : was.supply_date != null ? { supplyDate: was.supply_date } : {}),
          ...(l.supplyPeriodEnd !== undefined ? { supplyPeriodEnd: l.supplyPeriodEnd } : was.supply_period_end != null ? { supplyPeriodEnd: was.supply_period_end } : {}),
          ...(was.ancillary === 1 ? { ancillary: true } : {}),
        } as SoLineInput);
        keptTraces.push(sameBuyer && sameItem && move === null ? keepTrace(was.price_trace_id) : NO_TRACE);
        keptOffered.push(offered);
        keptOrigins.push(kept && currency === order.currency ? { origin, priceMinor: was.unit_price_rappen } : null);
        continue;
      }
      const { soLineId: _drop, ...fresh } = l as SoLineUpdate;
      void _drop;
      // A line without its soLineId is a fresh line: it keeps nothing of any stored line.
      said.push({ sent: l, was: undefined, position: index + 1 });
      toResolve.push(fresh as SoLineInput);
      cameFrom.push(null);
      calledFrom.push(null);
      newDays.push(stated.days);
      keptTraces.push(NO_TRACE);
      keptOrigins.push(null);
      keptOffered.push(false);
    }
    if (draft) replaceAll = true;
    if (toResolve.length > 0) {
      const decided = decideLines(ctx, storedSoLines(ctx, order.id), toResolve as unknown as Record<PropertyKey, unknown>[], {
        idKey: 'soLineId',
        context: 'update',
        scope: { supplyDate: order.supply_date ?? null, documentDate: editDay },
        // v4.8: THE currency rule (`currencyDecision`, compared as today).
        currencyChanges: currencyDecision(ctx, order.currency, currency).changes,
      });
      if (!decided.ok) return decided.result;
      toResolve.splice(0, toResolve.length, ...(decided.lines as unknown as SoLineInput[]).map((x) => {
        const { soLineId: _id, ...rest } = x as SoLineInput & { soLineId?: unknown };
        void _id;
        return rest as SoLineInput;
      }));
      // A line added to an order prices on D03's day of the edit, as before the filler lost its clock (critic r2):
      // pricing it on the stored `order_date` instead would be a new behaviour, not taken in this unit.
      const resolved = resolveLines(ctx, toResolve, { legacyContactId: contactId, contactId, currency, supplyDate: order.supply_date ?? null, documentDate: editDay });
      if (!resolved.ok) return withMove(resolved, factorMoved.find((m) => m.position === (resolved as { position?: unknown }).position));
      newLines = (resolved as unknown as { lines: typeof newLines }).lines.map((line, index) => ({
        ...line,
        supplyPeriodEnd: line.supplyPeriodEnd ?? toResolve[index]?.supplyPeriodEnd ?? null,
        ...(toResolve[index]?.ancillary === true ? { ancillary: true, taxCode: null } : {}),
        sourceLinePosition: cameFrom[index] ?? null,
        [TRACE]: traceOfFill(line, currency, { [TRACE]: keptTraces[index] }),
        priceOrigin: keptOrigin(line, keptOrigins[index]),
      }));
      const missingCode = needsTaxCode(ctx, newLines.map((l) => (chargeLine(l) ? { taxCode: CHARGE_CODE_PLACEHOLDER } : l)), { salesOrderId: order.id }, editDay);
      if (missingCode) return missingCode;
      const settled = settleOrderDiscounts(ctx, newLines, said.map((s) => s.sent), said.map((s) => s.was), said.map((s) => s.position));
      if (!settled.ok) return settled.result;
      newDiscounts = settled.discounts;
      roundedAway = settled.roundedAway;
    }
  }

  if (Object.keys(columns).length === 0 && qtyChanges.length === 0 && dayChanges.length === 0 && newLines.length === 0 && !replaceAll) return orderView(ctx, order.id, editDay);

  const run = (): Result => {
    const drawn = callOffOn(ctx) ? drawsOfOrder(ctx, order.id) : null;
    const before = !draft && (newLines.length > 0 || qtyChanges.some((c) => c.qty > c.line.qty)) ? amountOfSalesOrder(ctx, order) : null;
    if (contactId !== order.contact_id) customerLeavesRecord(ctx, 'sales_order', order.id, contactId);
    writeHeader(ctx, order.id, columns);
    if (!sameBuyer) ctx.store.db.prepare('UPDATE so_line SET agreement_line_id = NULL WHERE workspace_id = ? AND sales_order_id = ?').run(ctx.workspaceId, order.id);
    const fxRate = columns.fx_rate !== undefined ? (columns.fx_rate as string | null) : order.fx_rate;
    if (!sameBuyer && !replaceAll) forgetTraces(ctx, { salesOrderId: order.id });
    if (replaceAll) {
      ctx.store.db.prepare('DELETE FROM so_line WHERE workspace_id = ? AND sales_order_id = ?').run(ctx.workspaceId, order.id);
    }
    // D00 G1 re-cut (v2 point 1): a line's quantity is written by the one line writer.
    for (const c of qtyChanges) updateSoLineQuantity(ctx, c.line.id, c.qty);
    for (const c of dayChanges) writeLineDays(ctx, c.id, c.days);
    const nextSort = replaceAll ? 1 : existing.reduce((n, l) => Math.max(n, l.sort), 0) + 1;
    const added: string[] = [];
    const written = replaceAll ? carriedStamps(ctx, existing, newLines.map((l, index) => ({ itemId: l.itemId, id: said[index]?.was?.id }))) : [];
    newLines.forEach((line, index) => {
      const id = ctx.ids.next('soline');
      added.push(id);
      insertSoLine(ctx, {
        ...(line as unknown as FilledLine),
        id,
        salesOrderId: order.id,
        itemId: line.itemId,
        description: line.description,
        qty: line.quantityMilli,
        unitPriceRappen: line.unitPriceMinor,
        fxRate,
        taxCode: line.taxCode,
        sort: nextSort + index,
        supplyDate: line.supplyDate,
        sourceLinePosition: line.sourceLinePosition ?? null,
        supplyPeriodEnd: line.supplyPeriodEnd ?? null,
        createdAt: ctx.clock.now(),
        ancillary: chargeLine(line),
        priceOrigin: line.priceOrigin,
        fromOffer: keptOffered[index] === true,
        discount: newDiscounts[index] ?? null,
        ...(written[index] === undefined ? {} : { [WRITTEN]: written[index] as string | null }),
      });
      writeLineDays(ctx, id, newDays[index] ?? {});
      const from = calledFrom[index] ?? null;
      if (from !== null) ctx.store.db.prepare('UPDATE so_line SET agreement_line_id = ? WHERE workspace_id = ? AND id = ?').run(from, ctx.workspaceId, id);
    });
    stampSoLines(ctx, added);
    let oversold: ReturnType<typeof moreThanFree> | null = null;
    // D343: a draft that gets another customer is judged like a new order.
    const aboutCustomer = columns.contact_id === undefined ? [] : judgeOrderCustomer(ctx, order.id, input);
    let standing: StandingPass | null = null;
    if (!draft) {
      // Only what this act adds is judged: an order that was over before may still be shortened or re-dated.
      const more = readLines(ctx, order.id).filter((l) => lineIsStockTracked(ctx, l) && (added.includes(l.id) || qtyChanges.some((c) => c.line.id === l.id && c.qty > c.line.qty)));
      oversold = judgeOversell(ctx, order.id, more.map((l) => l.item_id as string), input);
      settleAsks(ctx, qtyChanges.map((c) => c.line.id), 'line_shortened');
      for (const id of [...qtyChanges.map((c) => c.line.id), ...added]) retakeLine(ctx, id);
      refreshOrderLines(ctx, [...qtyChanges.map((c) => c.line.id), ...added]);
      applyDerivedStatus(ctx, order.id);
      retakeBacklogs(ctx, stockItemsOf(ctx, order.id));
      // D343: what a confirmed order grows by is asked about like a confirmation; the reason for the order does not cover it.
      if (before !== null) {
        const amount = () => {
          const after = amountOfSalesOrder(ctx, readOrder(ctx, order.id) as SalesOrderRow);
          return { minor: after.minor === null || before.minor === null ? null : Math.max(0, after.minor - before.minor) };
        };
        standing = finishOrder(ctx, order.contact_id, input, { amount, counted: true });
        if (order.contact_id !== null) recordCustomerOverride(ctx, { contactId: order.contact_id, kind: 'sales_order', id: order.id, label: 'Auftrag', pass: standing });
      }
    }
    recordOrderChange(ctx, order.id, 'changes', changesOf(ctx, order, columns, existing), ctx.clock.now());
    // US-D03.43: only what this change takes more of an agreement is judged; a refusal takes the change back.
    const closed = drawn === null ? null : closedAgreement(ctx, order.id, drawn);
    if (closed !== null) throw new SalesOrderAbort(closed);
    const over = drawn === null ? [] : overAgreed(ctx, order.id, editDay, drawn);
    const refused = judgeOverAgreed(ctx, order.id, over, input);
    if (refused !== null) throw new SalesOrderAbort(refused);
    const now = draft ? [] : readLines(ctx, order.id);
    const discountKept = keptAmounts(ctx, qtyChanges.filter((c) => c.qty > c.line.qty).map((c) => c.line.id), now);
    const repriced = [...repricedFrom].map(([index, r]) => ({ ...r, afterMinor: newLines[index]?.unitPriceMinor as number })).filter((r) => r.beforeMinor !== r.afterMinor);
    const warnings: unknown[] = [
      ...(over.length === 0 ? [] : [{ code: 'more_than_agreed', over }]),
      ...unitPriceWarnings({ converted: [], typedKept, factorMoved }),
      ...(oversold === null || oversold.items.length === 0 ? [] : [{ code: 'more_than_free', items: oversold.items }]),
      ...aboutCustomer,
      ...(roundedAway.length > 0 ? [{ code: 'discount_rounded_away', lines: roundedAway.map((position) => ({ position })), count: roundedAway.length }] : []),
      ...(currency === order.currency ? [] : amountsInCurrency(said, newDiscounts, order.currency, currency)),
      ...billedNotAsAgreed(ctx, now.map((l) => l.id)),
    ];
    return ok({
      ...(orderView(ctx, order.id, editDay) as unknown as Record<string, unknown>),
      updatedOrderId: order.id,
      ...(repriced.length > 0 ? { repriced } : {}),
      ...(discountKept.length > 0 ? { discountKept } : {}),
      ...warningsOf(warnings, standing),
    });
  };
  return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'sales_order_update', run) : ctx.store.tx(run);
}

/** Whether a kept draft line is sent back in the unit it has: no unit named, or the stored one with the stored factor. */
function sameUnitAsStored(sent: SoLineUpdate, was: SoLineRow): boolean {
  if (sent.unit === undefined || sent.unit === null) return true;
  return sent.unit === was.stamp_unit && (sent.unitNum ?? was.unit_num) === was.unit_num && (sent.unitDen ?? was.unit_den) === was.unit_den;
}

/** The factor a draft order line leaves because its day moved (`factorMove`). */
function orderLineMove(ctx: WorkspaceContext, was: SoLineRow, supplyDate: string | null | undefined, orderSupplyDate: string | null, day: string): FactorMove | null {
  const { item_id: itemId, stamp_unit: unit, unit_num: num, unit_den: den } = was;
  if (itemId === null || typeof unit !== 'string' || typeof num !== 'number' || typeof den !== 'number') return null;
  const scope = { supplyDate: orderSupplyDate, documentDate: day };
  const before = was.supply_date ?? null;
  return factorMove(ctx, itemId, { unit, num, den }, priceDayOf({ supplyDate: before }, scope), priceDayOf({ supplyDate: supplyDate === undefined ? before : supplyDate }, scope));
}

/** The columns whose old and new value the trail of an order names; every other field is named without its text. */
const TRAIL_VALUES: ReadonlySet<string> = new Set(['expected_on', 'wanted_on', 'currency', 'payment_terms_days', 'payment_terms_rule', 'ship_policy']);

/** US-D03.23: what an update changed, read from the stored rows before and after it, never from what was sent. */
function changesOf(ctx: WorkspaceContext, was: SalesOrderRow, columns: Record<string, string | number | null>, linesWere: readonly SoLineRow[]): OrderChange[] {
  const old = was as unknown as Record<string, string | number | null | undefined>;
  const text = (v: string | number | null | undefined): string | null => (v === null || v === undefined ? null : String(v));
  const out: OrderChange[] = Object.entries(columns)
    .filter(([column, v]) => column !== 'fx_rate' && (old[column] ?? null) !== v)
    .map(([column, v]) => {
      const field = column.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase());
      return TRAIL_VALUES.has(column) ? { field, from: text(old[column]), to: text(v) } : { field };
    });
  const lines = readLines(ctx, was.id);
  if (was.status === 'draft') {
    // The lines of a draft are written anew, so they are compared by what they say.
    const says = (rows: readonly SoLineRow[]): string =>
      JSON.stringify(rows.map((l) => [l.item_id, l.description, l.qty, l.unit_price_rappen, l.tax_code, l.supply_date ?? null, l.supply_period_end ?? null, l.stamp_unit ?? null, l.unit_num ?? null, l.unit_den ?? null, l.wanted_on ?? null, l.promised_on ?? null, l.discount_kind ?? null, l.discount_value ?? null]));
    if (says(lines) !== says(linesWere)) out.push({ field: 'lines' });
    return out;
  }
  const before = new Map(linesWere.map((l) => [l.id, l]));
  for (const l of lines) {
    const o = before.get(l.id);
    if (o === undefined) out.push({ field: 'lineAdded', line: l.sort, from: null, to: String(l.qty) });
    if (o === undefined) continue;
    if (o.qty !== l.qty) out.push({ field: 'quantityMilli', line: l.sort, from: String(o.qty), to: String(l.qty) });
    if ((o.wanted_on ?? null) !== (l.wanted_on ?? null)) out.push({ field: 'wantedOn', line: l.sort, from: o.wanted_on ?? null, to: l.wanted_on ?? null });
    if ((o.promised_on ?? null) !== (l.promised_on ?? null)) out.push({ field: 'promisedOn', line: l.sort, from: o.promised_on ?? null, to: l.promised_on ?? null });
  }
  return out;
}

/** D04.3a: the raised lines whose amount stays: the added pieces stand at the full price. `quantityMilli`: what it was agreed for. */
function keptAmounts(ctx: WorkspaceContext, raised: readonly string[], lines: readonly SoLineRow[]): { soLineId: string; discountMinor: number; quantityMilli: number }[] {
  return lines
    .filter((l) => raised.includes(l.id) && l.discount_kind === 'amount')
    .map((l) => ({ soLineId: l.id, discountMinor: orderDiscountAnswer(ctx, l).discountMinor ?? 0, quantityMilli: l.discount_qty ?? l.qty }));
}

/** D04.3a: the lines whose amount off keeps its number in another currency, as a typed price does. */
function amountsInCurrency(said: readonly { was: SoLineRow | undefined; position: number }[], discounts: readonly (LineDiscount | null)[], from: string, to: string): unknown[] {
  const lines = said.flatMap((s, index) => {
    const d = discounts[index] ?? null;
    if (d === null || d.kind === 'percent' || s.was === undefined || s.was.discount_kind !== d.kind || s.was.discount_value !== d.value) return [];
    return [{ position: s.position, discountMinor: d.value, fromCurrency: from, toCurrency: to }];
  });
  return lines.length > 0 ? [{ code: 'discount_kept', lines, count: lines.length }] : [];
}

/**
 * D235 W1 (US-D03.20, ord-close-short): strike the open remainder that will not ship ("Rest streichen"), with a
 * required audited reason. Each open line's quantity falls to what was delivered, or to what is committed to an
 * invoice when that is more (`invoicing_policy = ordered` may bill ahead of delivery); the struck quantity is kept
 * on the line (`closed_qty`) and the reason, actor and time on the order. The remainder leaves the backorder list
 * and can never be invoiced, because the billable ceiling follows the new quantity. Draft and cancelled orders
 * refuse `invalid_transition`; an order with nothing open refuses `nothing_open`.
 */
export function closeSalesOrderRemainder(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; reason?: unknown; idempotencyKey?: string },
): Result {
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => closeSalesOrderRemainderLocked(ctx, input));
}

function closeSalesOrderRemainderLocked(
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
    .map((l) => ({ line: l, keep: Math.max(l.delivered_qty, committedAtLeast(ctx, l.id)) }))
    .filter((o) => o.line.qty > o.keep);
  // US-D03.20: an act that would change nothing says so, instead of answering as if it had closed something.
  if (open.length === 0) return err('nothing_open', { salesOrderId: order.id, status: order.status });
  // Nothing delivered or billed at all: striking everything is a cancellation, never a closed order worth zero.
  if (readLines(ctx, order.id).every((l) => Math.max(l.delivered_qty, committedAtLeast(ctx, l.id)) === 0)) {
    return err('invalid_transition', { from: order.status, to: 'remainder_closed', salesOrderId: order.id, reason: 'nothing_fulfilled', instead: 'sales_order_cancel' });
  }

  const run = (): Result => {
    const at = ctx.clock.now();
    // D00 G1 re-cut (v2 point 1): the quantity drops through the one line writer.
    for (const o of open) closeSoLineQuantity(ctx, o.line.id, o.keep);
    ctx.store.db
      .prepare('UPDATE sales_order SET closed_reason = ?, closed_at = ?, closed_by = ? WHERE workspace_id = ? AND id = ?')
      .run(reason, at, ctx.actor, ctx.workspaceId, order.id);
    refreshOrderLines(ctx, open.map((o) => o.line.id));
    applyDerivedStatus(ctx, order.id);
    settleAsks(ctx, open.map((o) => o.line.id), 'line_shortened');
    retakeBacklogs(ctx, open.filter((o) => lineIsStockTracked(ctx, o.line)).map((o) => o.line.item_id as string));
    const warnings = billedNotAsAgreed(ctx, readLines(ctx, order.id).map((l) => l.id));
    return ok({ ...(orderView(ctx, order.id, bookToday(ctx, at)) as unknown as Record<string, unknown>), remainderClosedOrderId: order.id, closedLines: open.length, ...(warnings.length > 0 ? { warnings } : {}) });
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
  input: { salesOrderId?: string; actor?: string; idempotencyKey?: string; lines?: unknown; chargeDay?: unknown; overrideReason?: string },
): Result {
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => salesOrderInvoiceLocked(ctx, input));
}

function salesOrderInvoiceLocked(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; actor?: string; idempotencyKey?: string; lines?: unknown; chargeDay?: unknown; overrideReason?: string },
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'sales_order_invoice');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  // K6: the one convert table names the statuses a sales order is invoiced from (all but draft and cancelled).
  if (!convertsFrom('sales_order', 'invoice', order.status)) {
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
  // A charge that was billed and is free again, or that the call names, is billed alone once goods of the order are.
  if (charges.length === 0 && billable.every((b) => chargeLine(b.line))) {
    // A charge left open is billed when the call names it: say which, or whoever asks takes the order for done.
    // Only what the rule bills now: under `each_invoice` the share of goods still to come is not open yet.
    const due = new Map<string, number>();
    for (const c of ruleChargePlan(ctx, lines, [], new Map(), undefined, true).parts) due.set(c.line.id, (due.get(c.line.id) ?? 0) + c.qty);
    const openCharges = [...due].map(([soLineId, quantityMilli]) => ({ soLineId, quantityMilli }));
    return err('nothing_to_invoice', { salesOrderId: order.id, ...(openCharges.length === 0 ? {} : { openCharges }) });
  }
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
  // US-D03.54: a charge goes with the goods of this invoice; what is open from earlier ones states the one day it can, or asks.
  const chargesDated = dateCharges(ctx, lines, goodsPlanned, charges, input.chargeDay, order.supply_date ?? null);
  if ('refusal' in chargesDated) return { ...chargesDated.refusal, salesOrderId: order.id } as Result;
  const planned: (PlannedLine & { taxCode?: string | null; unitPriceMinor?: number })[] = [
    ...goodsPlanned,
    ...chargesDated.lines.map((d) => ({ ...d, supplyPeriodEnd: null, notes: [] })),
  ];
  // D235 W0 (US-D03.13): the note names the order and the Lieferscheine this invoice bills, each once, in the
  // order they shipped, in the customer's language (never the German literal it used to be).
  const shipped = new Map<string, string>();
  for (const p of planned) for (const n of p.notes) if (!shipped.has(n.number)) shipped.set(n.number, n.day);
  const notes = [...shipped.entries()].map(([number, day]) => ({ number, day })).sort((a, b) => (a.day === b.day ? a.number.localeCompare(b.number) : a.day.localeCompare(b.day)));
  const invoiceNote = orderInvoiceNote(customerLocale(ctx, order.contact_id, 'invoice'), order.number, notes, order.customer_reference ?? null);

  const run = (): Result => {
    // D00 G1 v4.4 (E6): each invoice line is an engine copy of its order line through THE decider: the order line's
    // stamp and price are kept, a partial quantity and a charge part's split price are restated on that stamp.
    const sources = new Map(storedSoLines(ctx, order.id).map((s) => [s.id, s]));
    const rests = restsInStockUnit(ctx, planned, policy);
    const rounded: (ConvertedPrice & { position: number; soLineId: string })[] = [];
    // D04.3a: what each line takes of the net of its order line, laid in the order of the lines (`orderDiscount.ts`).
    const lay = partLayer(ctx);
    const nets: (number | null)[] = planned.map(() => null);
    const withPart = (index: number, line: SoLineRow, own: { quantityMilli: number; unitPriceMinor: number }, inStockUnits: boolean): object => {
      const quantity = inStockUnits ? exactInUnit({ quantityMilli: own.quantityMilli, itemId: line.item_id, unitNum: null, unitDen: null }, { itemId: line.item_id, ...factorsOf(line) }) : whole(own.quantityMilli);
      const part = lay(line, quantity, own, !inStockUnits);
      if (part === null) return {};
      nets[index] = part.netMinor;
      return { [DISCOUNT]: part.discount };
    };
    const invoiceLines: DocumentLineInput[] = planned.map((p, index) => {
      const base = {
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
      // D00 G1 (R1, critic F2 sweep): the order line's price row; its unit stamp is the copy's decision below.
      ...(typeof p.line.price_row_id === 'string' ? { priceRowId: p.line.price_row_id } : {}),
      };
      // US-A10.32: the order's price in the order's unit stays on the line. A charge is billed by its own rule.
      // D04.2: and how that price was made, for a part of the quantity and in the stock unit too.
      const agreed = { [TRACE]: keepTrace(p.line.price_trace_id), ...copiedStamp(ctx, p.line), ...(chargeLine(p.line) ? {} : { [AGREED]: agreedOfOrderLine(ctx, p.line) }) };
      const source = sources.get(p.line.id);
      if (source === undefined || p.line.item_id === null) return { ...base, ...agreed, ...withPart(index, p.line, base, false) } as DocumentLineInput;
      const rest = rests.get(index);
      if (rest !== undefined) {
        const converted = convertedPrice(rest, p.line.unit_price_rappen, namedUnit(p.line.stamp_unit ?? stockUnitOf(ctx, p.line.item_id), factorsOf(p.line)), stockUnitNamed(stockUnitOf(ctx, p.line.item_id)));
        if (!converted.exact) rounded.push({ position: index + 1, soLineId: p.line.id, ...converted });
        const { priceRowId: _row, ...plain } = base as Record<PropertyKey, unknown>;
        void _row;
        const inStock = copiedLine(ctx, { ...plain, quantityMilli: rest, unitPriceMinor: converted.afterMinor }, { ...source, stamp: STOCK, priceMinor: converted.afterMinor }, { quantityMilli: rest });
        if (!inStock.ok) throw new SalesOrderAbort(inStock.result);
        return { ...inStock.line, ...agreed, ...withPart(index, p.line, { quantityMilli: rest, unitPriceMinor: converted.afterMinor }, true) } as unknown as DocumentLineInput;
      }
      const copied = copiedLine(ctx, base as Record<PropertyKey, unknown>, source, {
        quantityMilli: p.qty,
        ...(p.unitPriceMinor !== undefined ? { priceMinor: p.unitPriceMinor } : {}),
      });
      if (!copied.ok) throw new SalesOrderAbort(copied.result);
      return { ...copied.line, ...agreed, ...withPart(index, p.line, base, false) } as unknown as DocumentLineInput;
    });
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
      paymentTermsRule: order.payment_terms_rule ?? null,
      title: order.title ?? null,
      // K2 integration critic 23.11.2026: invoicing a confirmed order continues it; an archived customer
      // is recorded as an audited override, never a refusal.
      ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
      // D343: the order was asked about already and counts the amount (unless nobody can convert it), so late and over the limit are told here.
    }, { copied: invoiceLines.map(() => true), continuation: `Fortsetzung: Rechnung zu Auftrag ${order.number}`, tellOnly: true, counted: () => amountOfSalesOrder(ctx, order).minor !== null }); // D00 G1 (R1): the engine's copies of the order lines
    if (!created.ok) throw new SalesOrderAbort(created);
    const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
    const invoiceId = invoice.document.id;
    // The created invoice lines are in the SAME order as `planned`, so pairing by index maps each
    // so_line portion to its freshly minted invoice line. One link row per invoiced portion.
    const insertLink = ctx.store.db.prepare(
      `INSERT INTO so_line_invoice (id, workspace_id, so_line_id, invoice_id, invoice_line_id, qty, idempotency_key, created_at, deliveries, net_minor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        JSON.stringify(b.shipped),
        nets[index] ?? null,
      );
    });
    // US-D03.52: the headings, texts and subtotals of the blocks this invoice bills a line of.
    copyOrderParts(ctx, order, lines, invoiceId, planned.flatMap((b, index) => (invoice.lines[index] === undefined ? [] : [{ id: (invoice.lines[index] as { id: string }).id, soLineId: b.line.id }])));
    // D235 W0 (US-D03.9): the chokepoint re-derives the committed quantity from the live link rows. A DRAFT
    // commits the quantity (no second draft can bill it) but the order reaches `invoiced` only at issue.
    refreshOrderLines(ctx, planned.map((b) => b.line.id));
    draftFollows(ctx, invoiceId, { born: true });
    const status = applyDerivedStatus(ctx, order.id);
    const view = orderView(ctx, order.id, invoiceDay);
    return ok({
      ...(view as unknown as Record<string, unknown>),
      invoiceId,
      invoicedOrderId: status === 'invoiced' ? order.id : null,
      ...passWarnings(created, priceRounded(rounded)),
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
 * The parts of a plan that take the last of an order line whose rest is no whole thousandth of its unit (the last piece
 * of a box of 144 billed by the piece), by index: such a rest is billed in the stock unit, in thousandths of it, so
 * nothing stays open and nothing is billed twice.
 */
function restsInStockUnit(ctx: WorkspaceContext, planned: readonly { line: SoLineRow; qty: number }[], policy: 'delivered' | 'ordered'): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of new Set(planned.filter((p) => !chargeLine(p.line) && p.line.item_id !== null).map((p) => p.line))) {
    const rest = lessExact(whole(billableCeiling(policy, line)), billedExact(ctx, line.id));
    const own = planned.flatMap((p, index) => (p.line === line ? [{ index, qty: p.qty }] : []));
    const total = own.reduce((n, p) => n + p.qty, 0);
    if (rest.den === 1n || total !== ceilMilli(rest)) continue;
    const last = own[own.length - 1] as { index: number; qty: number };
    const milli = inStockUnit(lessExact(rest, whole(total - last.qty)), factorsOf(line));
    if (milli !== null && milli > 0) out.set(last.index, milli);
  }
  return out;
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
  const events: { at: string; event: string; actor: string | null; ref?: string | null; reason?: string | null; changes?: OrderChange[] }[] = [];
  events.push({ at: order.created_at, event: 'created', actor: order.actor });
  if (order.confirmed_at != null) events.push({ at: order.confirmed_at, event: 'confirmed', actor: order.confirmed_by ?? null });
  // US-D03.40: lines taken back on their own, one event per act (the act that ends the note is its reversal above).
  const backLines = ctx.store.db
    .prepare(
      `SELECT DISTINCT dn.number, dl.reversed_at AS at, dl.reversed_by AS actor, dl.reversed_reason AS reason FROM dn_line dl
         JOIN delivery_note dn ON dn.workspace_id = dl.workspace_id AND dn.id = dl.delivery_note_id
        WHERE dl.workspace_id = ? AND dn.sales_order_id = ? AND dl.reversed_at IS NOT NULL`,
    )
    .all(ctx.workspaceId, order.id) as { number: string; at: string; actor: string | null; reason: string | null }[];
  const notes = ctx.store.db
    .prepare('SELECT number, issued_at, actor, reversed_at, reversed_by, reversed_reason FROM delivery_note WHERE workspace_id = ? AND sales_order_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, order.id) as { number: string; issued_at: string | null; actor: string | null; reversed_at: string | null; reversed_by: string | null; reversed_reason: string | null }[];
  for (const n of notes) {
    if (n.issued_at !== null) events.push({ at: n.issued_at, event: 'delivered', actor: n.actor, ref: n.number });
    for (const l of backLines) if (l.number === n.number) events.push({ at: l.at, event: 'delivery_line_reversed', actor: l.actor, ref: l.number, reason: l.reason });
    if (n.reversed_at !== null) events.push({ at: n.reversed_at, event: 'delivery_reversed', actor: n.reversed_by, ref: n.number, reason: n.reversed_reason });
  }
  const moves = ctx.store.db
    .prepare(
      `SELECT h.to_status, h.actor, h.at, d.number, d.type FROM document_status_history h
         JOIN document d ON d.workspace_id = h.workspace_id AND d.id = h.document_id
        WHERE h.workspace_id = ? AND h.document_id IN (SELECT DISTINCT l.invoice_id FROM so_line_invoice l
              JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
             WHERE l.workspace_id = ? AND sl.sales_order_id = ?
             UNION SELECT cn.id FROM document cn WHERE cn.workspace_id = ? AND cn.type = 'credit_note' AND cn.credited_document_id IN (
               SELECT l.invoice_id FROM so_line_invoice l JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
                WHERE l.workspace_id = ? AND sl.sales_order_id = ?))
        ORDER BY h.at, h.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, order.id, ctx.workspaceId, ctx.workspaceId, order.id) as { to_status: string; actor: string | null; at: string; number: string | null; type: string }[];
  for (const m of moves) {
    const kind = m.type === 'credit_note' ? 'credit_note' : 'invoice';
    events.push({ at: m.at, event: `${kind}_${m.to_status}`, actor: m.actor, ref: m.number });
  }
  if (order.closed_at != null) events.push({ at: order.closed_at, event: 'remainder_closed', actor: order.closed_by ?? null, reason: order.closed_reason ?? null });
  if (order.cancelled_at != null) events.push({ at: order.cancelled_at, event: 'cancelled', actor: order.cancelled_by ?? null, reason: order.cancel_reason ?? null });
  events.push(...orderTrail(ctx, order.id));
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
  input: { salesOrderId?: string; contactId?: string | null; overrideReason?: unknown; idempotencyKey?: string },
): Result {
  const source = readOrder(ctx, input.salesOrderId);
  if (source === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  // D00 G1 v4.5 (E3b, r8 F2): re-priced today, but in the line's own unit (2 boxes stay 2 boxes): THE refill decides
  // each item line's unit from its stored line (`decideRefill`), never the item's `unit_sales` default; any other line
  // is today's. v4.6: units off a whole-stamped line is KEPT, an engine copy of the stored line (stamp, factor, price),
  // named on the answer's `itemPriceKept` in the Serie run's shape (E3c), with the currency its price is read in.
  // v4.8 (r8 re-check F4): THE currency rule (`currencyDecision`). A copy for another customer takes that customer's
  // currency (createSalesOrder's own rule, `documentCurrencyFor`); a kept price is never carried into it (v4.1 m5).
  // Units off nothing prices a box in the new currency, so the copy is refused `currency_mismatch` in the filler's
  // shape, the answer today's filler gives an unstamped line it cannot price in that currency.
  const contactId = input.contactId !== undefined ? input.contactId : source.contact_id;
  const currency = currencyDecision(ctx, source.currency, contactId === source.contact_id ? source.currency : documentCurrencyFor(ctx, contactId));
  const stored = new Map(storedSoLines(ctx, source.id).map((s) => [s.id, s]));
  const lines: SoLineInput[] = [];
  const kept: { position: number; error: string; currency: string }[] = [];
  // D04.3a: the discount stays with its line, at today's price too; an amount is shared for the quantity the copy takes.
  const withDiscount = (l: SoLineRow, quantityMilli: number): object => {
    const discount = discountOfOrderCopy(l, quantityMilli);
    return discount === null ? {} : { [DISCOUNT]: discount };
  };
  for (const l of readLines(ctx, source.id)) {
    const from = l.item_id !== null && !chargeLine(l) ? stored.get(l.id) : undefined;
    if (from !== undefined) {
      const quantityMilli = l.qty + (l.closed_qty ?? 0);
      const decided = decideRefill(ctx, from, { quantityMilli }, { scope: { documentDate: () => today(ctx) }, stockName: true });
      if (!decided.ok) return decided.result;
      if (decided.kept !== undefined) {
        if (currency.changes) {
          return err('currency_mismatch', {
            position: lines.length + 1,
            itemId: l.item_id,
            priceCurrency: source.currency,
            documentCurrency: currency.to,
            setting: decided.kept.setting,
            reason: 'this line is counted in a unit while items.units is off, and its price is in the order\'s currency: nothing prices it in the new one; duplicate it for a customer billed in the same currency, or switch items.units on',
          });
        }
        const base = {
          itemId: l.item_id,
          description: l.description,
          quantityMilli,
          unitPriceMinor: l.unit_price_rappen,
          ...(l.tax_code !== null ? { taxCode: l.tax_code } : {}),
          ...(typeof l.price_row_id === 'string' ? { priceRowId: l.price_row_id } : {}),
        };
        const copied = copiedLine(ctx, base as Record<PropertyKey, unknown>, from, { quantityMilli });
        if (!copied.ok) return copied.result;
        kept.push({ position: lines.length + 1, error: decided.kept.error, currency: source.currency });
        // D04.2: a kept price was made for the customer it was made for.
        lines.push({ ...copied.line, [TRACE]: contactId === source.contact_id ? keepTrace(l.price_trace_id) : NO_TRACE, ...copiedStamp(ctx, l), ...withDiscount(l, quantityMilli) } as unknown as SoLineInput);
        continue;
      }
      lines.push({ ...decided.line, ...copiedStamp(ctx, l), ...withDiscount(l, quantityMilli) } as unknown as SoLineInput);
      continue;
    }
    lines.push({
      description: l.description,
      quantityMilli: l.qty + (l.closed_qty ?? 0),
      unitPriceMinor: l.unit_price_rappen,
      ...(chargeLine(l) ? { ancillary: true } : l.tax_code !== null ? { taxCode: l.tax_code } : {}),
      ...copiedStamp(ctx, l),
      ...withDiscount(l, l.qty + (l.closed_qty ?? 0)),
    } as SoLineInput);
  }
  const created = createSalesOrder(ctx, {
    contactId,
    lines,
    ...(contactId === source.contact_id ? { currency: source.currency } : {}),
    paymentTermsDays: source.payment_terms_days ?? null,
    paymentTermsRule: source.payment_terms_rule ?? null,
    title: source.title ?? null,
    intro: source.intro ?? null,
    outro: source.outro ?? null,
    notes: source.notes,
    ...(input.overrideReason !== undefined ? { overrideReason: input.overrideReason } : {}),
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
  });
  return created.ok && kept.length > 0 ? ok({ ...(created as unknown as Record<string, unknown>), itemPriceKept: kept }) : created;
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
  const days = dayOptions(ctx);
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
    // US-D03.37: with a day per line, an order is also found through an open line promised by that day.
    if (days.lines) {
      clauses.push(
        `((expected_on IS NOT NULL AND substr(expected_on, 1, 10) <= ?) OR EXISTS (SELECT 1 FROM so_line sl
           WHERE sl.workspace_id = sales_order.workspace_id AND sl.sales_order_id = sales_order.id AND sl.qty > sl.delivered_qty AND sl.promised_on <= ?))`,
      );
      params.push(day(f.expectedBefore), day(f.expectedBefore));
    } else {
      clauses.push('expected_on IS NOT NULL AND substr(expected_on, 1, 10) <= ?');
      params.push(day(f.expectedBefore));
    }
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
        ...orderDayFields(days, o),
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
  const read = orderView(ctx, input.salesOrderId);
  const view = read.ok ? withLots(ctx, input.salesOrderId, read) : read;
  if (!view.ok || input.includeMargin !== true) return view;
  // The margin reads the item cost prices (purchase costs): the same right `item_sales_summary` gates them behind
  // (ITEM_COSTS_CAPABILITY). Without it the order reads as before, with `margin: null` and `costsVisible: false`.
  const costsVisible = ctx.capabilities.assert(ITEM_COSTS_CAPABILITY).ok;
  return ok({ ...(view as unknown as Record<string, unknown>), costsVisible, margin: costsVisible ? orderMargin(ctx, input.salesOrderId) : null });
}

/** US-J01.20: which lots each open line gets, named or planned, and what no lot covers. Lines without lots stay as they are. */
function withLots(ctx: WorkspaceContext, orderId: string, view: Result): Result {
  const of = lotsOfOrder(ctx, orderId);
  if (of.size === 0) return view;
  const lines = (view as unknown as { lines: { id: string }[] }).lines.map((l) => ({ ...l, ...of.get(l.id) }));
  return { ...view, lines } as Result;
}

/**
 * D235 W4 (US-D03.22, ord-margin): the margin a person sees under the pref `sales_orders.show_margin`, read only
 * when asked (`includeMargin`). Per line the net amount less its discount (in the base currency: a foreign line's amount at the rate
 * of the order, unknown without one) minus the item's cost price (`item.cost_price_minor`, the Einstandspreis, base currency) times the
 * quantity; a line without an item or without a cost price has none (null, the Studio shows "–") and the order's
 * margin is then the sum over the lines that have one, with `complete: false`. A read: it posts and stores nothing.
 * Only called for a principal holding ITEM_COSTS_CAPABILITY (`getSalesOrder`).
 *
 * Lager round 3 (25.11.2026): the figure is FORWARD-LOOKING, the margin at today's Einstandspreis, not the cost
 * the goods left the stock with (J03 values the stock; a delivery note moves no cost). `costBasis` names that
 * on the wire and the Studio column reads "Marge zum Einstandspreis". The logic is unchanged.
 */
function orderMargin(ctx: WorkspaceContext, orderId: string) {
  const order = ctx.store.db.prepare('SELECT currency, fx_rate FROM sales_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, orderId) as { currency: string; fx_rate: string | null };
  // The order's own rate: the one stamped on a line can still be that of the currency before (`sales_order_update` without lines).
  const rate = order.currency === baseCurrencyOf(ctx) ? RATE_ONE : parseRate(order.fx_rate);
  const cost = ctx.store.db.prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?');
  // D00 US-D00.56: a line's stamped cost (the cost of the day it was created) wins; a line older than the stamp
  // reads the item's cost of today, exactly as before.
  const stamp = ctx.store.db.prepare('SELECT cost_price_minor, cost_source FROM so_line WHERE workspace_id = ? AND id = ?');
  const lines = readLines(ctx, orderId).map((l) => {
    const stamped = stamp.get(ctx.workspaceId, l.id) as { cost_price_minor: number | null; cost_source: string | null } | undefined;
    const c =
      stamped !== undefined && stamped.cost_source !== null
        ? stamped
        : typeof l.item_id === 'string'
          ? (cost.get(ctx.workspaceId, l.item_id) as { cost_price_minor: number | null } | undefined)
          : undefined;
    if (c === undefined || typeof c.cost_price_minor !== 'number') return { soLineId: l.id, marginMinor: null as number | null };
    // The price is in the order's currency: against a cost in francs it counts at the rate the order was given, or not at all.
    if (rate === null) return { soLineId: l.id, marginMinor: null as number | null };
    return { soLineId: l.id, marginMinor: convertMinor(orderLineNet(ctx, l), rate) - costOfLine(c.cost_price_minor, l.qty, l) };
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
      `SELECT sl.id AS so_line_id, sl.item_id, sl.description, sl.qty, sl.delivered_qty, sl.backorder_qty, sl.unit_num, sl.unit_den,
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
    unit_num: number | null;
    unit_den: number | null;
    sales_order_id: string;
    number: string;
  }[];
  const backorders = rows.map((r) => {
    const availableUnits = typeof r.item_id === 'string' ? stockInLineUnits(r, onHandForLine(ctx, { id: r.so_line_id, sales_order_id: r.sales_order_id, item_id: r.item_id })) : 0;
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
