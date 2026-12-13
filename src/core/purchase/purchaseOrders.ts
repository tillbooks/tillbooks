/**
 * D02 purchase-order lifecycle (spec §2/§4): create/edit (`po.upsert`), send (`po.send`, P8), close
 * short (`po.closeShort`), cancel (`po.cancel`), revise (`po.revise`), and the P5 read models
 * (`po.list`, `po.get`, `po.openLines`). The PO is its OWN document reusing Pattern P7's transition
 * discipline on `purchase_order.status`/`PO_STATUS` (`poEnums.ts`), never an A10 document kind.
 *
 * PATTERN P3, IN FULL: nothing here posts. D02 resolves the EXPECTED tax code (A05, P6) and stores
 * txn + CHF base + rate (§H-FX via A19), but the VAT ledger and every journal write stay with A17->A02
 * on the vendor bill. Money is integer Rappen (P2); a UNIT price is micro units (D236 e15, `poLineMath.ts`).
 * Every write rides `runTx` (commit-on-ok, §H-IDEMPOTENT), so a REFUSED write leaves ZERO rows.
 *
 * D236 (slice PO): the VAT code of every line goes through the ONE chokepoint `resolvePoLineTaxCode`
 * (`poTaxCode.ts`); a line is priced in micro units and rounded once on its amount; a draft's currency edit is
 * written; a supplier price in another currency follows `purchasing.price_currency`; the header carries the
 * dates, the supplier's confirmation, the delivery, terms, texts, buyer and project; a SENT order changes only
 * through a versioned I01 amendment (`po_revise` is that facade).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { resolveTax } from '../vat/resolveTax.js';
import { effectiveRateBp } from '../vat/applyVat.js';
import { resolveFxRate } from '../fx/rates.js';
import { RATE_SCALE } from '../fx/rateMath.js';
import { applySavedView } from '../customization/views.js';
import { readProject } from '../projects/index.js';
import { getSetting } from '../settings/settings.js';
import { isPoTransitionAllowed } from './poEnums.js';
import type { PoStatus } from './poEnums.js';
import {
  runTx,
  readPo,
  readPoLines,
  contactExists,
  readItemRow,
  poNotFound,
} from './poShared.js';
import type { PoRow, PoLineRow } from './poShared.js';
import { resolvePoLineTaxCode, PURCHASE_LINE_TAX_KINDS } from './poTaxCode.js';
import type { PoLineTaxResolution, PurchaseLineFill } from './poTaxCode.js';
import { lineTotalRappen, lineBases, microToRappen, qtyMilliOf, wholeQtyOf, lineMoneyOf, MICRO_PER_RAPPEN, MILLI } from './poLineMath.js';
// D236 Einkauf (W3PO): blanket orders and call-offs, purchase units.
import { isPoKind } from './poW3Schema.js';
import { blanketState, poKindOf, prepareCallOff, purchaseUnitOf, isUnitRefusal } from './poW3.js';
import type { PoW3Row, PoW3LineRow, CallOffLineInput } from './poW3.js';
import { learnSupplierPricesFromPo } from './supplierPrices.js';
import { followItemCost } from './itemCostFollow.js';
import { bookToday } from '../time/day.js';

const WRITE_CAP = 'manage_master_data';

function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

/** Add whole days to an ISO date (UTC), for `expected_on` from the longest lead time. */
function dateAddDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isIsoDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** Incoterms 2020: the eleven rules (ICC). */
export const INCOTERMS_2020: readonly string[] = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF'];
export const PO_DELIVER_TO_KINDS: readonly string[] = ['own', 'location', 'customer'];
export const PO_LANGUAGES: readonly string[] = ['de-CH', 'fr-CH', 'it-CH', 'en'];
export const PO_PRICE_UNITS: readonly number[] = [1, 10, 100, 1000];

// --- Line resolution ---------------------------------------------------------------------------

export interface PoLineInput {
  itemId?: string;
  description?: string | null;
  /** A positive quantity; a decimal with at most three places (2.5 m) is accepted (D236 ek-line-decimal). */
  qty?: number;
  /** The quantity in thousandths, instead of `qty` (2500 = 2.5). */
  qtyMilli?: number;
  unitPriceRappen?: number;
  /** D236 e15: the unit price in micro units of the order currency (1 Rappen = 10'000), instead of Rappen. */
  unitPriceMicro?: number;
  /** D236 ek-line-price-unit: the price is per this many pieces (1, 10, 100, 1000). */
  priceUnit?: number;
  taxCode?: string | null;
  /**
   * B03, the project cost dimension: the B00 project this ordered line is for. A REPORTING tag
   * (D02 stays off the money path): B03's accrued_purchases/committed components read it.
   */
  projectId?: string | null;
  supplierSku?: string | null;
  expectedOn?: string | null;
  /** D236 ek-blanket-calloff: the agreement line a call-off line draws on (filled from the item when absent). */
  blanketLineId?: string | null;
  /** D236 ek-line-unit: the purchase unit (a label such as Karton) and how many stock units one is. */
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
}

interface ResolvedLine {
  itemId: string | null;
  description: string | null;
  qty: number;
  qtyMilli: number;
  unitPriceMicro: number;
  unitPriceRappen: number;
  unitPriceBaseRappen: number;
  priceUnit: number;
  lineTotalRappen: number;
  lineTotalBaseRappen: number;
  taxCode: string | null;
  projectId: string | null;
  supplierSku: string | null;
  expectedOn: string | null;
  priceSource: 'explicit' | 'supplier' | 'item_cost' | 'blanket' | null;
  leadTimeDays: number | null;
  /** W3PO: written only when defined, so an I01 apply (which never sets them) keeps what the line carries. */
  blanketLineId?: string | null;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
}

interface SupplierPriceHit {
  priceMicro: number;
  currency: string;
  source: 'supplier' | 'item_cost';
  leadTimeDays: number | null;
  supplierSku: string | null;
  /** D236 ek-line-unit: the row's purchase unit and factor (the price is per purchase unit), or null. */
  purchaseUnit: string | null;
  purchaseFactor: number | null;
}

/**
 * The supplier's price for an item at `at` (the latest `valid_from` not after it), else the item's cost price in
 * CHF. A read of `supplier_item_price` (§H-TENANT) that also carries the row's currency and article number, so the
 * caller can honour the row's currency (ek-price-currency) and print the SKU (ek-line-sku).
 */
export function supplierPriceFor(ctx: WorkspaceContext, supplierContactId: string, itemId: string, at: string): SupplierPriceHit | null {
  const item = readItemRow(ctx, itemId);
  if (item === undefined) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT price_rappen, currency, lead_time_days, supplier_sku, purchase_unit, purchase_factor FROM supplier_item_price
        WHERE workspace_id = ? AND supplier_contact_id = ? AND item_id = ? AND valid_from <= ?
        ORDER BY valid_from DESC, created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, supplierContactId, itemId, at) as
    | { price_rappen: number; currency: string; lead_time_days: number | null; supplier_sku: string | null; purchase_unit?: string | null; purchase_factor?: number | null }
    | undefined;
  if (row !== undefined) {
    const factor = typeof row.purchase_factor === 'number' && row.purchase_factor > 1 ? row.purchase_factor : null;
    return {
      priceMicro: row.price_rappen * MICRO_PER_RAPPEN,
      currency: row.currency,
      source: 'supplier',
      leadTimeDays: row.lead_time_days,
      supplierSku: row.supplier_sku,
      purchaseUnit: factor !== null ? (row.purchase_unit ?? null) : null,
      purchaseFactor: factor,
    };
  }
  return { priceMicro: (item.cost_price_minor ?? 0) * MICRO_PER_RAPPEN, currency: baseCurrency(ctx), source: 'item_cost', leadTimeDays: null, supplierSku: null, purchaseUnit: null, purchaseFactor: null };
}

function baseCurrency(ctx: WorkspaceContext): string {
  const fx = resolveFxRate(ctx, { currency: 'CHF', date: today(ctx) });
  return fx.ok ? fx.resolved.baseCurrency : 'CHF';
}

interface ItemFacts {
  name: string;
  kind: string | null;
  default_tax_code: string | null;
  track_stock: number;
}

function itemFacts(ctx: WorkspaceContext, itemId: string): ItemFacts | undefined {
  return ctx.store.db
    .prepare('SELECT name, kind, default_tax_code, track_stock FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as ItemFacts | undefined;
}

/**
 * Convert a micro price from one currency to another through the base (both rates at `day`), half away from zero.
 * `orderRateScaled` is the order's own rate for the order currency when it is fixed.
 */
function convertMicro(ctx: WorkspaceContext, micro: number, from: string, to: string, day: string, orderRateScaled: bigint): Result {
  if (from === to) return ok({ micro });
  const src = resolveFxRate(ctx, { currency: from, date: day });
  if (!src.ok) return src;
  const num = BigInt(micro) * src.resolved.rateScaled;
  const den = orderRateScaled;
  const q = (num * 2n + den) / (den * 2n);
  return ok({ micro: Number(q) });
}

interface ResolveOptions {
  /** The order's fixed rate (scaled) for its currency; else today's. */
  rateScaled?: bigint;
  /** Carried lines of an edit: a stored sales code is dropped and refilled, never refused (existing POs stay readable). */
  carried?: boolean;
  /** The act's book day (one clock read per act, engine-book-day): the day prices and rates are read on. */
  day?: string;
}

/**
 * Validate and price every line ONCE at upsert (P5 snapshot, never a cache that can drift). Each line:
 * item reference checked (§H-TENANT); qty positive (thousandths); price the caller's explicit value or the
 * supplier's price in the order currency (ek-price-currency); VAT code through THE chokepoint (`poTaxCode.ts`);
 * the line amount rounded once, and its CHF base allocated over the line totals (§H-FX, e15).
 */
function resolveLines(ctx: WorkspaceContext, supplierContactId: string, currency: string, lines: PoLineInput[], opts: ResolveOptions = {}): Result {
  const day = opts.day ?? today(ctx);
  const fx = resolveFxRate(ctx, { currency, date: day });
  if (!fx.ok) return fx;
  const rateScaled = opts.rateScaled ?? fx.resolved.rateScaled;
  const priceCurrencyRule = getSetting<string>(ctx, 'purchasing.price_currency');
  const fill = getSetting<PurchaseLineFill>(ctx, 'items.purchase_line.fill');

  const resolved: ResolvedLine[] = [];
  let position = 0;
  for (const line of lines) {
    position += 1;
    let itemId: string | null = null;
    let item: ItemFacts | undefined;
    if (line.itemId !== undefined && line.itemId !== null && line.itemId.length > 0) {
      item = itemFacts(ctx, line.itemId);
      if (item === undefined) return err('invalid_reference', { itemId: line.itemId });
      itemId = line.itemId;
    }
    const qtyMilli = qtyMilliOf(line.qty, line.qtyMilli);
    if (qtyMilli === null) return err('invalid_qty', { qty: line.qty ?? line.qtyMilli, position });
    // ek-line-decimal: a fractional quantity on a STOCK line waits until the receipt counts in thousandths (RCV).
    if (qtyMilli % MILLI !== 0 && item !== undefined && item.track_stock === 1) {
      return err('invalid_qty', { qty: qtyMilli / MILLI, position, reason: 'fractional_stock_line' });
    }
    let priceUnit = 1;
    if (line.priceUnit !== undefined && line.priceUnit !== null) {
      if (!PO_PRICE_UNITS.includes(line.priceUnit)) return err('invalid_input', { field: 'priceUnit', position, allowed: PO_PRICE_UNITS });
      priceUnit = line.priceUnit;
    }

    // D236 ek-line-unit: a stated purchase unit and factor (purchasing.purchase_units on), else the supplier row's.
    const statedUnit = purchaseUnitOf(ctx, line.purchaseUnit, line.purchaseFactor, position);
    if (isUnitRefusal(statedUnit)) return statedUnit;
    let purchaseUnit = statedUnit.unit;
    let purchaseFactor = statedUnit.factor;
    const unitsOn = getSetting<boolean>(ctx, 'purchasing.purchase_units') === true;

    // Price: an explicit micro or Rappen price wins; else the supplier's price (only for an item line), in the
    // order currency; else 0 for a free-text line with no price given.
    let unitPriceMicro: number;
    let priceSource: ResolvedLine['priceSource'];
    let leadTimeDays: number | null = null;
    let filledSku: string | null = null;
    if (typeof line.unitPriceMicro === 'number') {
      if (!Number.isInteger(line.unitPriceMicro) || line.unitPriceMicro < 0) return err('invalid_input', { field: 'unitPriceMicro', position });
      unitPriceMicro = line.unitPriceMicro;
      priceSource = 'explicit';
    } else if (typeof line.unitPriceRappen === 'number') {
      if (!Number.isInteger(line.unitPriceRappen) || line.unitPriceRappen < 0) return err('invalid_input', { field: 'unitPriceRappen', position });
      unitPriceMicro = line.unitPriceRappen * MICRO_PER_RAPPEN;
      priceSource = 'explicit';
    } else if (itemId !== null) {
      const hit = supplierPriceFor(ctx, supplierContactId, itemId, day);
      if (hit === null) return err('invalid_reference', { itemId });
      if (hit.currency !== currency) {
        if (priceCurrencyRule === 'refuse') {
          return err('currency_mismatch', { position, itemId, priceCurrency: hit.currency, orderCurrency: currency });
        }
        const converted = convertMicro(ctx, hit.priceMicro, hit.currency, currency, day, rateScaled);
        if (!converted.ok) return converted;
        unitPriceMicro = (converted as unknown as { micro: number }).micro;
      } else {
        unitPriceMicro = hit.priceMicro;
      }
      priceSource = hit.source;
      leadTimeDays = hit.leadTimeDays;
      filledSku = hit.supplierSku;
      // ek-line-unit: a row priced per purchase unit. With the setting on and no unit stated, the line takes the
      // row's unit (the price is per that unit). Otherwise the line counts in its own unit, so the price is the
      // row's price divided by the row's factor and multiplied by the line's (micro precision, rounded once).
      if (hit.purchaseFactor !== null && hit.purchaseFactor > 1) {
        if (unitsOn && purchaseFactor === null) {
          purchaseUnit = hit.purchaseUnit;
          purchaseFactor = hit.purchaseFactor;
        } else if (purchaseFactor !== hit.purchaseFactor) {
          unitPriceMicro = Math.round((unitPriceMicro * (purchaseFactor ?? 1)) / hit.purchaseFactor);
        }
      }
    } else {
      unitPriceMicro = 0;
      priceSource = null;
    }
    if (itemId !== null && filledSku === null && fill === 'all') {
      const hit = supplierPriceFor(ctx, supplierContactId, itemId, day);
      filledSku = hit?.supplierSku ?? null;
    }

    // Tax: THE chokepoint (direction, required, fill, from abroad). A carried line of an edit whose stored code is a
    // sales code (written before D236) is refilled instead of refused, so an old draft stays editable.
    let wantTax = line.taxCode;
    if (opts.carried === true && typeof wantTax === 'string' && wantTax !== 'none') {
      const kind = (ctx.store.db.prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, wantTax) as { kind: string } | undefined)?.kind;
      if (kind !== undefined && !PURCHASE_LINE_TAX_KINDS.has(kind)) wantTax = undefined;
    }
    const tax = resolvePoLineTaxCode(ctx, {
      taxCode: wantTax,
      itemId,
      itemKind: item?.kind ?? null,
      itemSalesCode: item?.default_tax_code ?? null,
      supplierContactId,
      position,
    });
    if (!tax.ok) return tax;
    const taxCode = (tax as unknown as PoLineTaxResolution).taxCode;
    if (taxCode !== null && taxCode !== 'none') {
      const known = resolveTax(ctx, { taxCode });
      if (!known.ok) return known;
    }

    // The B03 project tag: §H-TENANT via readProject (workspace-fenced), unknown or cross-tenant
    // refused the same way. A reporting dimension only; it prices nothing here.
    let projectId: string | null = null;
    if (line.projectId !== undefined && line.projectId !== null && line.projectId.length > 0) {
      if (readProject(ctx, line.projectId) === undefined) return err('invalid_reference', { projectId: line.projectId });
      projectId = line.projectId;
    }
    if (line.expectedOn !== undefined && line.expectedOn !== null && !isIsoDay(line.expectedOn)) {
      return err('invalid_input', { field: 'expectedOn', position });
    }

    const description =
      line.description !== undefined && line.description !== null && line.description.length > 0
        ? line.description
        : fill === 'all' && item !== undefined
          ? item.name
          : (line.description ?? null);
    const total = lineTotalRappen(qtyMilli, unitPriceMicro, priceUnit);
    resolved.push({
      itemId,
      description: description === '' ? null : description,
      qty: wholeQtyOf(qtyMilli),
      qtyMilli,
      unitPriceMicro,
      unitPriceRappen: microToRappen(Math.round(unitPriceMicro / priceUnit)),
      unitPriceBaseRappen: 0,
      priceUnit,
      lineTotalRappen: total,
      lineTotalBaseRappen: 0,
      taxCode,
      projectId,
      supplierSku: typeof line.supplierSku === 'string' && line.supplierSku.length > 0 ? line.supplierSku : filledSku,
      expectedOn: line.expectedOn ?? null,
      priceSource,
      leadTimeDays,
      ...(line.blanketLineId !== undefined ? { blanketLineId: line.blanketLineId } : {}),
      ...(purchaseFactor !== null || line.purchaseUnit !== undefined || line.purchaseFactor !== undefined ? { purchaseUnit, purchaseFactor } : {}),
    });
  }
  // The CHF base on the LINE TOTALS (e15), allocated so the lines sum to the converted order total.
  const bases = lineBases(resolved.map((l) => l.lineTotalRappen), rateScaled);
  resolved.forEach((l, i) => {
    l.lineTotalBaseRappen = bases[i] ?? 0;
    // The legacy per-unit base, for readers that still multiply a received whole quantity by it.
    l.unitPriceBaseRappen = Math.round((l.lineTotalBaseRappen * MILLI) / l.qtyMilli);
  });
  const isBase = currency === fx.resolved.baseCurrency;
  const rateText = opts.rateScaled !== undefined ? rateTextOf(opts.rateScaled) : fx.resolved.rate;
  return ok({ lines: resolved, fxRate: rateText, isBase });
}

function rateTextOf(scaled: bigint): string {
  const whole = scaled / RATE_SCALE;
  const frac = (scaled % RATE_SCALE).toString().padStart(12, '0').replace(/0+$/, '');
  return frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
}

// --- Views -------------------------------------------------------------------------------------

/** The expected Vorsteuer of one line (D236 ek-po-totals): only an input code bears VAT the supplier charges. */
function expectedVatOf(ctx: WorkspaceContext, taxCode: string | null, net: number, day: string): number {
  if (taxCode === null || taxCode === 'none') return 0;
  const row = ctx.store.db.prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, taxCode) as
    | { kind: string; rate_bp: number }
    | undefined;
  if (row === undefined || row.kind !== 'input') return 0;
  const bp = effectiveRateBp(row.kind, row.rate_bp, day);
  return Math.round((net * bp) / 10_000);
}

function lineView(l: PoLineRow) {
  const m = lineMoneyOf(l);
  const x = l as PoLineRow & Partial<{ supplier_sku: string | null; expected_on: string | null; price_source: string | null }>;
  return {
    id: l.id,
    itemId: l.item_id,
    description: l.description,
    qty: m.qtyMilli / MILLI,
    qtyMilli: m.qtyMilli,
    unitPriceRappen: l.unit_price_rappen,
    unitPriceMicro: m.unitPriceMicro,
    priceUnit: m.priceUnit,
    unitPriceBaseRappen: l.unit_price_base_rappen,
    lineTotalRappen: m.lineTotalRappen,
    lineTotalBaseRappen: m.lineTotalBaseRappen,
    taxCode: l.tax_code,
    projectId: l.project_id,
    supplierSku: x.supplier_sku ?? null,
    expectedOn: x.expected_on ?? null,
    priceSource: x.price_source ?? null,
    receivedQty: l.received_qty,
    billedQty: l.billed_qty,
    openQty: Math.max(0, l.qty - l.received_qty),
    sort: l.sort,
    // D236 W3PO: the agreement line, the sales line (drop shipment) and the purchase unit.
    blanketLineId: (l as PoW3LineRow).blanket_line_id ?? null,
    soLineId: (l as PoW3LineRow).so_line_id ?? null,
    purchaseUnit: (l as PoW3LineRow).purchase_unit ?? null,
    purchaseFactor: (l as PoW3LineRow).purchase_factor ?? null,
  };
}

type PoD236Row = PoRow &
  Partial<{
    order_date: string | null;
    expected_on_manual: number;
    supplier_reference: string | null;
    confirmed_on: string | null;
    confirmed_delivery_on: string | null;
    confirm_by: string | null;
    deliver_to_kind: string | null;
    deliver_to_contact_id: string | null;
    deliver_to_text: string | null;
    location_id: string | null;
    payment_terms_days: number | null;
    incoterm: string | null;
    incoterm_place: string | null;
    ship_via: string | null;
    header_text: string | null;
    footer_text: string | null;
    owner_id: string | null;
    project_id: string | null;
    language: string | null;
    cancel_reason: string | null;
    approval_status: string | null;
    approved_by: string | null;
    approved_at: string | null;
    sent_file_id: string | null;
    sent_at: string | null;
    mailed_at: string | null;
    mailed_to: string | null;
    mailed_file_id: string | null;
  }>;

/** The billing state of an order, derived from its lines (D236 ek-po-billing). */
function billingStatusOf(lines: PoLineRow[]): 'nothing_to_bill' | 'to_bill' | 'billed' {
  const received = lines.reduce((s, l) => s + l.received_qty, 0);
  const billed = lines.reduce((s, l) => s + l.billed_qty, 0);
  if (received === 0 && billed === 0) return 'nothing_to_bill';
  return billed >= received ? 'billed' : 'to_bill';
}

function poView(ctx: WorkspaceContext, po: PoRow, lines?: PoLineRow[]) {
  const p = po as PoD236Row;
  const ls = lines ?? readPoLines(ctx, po.id);
  const day = p.order_date ?? po.created_at.slice(0, 10);
  let vatRappen = 0;
  for (const l of ls) vatRappen += expectedVatOf(ctx, l.tax_code, lineMoneyOf(l).lineTotalRappen, day);
  const t = today(ctx);
  const overdue = po.status === 'sent' && po.expected_on !== null && po.expected_on < t;
  // ek-po-confirm-by: waiting for a confirmation that is due (no confirm-by date, or that date reached).
  const unconfirmed = po.status === 'sent' && (p.confirmed_on ?? null) === null && ((p.confirm_by ?? null) === null || (p.confirm_by as string) <= t);
  return {
    id: po.id,
    number: po.number,
    supplierContactId: po.supplier_contact_id,
    status: po.status,
    revision: po.revision,
    currency: po.currency,
    totalRappen: po.total_rappen,
    totalBaseRappen: po.total_base_rappen,
    netRappen: po.total_rappen,
    vatRappen,
    grossRappen: po.total_rappen + vatRappen,
    fxRate: po.fx_rate,
    orderDate: day,
    expectedOn: po.expected_on,
    expectedOnManual: (p.expected_on_manual ?? 0) === 1,
    sentArtifactRef: po.sent_artifact_ref,
    sentFileId: p.sent_file_id ?? null,
    sentAt: p.sent_at ?? null,
    // D236 ek-send-mail: the last paper mailed to the supplier.
    mailedAt: p.mailed_at ?? null,
    mailedTo: p.mailed_to ?? null,
    mailedFileId: p.mailed_file_id ?? null,
    note: po.note,
    sourceDocumentType: po.source_document_type,
    sourceDocumentId: po.source_document_id,
    supplierReference: p.supplier_reference ?? null,
    confirmedOn: p.confirmed_on ?? null,
    confirmedDeliveryOn: p.confirmed_delivery_on ?? null,
    confirmBy: p.confirm_by ?? null,
    deliverToKind: p.deliver_to_kind ?? 'own',
    deliverToContactId: p.deliver_to_contact_id ?? null,
    deliverToText: p.deliver_to_text ?? null,
    locationId: p.location_id ?? null,
    paymentTermsDays: p.payment_terms_days ?? null,
    incoterm: p.incoterm ?? null,
    incotermPlace: p.incoterm_place ?? null,
    shipVia: p.ship_via ?? null,
    headerText: p.header_text ?? null,
    footerText: p.footer_text ?? null,
    ownerId: p.owner_id ?? null,
    projectId: p.project_id ?? null,
    language: p.language ?? null,
    cancelReason: p.cancel_reason ?? null,
    approvalStatus: p.approval_status ?? null,
    approvedBy: p.approved_by ?? null,
    billingStatus: billingStatusOf(ls),
    overdue,
    unconfirmed,
    toSend: po.status === 'draft',
    // D236 W3PO: the kind (e10), the blanket's term, the agreement a call-off draws on, the drop shipment.
    kind: poKindOf(po),
    validFrom: (po as PoW3Row).valid_from ?? null,
    validTo: (po as PoW3Row).valid_to ?? null,
    blanketId: (po as PoW3Row).blanket_id ?? null,
    dropship: ((po as PoW3Row).dropship ?? 0) === 1,
    salesOrderId: (po as PoW3Row).sales_order_id ?? null,
    createdAt: po.created_at,
    updatedAt: po.updated_at,
  };
}

/** The full read for one PO (P5): header, lines, its receipts and its match records. */
export function poDetail(ctx: WorkspaceContext, poId: string): Result {
  const po = readPo(ctx, poId);
  if (po === undefined) return poNotFound(poId);
  const rows = readPoLines(ctx, poId);
  const lines = rows.map(lineView);
  const receipts = ctx.store.db
    .prepare('SELECT id, location_id, received_at, note FROM goods_receipt WHERE workspace_id = ? AND po_id = ? ORDER BY received_at, id')
    .all(ctx.workspaceId, poId) as { id: string; location_id: string; received_at: string; note: string | null }[];
  const matches = ctx.store.db
    .prepare('SELECT id, bill_id, status, qty_variance, price_variance_rappen, expected_base_rappen, bill_base_rappen, overridden_by, matched_at FROM po_match WHERE workspace_id = ? AND po_id = ? ORDER BY matched_at, id')
    .all(ctx.workspaceId, poId) as Record<string, unknown>[];
  return ok({
    po: poView(ctx, po, rows),
    // D236 ek-blanket-remaining: an agreement carries its derived state (called off, remaining, used up, expired).
    ...(poKindOf(po) === 'blanket' ? { blanket: blanketState(ctx, po, today(ctx)) } : {}),
    lines,
    receipts: receipts.map((r) => ({ id: r.id, locationId: r.location_id, receivedAt: r.received_at, note: r.note })),
    matches: matches.map((m) => ({
      id: m.id,
      billId: m.bill_id,
      status: m.status,
      qtyVariance: m.qty_variance,
      priceVarianceRappen: m.price_variance_rappen,
      expectedBaseRappen: m.expected_base_rappen,
      billBaseRappen: m.bill_base_rappen,
      overriddenBy: m.overridden_by,
      matchedAt: m.matched_at,
    })),
  });
}

// --- Writers -----------------------------------------------------------------------------------

/**
 * D236 ek-po-number: `year` (default for a new book) numbers BE-YYYY-NNNN, gap-free per order year (the highest
 * number of that year plus one); `count` (every existing book, U3) keeps PO-0001 from a count. Existing numbers stay.
 */
function nextPoNumber(ctx: WorkspaceContext, orderDate: string): string {
  const scheme = getSetting<string>(ctx, 'purchasing.number_scheme');
  if (scheme === 'year') {
    const year = orderDate.slice(0, 4);
    const prefix = `BE-${year}-`;
    const rows = ctx.store.db
      .prepare('SELECT number FROM purchase_order WHERE workspace_id = ? AND number LIKE ?')
      .all(ctx.workspaceId, `${prefix}%`) as { number: string }[];
    let max = 0;
    for (const r of rows) {
      const n = Number.parseInt(r.number.slice(prefix.length), 10);
      if (Number.isInteger(n) && n > max) max = n;
    }
    return `${prefix}${String(max + 1).padStart(4, '0')}`;
  }
  const row = ctx.store.db.prepare('SELECT COUNT(*) AS n FROM purchase_order WHERE workspace_id = ?').get(ctx.workspaceId) as { n: number };
  let n = row.n + 1;
  // A count may collide with a number the year scheme or a deleted draft left; skip to the next free one.
  while (ctx.store.db.prepare('SELECT 1 FROM purchase_order WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, `PO-${String(n).padStart(4, '0')}`) !== undefined) n += 1;
  return `PO-${String(n).padStart(4, '0')}`;
}

function totalsOf(resolved: ResolvedLine[], fromDay: string): { totalRappen: number; totalBaseRappen: number; leadExpectedOn: string | null } {
  let totalRappen = 0;
  let totalBaseRappen = 0;
  let maxLead: number | null = null;
  for (const l of resolved) {
    totalRappen += l.lineTotalRappen;
    totalBaseRappen += l.lineTotalBaseRappen;
    if (l.leadTimeDays !== null) maxLead = maxLead === null ? l.leadTimeDays : Math.max(maxLead, l.leadTimeDays);
  }
  return { totalRappen, totalBaseRappen, leadExpectedOn: maxLead === null ? null : dateAddDays(fromDay, maxLead) };
}

const LINE_UPDATE_SQL =
  'UPDATE po_line SET item_id = ?, description = ?, qty = ?, unit_price_rappen = ?, unit_price_base_rappen = ?, tax_code = ?, project_id = ?, sort = ?, unit_price_micro = ?, line_total_rappen = ?, line_total_base_rappen = ?, price_unit = ?, qty_milli = ?, supplier_sku = ?, expected_on = ?, price_source = ? WHERE workspace_id = ? AND id = ?';
const LINE_INSERT_SQL = `INSERT INTO po_line (id, workspace_id, po_id, item_id, description, qty, unit_price_rappen, unit_price_base_rappen, tax_code, received_qty, billed_qty, project_id, sort, unit_price_micro, line_total_rappen, line_total_base_rappen, price_unit, qty_milli, supplier_sku, expected_on, price_source)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Write one resolved line in place (identity kept) or as a new row. Shared with the I01 apply (`poAmendment.ts`). */
export function writeResolvedLine(ctx: WorkspaceContext, poId: string, r: ResolvedLine, sort: number, existingId?: string): string {
  let id: string;
  if (existingId !== undefined) {
    ctx.store.db
      .prepare(LINE_UPDATE_SQL)
      .run(r.itemId, r.description, r.qty, r.unitPriceRappen, r.unitPriceBaseRappen, r.taxCode, r.projectId, sort, r.unitPriceMicro, r.lineTotalRappen, r.lineTotalBaseRappen, r.priceUnit, r.qtyMilli, r.supplierSku, r.expectedOn, r.priceSource, ctx.workspaceId, existingId);
    id = existingId;
  } else {
    id = ctx.ids.next('poline');
    ctx.store.db
      .prepare(LINE_INSERT_SQL)
      .run(id, ctx.workspaceId, poId, r.itemId, r.description, r.qty, r.unitPriceRappen, r.unitPriceBaseRappen, r.taxCode, r.projectId, sort, r.unitPriceMicro, r.lineTotalRappen, r.lineTotalBaseRappen, r.priceUnit, r.qtyMilli, r.supplierSku, r.expectedOn, r.priceSource);
  }
  // D236 W3PO: the agreement line and the purchase unit, only when the resolution named them (an I01 apply does not).
  if (r.blanketLineId !== undefined) {
    ctx.store.db.prepare('UPDATE po_line SET blanket_line_id = ? WHERE workspace_id = ? AND id = ?').run(r.blanketLineId, ctx.workspaceId, id);
  }
  if (r.purchaseFactor !== undefined) {
    ctx.store.db
      .prepare('UPDATE po_line SET purchase_unit = ?, purchase_factor = ? WHERE workspace_id = ? AND id = ?')
      .run(r.purchaseUnit ?? null, r.purchaseFactor ?? null, ctx.workspaceId, id);
  }
  return id;
}

/**
 * Reconcile a PO's lines to the newly resolved set, PRESERVING line identity (US-D02.6). A `po_line`
 * that already carries receipts is UPDATED IN PLACE rather than deleted and re-inserted, because
 * `goods_receipt_line.po_line_id` references it: a delete would break that FK and orphan the minted
 * D01 movements the whole discipline exists to protect. Matches new lines to existing ones by
 * `item_id` (first unclaimed). Refuses `qty_below_received` when a line with receipts is removed or its
 * ordered qty drops below what was received. Returns ok, or an err Result.
 */
function applyPoLines(ctx: WorkspaceContext, poId: string, existing: PoLineRow[], resolved: ResolvedLine[]): Result {
  const claimed = new Set<number>();
  const plan = resolved.map((r) => {
    let matchIdx = -1;
    if (r.itemId !== null) {
      matchIdx = existing.findIndex((e, i) => !claimed.has(i) && e.item_id === r.itemId);
      if (matchIdx >= 0) claimed.add(matchIdx);
    }
    return { r, existing: matchIdx >= 0 ? existing[matchIdx]! : undefined };
  });

  // A superseded line that carried receipts/bills and found no home in the new set is an orphan.
  for (let i = 0; i < existing.length; i++) {
    const e = existing[i]!;
    if (!claimed.has(i) && (e.received_qty > 0 || e.billed_qty > 0)) {
      return err('qty_below_received', { poLineId: e.id, receivedQty: e.received_qty, reason: 'line_removed_with_receipts' });
    }
  }
  // A matched line whose new ordered qty falls below what was already received is refused.
  for (const p of plan) {
    if (p.existing !== undefined && p.r.qtyMilli < p.existing.received_qty * MILLI) {
      return err('qty_below_received', { poLineId: p.existing.id, qty: p.r.qtyMilli / MILLI, receivedQty: p.existing.received_qty });
    }
  }

  // Delete only the unmatched, receipt-free existing lines (safe: no FK points at them).
  const keptIds = new Set(plan.filter((p) => p.existing !== undefined).map((p) => p.existing!.id));
  for (const e of existing) {
    if (!keptIds.has(e.id)) ctx.store.db.prepare('DELETE FROM po_line WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, e.id);
  }
  plan.forEach((p, i) => {
    writeResolvedLine(ctx, poId, p.r, i, p.existing?.id);
  });
  return ok({});
}

/** The stored lines of a PO as line inputs, so a header-only edit re-resolves exactly what is there. */
function carriedLinesOf(lines: PoLineRow[], microFactor?: { num: bigint; den: bigint }): PoLineInput[] {
  return lines.map((l) => {
    const m = lineMoneyOf(l);
    const x = l as PoLineRow & Partial<{ supplier_sku: string | null; expected_on: string | null }>;
    const micro = microFactor === undefined ? m.unitPriceMicro : Number((BigInt(m.unitPriceMicro) * microFactor.num * 2n + microFactor.den) / (microFactor.den * 2n));
    const input: PoLineInput = { qtyMilli: m.qtyMilli, unitPriceMicro: micro, priceUnit: m.priceUnit, taxCode: l.tax_code, projectId: l.project_id };
    if (l.item_id !== null) input.itemId = l.item_id;
    if (l.description !== null) input.description = l.description;
    if (x.supplier_sku) input.supplierSku = x.supplier_sku;
    if (x.expected_on) input.expectedOn = x.expected_on;
    // W3PO: a carried line keeps its agreement line and purchase unit (read as stated, not re-filled).
    const w = l as PoW3LineRow;
    if (w.blanket_line_id) input.blanketLineId = w.blanket_line_id;
    if (typeof w.purchase_factor === 'number' && w.purchase_factor > 0) {
      input.purchaseUnit = w.purchase_unit ?? null;
      input.purchaseFactor = w.purchase_factor;
    }
    return input;
  });
}

export interface PoUpsertInput {
  poId?: string;
  supplierContactId?: string;
  currency?: string;
  /** The lines; on an EDIT, absent keeps the stored lines (a header-only edit). */
  lines?: PoLineInput[];
  /** An internal note; on an edit `null` clears it, absent keeps it (D236 ek-po-note). */
  note?: string | null;
  orderDate?: string | null;
  /** A typed expected delivery date; `null` returns to the lead-time date (D236 ek-po-dates). */
  expectedOn?: string | null;
  supplierReference?: string | null;
  confirmedOn?: string | null;
  confirmedDeliveryOn?: string | null;
  confirmBy?: string | null;
  deliverToKind?: string | null;
  deliverToContactId?: string | null;
  deliverToText?: string | null;
  locationId?: string | null;
  paymentTermsDays?: number | null;
  incoterm?: string | null;
  incotermPlace?: string | null;
  shipVia?: string | null;
  headerText?: string | null;
  footerText?: string | null;
  ownerId?: string | null;
  /** D236 ek-po-project-head: the whole order for one project; fills every line that names none. */
  projectId?: string | null;
  language?: string | null;
  /**
   * I01 provenance: the source document this PO is minted from (e.g. an I00 requisition). Set ONLY on
   * CREATE (a PO's origin never changes); ignored on an update. Both must be present together.
   */
  sourceDocumentType?: string | null;
  sourceDocumentId?: string | null;
  /** D236 ek-blanket (e10): `blanket` makes a Rahmenbestellung (purchasing.blankets on); fixed at create. */
  kind?: string;
  /** D236 ek-blanket: the term of a blanket (inclusive YYYY-MM-DD; absent keeps, null clears). */
  validFrom?: string | null;
  validTo?: string | null;
  /** D236 ek-blanket-calloff: the blanket this order calls off (create only); its lines take the agreed price. */
  blanketId?: string | null;
  idempotencyKey?: string;
}

const HEADER_TEXT_FIELDS: readonly [keyof PoUpsertInput, string, number][] = [
  ['supplierReference', 'supplier_reference', 100],
  ['deliverToText', 'deliver_to_text', 1000],
  ['incotermPlace', 'incoterm_place', 200],
  ['shipVia', 'ship_via', 200],
  ['headerText', 'header_text', 5000],
  ['footerText', 'footer_text', 5000],
  ['ownerId', 'owner_id', 200],
];
/** D236 ek-po-texts: the workspace setting each order text defaults from on create. */
export const PO_TEXT_DEFAULTS: readonly [string, string][] = [
  ['header_text', 'purchasing.header_text'],
  ['footer_text', 'purchasing.footer_text'],
];
const HEADER_DATE_FIELDS: readonly [keyof PoUpsertInput, string][] = [
  ['orderDate', 'order_date'],
  ['confirmedOn', 'confirmed_on'],
  ['confirmedDeliveryOn', 'confirmed_delivery_on'],
  ['confirmBy', 'confirm_by'],
];

/** Validate the D236 header members and answer the column patch (`undefined` = keep, `null` = clear). */
function headerPatchOf(ctx: WorkspaceContext, input: PoUpsertInput): Result {
  const patch: Record<string, unknown> = {};
  for (const [field, column, max] of HEADER_TEXT_FIELDS) {
    const v = input[field];
    if (v === undefined) continue;
    if (v !== null && (typeof v !== 'string' || v.length > max)) return err('invalid_input', { field, max });
    patch[column] = v === null || (v as string).trim() === '' ? null : (v as string).trim();
  }
  for (const [field, column] of HEADER_DATE_FIELDS) {
    const v = input[field];
    if (v === undefined) continue;
    if (v !== null && !isIsoDay(v)) return err('invalid_input', { field, expected: 'YYYY-MM-DD' });
    patch[column] = v;
  }
  if (input.deliverToKind !== undefined) {
    const v = input.deliverToKind ?? 'own';
    if (!PO_DELIVER_TO_KINDS.includes(v)) return err('invalid_input', { field: 'deliverToKind', allowed: PO_DELIVER_TO_KINDS });
    patch.deliver_to_kind = v;
  }
  if (input.deliverToContactId !== undefined) {
    if (input.deliverToContactId !== null && !contactExists(ctx, input.deliverToContactId)) {
      return err('invalid_reference', { deliverToContactId: input.deliverToContactId });
    }
    patch.deliver_to_contact_id = input.deliverToContactId;
  }
  if (input.locationId !== undefined) {
    if (input.locationId !== null) {
      const loc = ctx.store.db.prepare('SELECT 1 FROM stock_location WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.locationId);
      if (loc === undefined) return err('invalid_reference', { locationId: input.locationId });
    }
    patch.location_id = input.locationId;
  }
  if (input.paymentTermsDays !== undefined) {
    const v = input.paymentTermsDays;
    if (v !== null && (!Number.isInteger(v) || v < 0 || v > 365)) return err('invalid_input', { field: 'paymentTermsDays', min: 0, max: 365 });
    patch.payment_terms_days = v;
  }
  if (input.incoterm !== undefined) {
    const v = input.incoterm === null ? null : String(input.incoterm).toUpperCase();
    if (v !== null && !INCOTERMS_2020.includes(v)) return err('invalid_input', { field: 'incoterm', allowed: INCOTERMS_2020 });
    patch.incoterm = v;
  }
  if (input.language !== undefined) {
    if (input.language !== null && !PO_LANGUAGES.includes(input.language)) return err('invalid_input', { field: 'language', allowed: PO_LANGUAGES });
    patch.language = input.language;
  }
  if (input.projectId !== undefined) {
    if (input.projectId !== null && readProject(ctx, input.projectId) === undefined) return err('invalid_reference', { projectId: input.projectId });
    patch.project_id = input.projectId;
  }
  if (input.note !== undefined) {
    if (input.note !== null && (typeof input.note !== 'string' || input.note.length > 5000)) return err('invalid_input', { field: 'note', max: 5000 });
    patch.note = input.note === null || input.note.trim() === '' ? null : input.note;
  }
  return ok({ patch });
}

function writeHeaderPatch(ctx: WorkspaceContext, poId: string, patch: Record<string, unknown>): void {
  const cols = Object.keys(patch);
  if (cols.length === 0) return;
  ctx.store.db
    .prepare(`UPDATE purchase_order SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
    .run(...cols.map((c) => patch[c]), ctx.workspaceId, poId);
}

function supplierDefaults(ctx: WorkspaceContext, contactId: string): { currency: string | null; paymentTermsDays: number | null; lang: string | null } {
  const row = ctx.store.db
    .prepare('SELECT default_currency, payment_terms_days, lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { default_currency: string | null; payment_terms_days: number | null; lang: string | null } | undefined;
  return { currency: row?.default_currency ?? null, paymentTermsDays: row?.payment_terms_days ?? null, lang: row?.lang ?? null };
}

export function poUpsert(ctx: WorkspaceContext, input: PoUpsertInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const isUpdate = typeof input.poId === 'string' && input.poId.length > 0;

  // Every state guard lives INSIDE `run` so `runTx` replays a stored success before the guard can
  // reject a retry (§H-IDEMPOTENT), and a genuine refusal THROWS and rolls back to ZERO rows.
  const run = (): Result => {
    const now = ctx.clock.now();
    let existing: PoRow | undefined;
    if (isUpdate) {
      existing = readPo(ctx, input.poId);
      if (existing === undefined) return poNotFound(input.poId);
      // THE SENT-PO FREEZE (D236 money path): a sent order changes only through a versioned I01 amendment
      // (`po_amendment_*`, or `po_revise`, its facade). A draft is the only order an upsert edits.
      if (existing.status !== 'draft') return err('invalid_transition', { poId: input.poId, status: existing.status, reason: 'sent_order_changes_through_amendment' });
    } else {
      if (!contactExists(ctx, input.supplierContactId)) return err('invalid_reference', { supplierContactId: input.supplierContactId });
    }
    const header = headerPatchOf(ctx, input);
    if (!header.ok) return header;
    const patch = (header as unknown as { patch: Record<string, unknown> }).patch;

    // D236 ek-blanket (e10): the kind is chosen at create and never changes; a blanket carries a term.
    const kind = existing !== undefined ? poKindOf(existing) : (input.kind ?? 'order');
    if (!isPoKind(kind)) return err('invalid_input', { field: 'kind', allowed: ['order', 'blanket'] });
    if (existing !== undefined && input.kind !== undefined && input.kind !== kind) return err('invalid_input', { field: 'kind', reason: 'kind_is_fixed' });
    if (existing === undefined && kind === 'blanket') {
      if (getSetting<boolean>(ctx, 'purchasing.blankets') !== true) return err('setting_off', { setting: 'purchasing.blankets' });
      patch.kind = 'blanket';
    }
    for (const [field, column] of [['validFrom', 'valid_from'], ['validTo', 'valid_to']] as const) {
      const v = input[field];
      if (v === undefined) continue;
      if (kind !== 'blanket') return err('invalid_input', { field, reason: 'blanket_only' });
      if (v !== null && !isIsoDay(v)) return err('invalid_input', { field, expected: 'YYYY-MM-DD' });
      patch[column] = v;
    }
    {
      const from = (patch.valid_from as string | null | undefined) ?? (existing as PoW3Row | undefined)?.valid_from ?? null;
      const to = (patch.valid_to as string | null | undefined) ?? (existing as PoW3Row | undefined)?.valid_to ?? null;
      if (from !== null && to !== null && to < from) return err('invalid_input', { field: 'validTo', reason: 'before_valid_from' });
    }
    // ek-blanket-calloff: a call-off names its blanket at create; an edit of a call-off draft keeps it.
    const blanketId = existing !== undefined ? ((existing as PoW3Row).blanket_id ?? null) : (input.blanketId ?? null);
    if (existing !== undefined && input.blanketId !== undefined && input.blanketId !== blanketId) return err('invalid_input', { field: 'blanketId', reason: 'blanket_is_fixed' });
    if (blanketId !== null && kind === 'blanket') return err('invalid_input', { field: 'blanketId', reason: 'blanket_cannot_call_off' });
    // ek-po-approval: an edit voids an approval or a pending submission (the approver saw another order).
    if (existing !== undefined && ((existing as PoD236Row).approval_status ?? null) !== null) patch.approval_status = null;

    const supplierContactId = existing ? existing.supplier_contact_id : (input.supplierContactId as string);
    const defaults = supplierDefaults(ctx, supplierContactId);
    // ek-price-currency (e7) and ek-po-currency: a stated currency wins; a NEW order without one takes the
    // supplier's currency under `supplier` (default), else CHF; an edit keeps its own.
    const rule = getSetting<string>(ctx, 'purchasing.price_currency');
    // A call-off takes its blanket's currency (the agreed prices are in it).
    const blanketCurrency = blanketId !== null && existing === undefined ? (readPo(ctx, blanketId)?.currency ?? null) : null;
    const currency =
      input.currency ??
      (existing ? existing.currency : blanketCurrency !== null ? blanketCurrency : rule === 'supplier' && defaults.currency !== null ? defaults.currency : 'CHF');
    const currencyChanged = existing !== undefined && currency !== existing.currency;

    // The project head (ek-po-project-head) fills every line that names no project of its own.
    const headProject = input.projectId !== undefined ? input.projectId : ((existing as PoD236Row | undefined)?.project_id ?? null);
    let lineInputs: PoLineInput[];
    let carried = false;
    if (input.lines !== undefined) {
      lineInputs = input.lines;
    } else if (existing !== undefined) {
      // A header-only edit keeps the stored lines; a currency change converts their prices at today's rates.
      let factor: { num: bigint; den: bigint } | undefined;
      if (currencyChanged) {
        const from = resolveFxRate(ctx, { currency: existing.currency, date: bookToday(ctx, now) });
        if (!from.ok) return from;
        const to = resolveFxRate(ctx, { currency, date: bookToday(ctx, now) });
        if (!to.ok) return to;
        factor = { num: from.resolved.rateScaled, den: to.resolved.rateScaled };
      }
      lineInputs = carriedLinesOf(readPoLines(ctx, existing.id), factor);
      carried = true;
    } else {
      lineInputs = [];
    }
    if (headProject !== null && headProject !== undefined) {
      lineInputs = lineInputs.map((l) => (l.projectId === undefined || l.projectId === null || l.projectId === '' ? { ...l, projectId: headProject } : l));
    }
    // ek-blanket-calloff: the agreed price before the supplier price; an overrun warns, never refuses.
    let fromAgreement: boolean[] = [];
    let warnings: Record<string, unknown>[] = [];
    if (blanketId !== null && !carried) {
      const orderDay = (patch.order_date as string | null | undefined) ?? (existing as PoD236Row | undefined)?.order_date ?? bookToday(ctx, now);
      const callOff = prepareCallOff(ctx, { blanketId, supplierContactId, orderDate: orderDay, currency, ...(existing !== undefined ? { poId: existing.id } : {}) }, lineInputs as CallOffLineInput[]);
      if (!callOff.ok) return callOff;
      const c = callOff as unknown as { lines: PoLineInput[]; fromAgreement: boolean[]; warnings: Record<string, unknown>[] };
      lineInputs = c.lines;
      fromAgreement = c.fromAgreement;
      warnings = c.warnings;
      if (existing === undefined) patch.blanket_id = blanketId;
    }
    const resolvedLines = resolveLines(ctx, supplierContactId, currency, lineInputs, { carried, day: bookToday(ctx, now) });
    if (!resolvedLines.ok) return resolvedLines;
    const resolved = (resolvedLines as unknown as { lines: ResolvedLine[] }).lines;
    resolved.forEach((r, i) => {
      if (fromAgreement[i] === true) r.priceSource = 'blanket';
    });
    const fxRate = (resolvedLines as unknown as { fxRate: string }).fxRate;
    const isBase = (resolvedLines as unknown as { isBase: boolean }).isBase;

    let poId: string;
    let created: boolean;
    let existingLines: PoLineRow[];
    const orderDate = (patch.order_date as string | null | undefined) ?? (existing as PoD236Row | undefined)?.order_date ?? bookToday(ctx, now);
    if (isUpdate) {
      poId = input.poId as string;
      created = false;
      existingLines = readPoLines(ctx, poId);
    } else {
      poId = ctx.ids.next('po');
      created = true;
      existingLines = [];
      // Provenance is a matched pair or nothing: never a half-link.
      const srcType = typeof input.sourceDocumentType === 'string' && input.sourceDocumentType.length > 0 ? input.sourceDocumentType : null;
      const srcId = typeof input.sourceDocumentId === 'string' && input.sourceDocumentId.length > 0 ? input.sourceDocumentId : null;
      ctx.store.db
        .prepare(
          `INSERT INTO purchase_order (id, workspace_id, number, supplier_contact_id, status, revision, currency, total_rappen, total_base_rappen, fx_rate, expected_on, sent_artifact_ref, note, source_document_type, source_document_id, created_at, updated_at, order_date)
           VALUES (?, ?, ?, ?, 'draft', 1, ?, 0, 0, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(poId, ctx.workspaceId, nextPoNumber(ctx, orderDate), supplierContactId, currency, isBase ? null : fxRate, srcType, srcId, now, now, orderDate);
      // The supplier's defaults on a new order: payment terms (ek-po-terms) and language (ek-po-language).
      if (patch.payment_terms_days === undefined && defaults.paymentTermsDays !== null) patch.payment_terms_days = defaults.paymentTermsDays;
      if (patch.language === undefined && defaults.lang !== null && PO_LANGUAGES.includes(defaults.lang)) patch.language = defaults.lang;
      // D236 ek-po-texts: the workspace's standing header and footer texts on a new order (empty: none); the order's
      // own text is edited after, and a text given on the create call wins.
      for (const [column, key] of PO_TEXT_DEFAULTS) {
        if (patch[column] !== undefined) continue;
        const text = getSetting<string>(ctx, key);
        if (typeof text === 'string' && text.trim() !== '') patch[column] = text.trim();
      }
    }
    // Reconcile lines PRESERVING identity so a revised PO's receipts (goods_receipt_line FK) are never
    // orphaned; refuses qty_below_received (US-D02.6).
    const applied = applyPoLines(ctx, poId, existingLines, resolved);
    if (!applied.ok) return applied;
    const totals = totalsOf(resolved, orderDate);
    // ek-po-dates: a typed expected date stays; null returns to the lead-time date.
    let expectedOn: string | null;
    let manual: number;
    if (input.expectedOn !== undefined && input.expectedOn !== null) {
      if (!isIsoDay(input.expectedOn)) return err('invalid_input', { field: 'expectedOn', expected: 'YYYY-MM-DD' });
      expectedOn = input.expectedOn;
      manual = 1;
    } else if (input.expectedOn === undefined && existing !== undefined && ((existing as PoD236Row).expected_on_manual ?? 0) === 1) {
      expectedOn = existing.expected_on;
      manual = 1;
    } else {
      expectedOn = totals.leadExpectedOn;
      manual = 0;
    }
    // ek-po-currency-edit: the currency is WRITTEN (it used to convert the lines and keep the old code).
    ctx.store.db
      .prepare('UPDATE purchase_order SET currency = ?, total_rappen = ?, total_base_rappen = ?, expected_on = ?, expected_on_manual = ?, fx_rate = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(currency, totals.totalRappen, totals.totalBaseRappen, expectedOn, manual, isBase ? null : fxRate, now, ctx.workspaceId, poId);
    writeHeaderPatch(ctx, poId, patch);

    const detail = poDetail(ctx, poId);
    if (!detail.ok) return detail;
    const withId = { ...(detail as unknown as Record<string, unknown>), poId, ...(blanketId !== null ? { warnings } : {}) };
    // po.drafted fires only on CREATE (result.draftedPoId present), never on every draft edit.
    return ok(created ? { ...withId, draftedPoId: poId } : withId);
  };

  return runTx(ctx, 'po_upsert', input.idempotencyKey, run);
}

export interface PoSendInput {
  poId?: string;
  idempotencyKey?: string;
}

/** D236 ek-po-approval: whether this order must be approved before it is sent. */
export function poNeedsApproval(ctx: WorkspaceContext, po: PoRow): boolean {
  const threshold = getSetting<number>(ctx, 'purchasing.approval_threshold_rappen');
  return threshold > 0 && po.total_base_rappen >= threshold && (po as PoD236Row).approval_status !== 'approved';
}

/**
 * `draft -> sent` (P7). Renders the outbound PO PDF (D236 ek-send-pdf), files it ONCE in E00 linked to the
 * order (`poPdf.ts`), and stops (Pattern P8): it returns `{ transmitted:false }` and NEVER emails the supplier on
 * its own; transmission needs the approval dial.
 */
export function poSend(ctx: WorkspaceContext, input: PoSendInput, render?: (ctx: WorkspaceContext, poId: string) => Result): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (!isPoTransitionAllowed(po.status, 'sent')) return err('invalid_transition', { poId: po.id, from: po.status, to: 'sent' });
    // A zero-line PO cannot leave draft (spec §2 boundary).
    if (readPoLines(ctx, po.id).length === 0) return err('no_lines', { poId: po.id });
    if (poNeedsApproval(ctx, po)) return err('approval_required', { poId: po.id, totalBaseRappen: po.total_base_rappen, approvalStatus: (po as PoD236Row).approval_status ?? null });
    const artifactRef = `po-artifact/${po.id}/rev${po.revision}`;
    const now = ctx.clock.now();
    ctx.store.db
      .prepare("UPDATE purchase_order SET status = 'sent', sent_artifact_ref = ?, sent_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(artifactRef, now, now, ctx.workspaceId, po.id);
    let fileId: string | null = null;
    if (render !== undefined) {
      const filed = render(ctx, po.id);
      if (!filed.ok) return filed;
      fileId = (filed as unknown as { fileId: string }).fileId;
      ctx.store.db.prepare('UPDATE purchase_order SET sent_file_id = ? WHERE workspace_id = ? AND id = ?').run(fileId, ctx.workspaceId, po.id);
    }
    // D236 ek-use-price-learn (`purchasing.learn_supplier_price = on_send`) and ek-use-item-cost
    // (`purchasing.update_item_cost = on_send`): the send is the moment, in the same transaction. Both are no-ops
    // under their defaults. A blanket's agreed prices are not a supplier's list price, so it teaches nothing.
    const learned = poKindOf(po) === 'blanket' ? [] : learnSupplierPricesFromPo(ctx, po.id).learned;
    const itemCosts = poKindOf(po) === 'blanket' ? [] : followItemCost(ctx, 'send', { poId: po.id }).changed;
    const detail = poDetail(ctx, po.id);
    if (!detail.ok) return detail;
    return ok({ ...(detail as unknown as Record<string, unknown>), sentPoId: po.id, artifactRef, fileId, transmitted: false, learnedPrices: learned.length, itemCostsChanged: itemCosts.length });
  };

  return runTx(ctx, 'po_send', input.idempotencyKey, run);
}

export interface PoSimpleInput {
  poId?: string;
  reason?: string | null;
  idempotencyKey?: string;
}

/** `po.closeShort`: waive the remaining open quantity, `sent -> closed` (US-D02.4). */
export function poCloseShort(ctx: WorkspaceContext, input: PoSimpleInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (!isPoTransitionAllowed(po.status, 'closed')) return err('invalid_transition', { poId: po.id, from: po.status, to: 'closed' });
    ctx.store.db
      .prepare("UPDATE purchase_order SET status = 'closed', updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(ctx.clock.now(), ctx.workspaceId, po.id);
    const detail = poDetail(ctx, po.id);
    if (!detail.ok) return detail;
    return ok({ ...(detail as unknown as Record<string, unknown>), closedPoId: po.id });
  };

  return runTx(ctx, 'po_close_short', input.idempotencyKey, run);
}

/** `po.cancel`: `draft|sent -> cancelled`, ONLY while nothing has been received (US-D02.5). D236 ek-po-cancel: a reason is kept. */
export function poCancel(ctx: WorkspaceContext, input: PoSimpleInput, render?: (ctx: WorkspaceContext, poId: string) => Result): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (!isPoTransitionAllowed(po.status, 'cancelled')) return err('invalid_transition', { poId: po.id, from: po.status, to: 'cancelled' });
    // has_receipts guard: a PO with any receipt leaves through close-short, never cancel (US-D02.5).
    if (readPoLines(ctx, po.id).some((l) => l.received_qty > 0)) return err('has_receipts', { poId: po.id });
    const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
    ctx.store.db
      .prepare("UPDATE purchase_order SET status = 'cancelled', cancel_reason = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(reason, ctx.clock.now(), ctx.workspaceId, po.id);
    // D236 ek-po-cancel: a SENT order's Storno is rendered and filed once in E00 beside the sent order's PDF (a draft
    // was never sent, so it has no Storno). A failure rolls the cancel back.
    let stornoFileId: string | null = null;
    if (po.status === 'sent' && render !== undefined) {
      const filed = render(ctx, po.id);
      if (!filed.ok) return filed;
      stornoFileId = (filed as unknown as { fileId: string }).fileId;
    }
    const detail = poDetail(ctx, po.id);
    if (!detail.ok) return detail;
    // A sent order's Storno reaches the supplier only through the dial (P8): the result offers it, it never mails.
    return ok({ ...(detail as unknown as Record<string, unknown>), cancelledPoId: po.id, stornoToSupplier: po.status === 'sent', stornoFileId, transmitted: false });
  };

  return runTx(ctx, 'po_cancel', input.idempotencyKey, run);
}

/**
 * `po.revise`, D236 ek-amd-revise: the I01 FACADE. A sent order is never sent back to draft (that broke the
 * sent-PO freeze: the draft could then be rewritten with no version kept). It opens (or returns) the ONE open
 * amendment of the order, so every change of a sent order is a versioned amendment like the others
 * (I01 §140). `reopenAsDraft` survives nowhere: the old `po_revision` rows stay readable.
 */
export function poRevise(
  ctx: WorkspaceContext,
  input: PoSimpleInput,
  startAmendment: (ctx: WorkspaceContext, input: { poId?: string; reason?: string; idempotencyKey?: string }) => Result,
): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  // The whole facade is ONE idempotent write: a replay under the same key answers what the first call answered.
  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    if (po.status !== 'sent' && po.status !== 'received') return err('invalid_transition', { poId: po.id, from: po.status, to: 'amendment' });
    const open = ctx.store.db
      .prepare("SELECT id FROM po_amendment WHERE workspace_id = ? AND po_id = ? AND status IN ('draft', 'pending_approval')")
      .get(ctx.workspaceId, po.id) as { id: string } | undefined;
    if (open !== undefined) return ok({ poId: po.id, amendmentId: open.id, reused: true });
    const started = startAmendment(ctx, {
      poId: po.id,
      ...(typeof input.reason === 'string' && input.reason.length > 0 ? { reason: input.reason } : {}),
    });
    if (!started.ok) return started;
    const amendment = (started as unknown as { amendment: { id: string } }).amendment;
    return ok({ poId: po.id, amendmentId: amendment.id, reused: false, amendment });
  };
  return runTx(ctx, 'po_revise', input.idempotencyKey, run);
}

// --- Reads -------------------------------------------------------------------------------------

export interface PoListInput {
  status?: string;
  supplierContactId?: string;
  savedViewId?: string;
  /** D236 ek-list-filters: order date from / to (inclusive), a text search, only overdue, only unconfirmed. */
  from?: string;
  to?: string;
  q?: string;
  overdue?: boolean;
  unconfirmed?: boolean;
  billingStatus?: string;
  /** D236 ek-blanket: `order` or `blanket`. */
  kind?: string;
  /** D236 ek-blanket-remaining: the call-offs of one blanket. */
  blanketId?: string;
}

export function poList(ctx: WorkspaceContext, input: PoListInput): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  // A `po` saved view (G00) merges its stored filters UNDERNEATH any filter named explicitly here.
  const named: Record<string, unknown> = {};
  for (const k of ['status', 'supplierContactId', 'savedViewId', 'from', 'to', 'q', 'overdue', 'unconfirmed', 'billingStatus', 'kind', 'blanketId'] as const) {
    if (input[k] !== undefined) named[k] = input[k];
  }
  const viewed = applySavedView(ctx, 'po', named);
  if (!viewed.ok) return viewed;
  const f = viewed.filter as PoListInput;
  for (const k of ['from', 'to'] as const) {
    if (f[k] !== undefined && !isIsoDay(f[k])) return err('invalid_input', { field: k, expected: 'YYYY-MM-DD' });
  }
  const clauses: string[] = ['po.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof f.status === 'string' && f.status.length > 0) {
    clauses.push('po.status = ?');
    params.push(f.status);
  }
  if (typeof f.supplierContactId === 'string' && f.supplierContactId.length > 0) {
    clauses.push('po.supplier_contact_id = ?');
    params.push(f.supplierContactId);
  }
  if (typeof f.from === 'string') {
    clauses.push('COALESCE(po.order_date, substr(po.created_at, 1, 10)) >= ?');
    params.push(f.from);
  }
  if (typeof f.to === 'string') {
    clauses.push('COALESCE(po.order_date, substr(po.created_at, 1, 10)) <= ?');
    params.push(f.to);
  }
  if (typeof f.kind === 'string' && f.kind.length > 0) {
    clauses.push("COALESCE(po.kind, 'order') = ?");
    params.push(f.kind);
  }
  if (typeof f.blanketId === 'string' && f.blanketId.length > 0) {
    clauses.push('po.blanket_id = ?');
    params.push(f.blanketId);
  }
  if (f.overdue === true) {
    clauses.push("po.status = 'sent' AND po.expected_on IS NOT NULL AND po.expected_on < ?");
    params.push(today(ctx));
  }
  if (f.unconfirmed === true) {
    clauses.push("po.status = 'sent' AND po.confirmed_on IS NULL AND (po.confirm_by IS NULL OR po.confirm_by <= ?)");
    params.push(today(ctx));
  }
  if (typeof f.q === 'string' && f.q.trim().length > 0) {
    const like = `%${f.q.trim().toLowerCase()}%`;
    clauses.push('(lower(po.number) LIKE ? OR lower(COALESCE(c.name, \'\')) LIKE ? OR lower(COALESCE(po.supplier_reference, \'\')) LIKE ?)');
    params.push(like, like, like);
  }
  const rows = ctx.store.db
    .prepare(`SELECT po.* FROM purchase_order po LEFT JOIN contact c ON c.id = po.supplier_contact_id AND c.workspace_id = po.workspace_id WHERE ${clauses.join(' AND ')} ORDER BY po.created_at DESC, po.id DESC`)
    .all(...params) as PoRow[];
  let pos = rows.map((r) => poView(ctx, r));
  if (typeof f.billingStatus === 'string' && f.billingStatus.length > 0) pos = pos.filter((p) => p.billingStatus === f.billingStatus);
  return ok({ pos });
}

/**
 * D211: how many purchase orders `poList` lists for each of `statuses`, summed, as one COUNT over the
 * same table and tenant fence (the area figure "open" is `sent`: ordered and not yet fully received).
 */
export function countPurchaseOrders(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM purchase_order WHERE workspace_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
    .get(ctx.workspaceId, ...statuses) as { n: number };
  return row.n;
}

export function poGet(ctx: WorkspaceContext, input: { poId?: string; savedViewId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  return poDetail(ctx, typeof input.poId === 'string' ? input.poId : '');
}

/**
 * `po.openLines` (P5): every PO line with `received_qty < qty` on a `sent` PO, with
 * `open_qty = qty - received_qty`. The backorder queue (US-D02.4); an agent polls it after a receipt.
 */
export function poOpenLines(ctx: WorkspaceContext, input: { supplierContactId?: string; savedViewId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const viewed = applySavedView(ctx, 'po', {
    ...(input.supplierContactId !== undefined ? { supplierContactId: input.supplierContactId } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as { supplierContactId?: string };
  const clauses: string[] = ["po.workspace_id = ?", "po.status = 'sent'", 'l.received_qty < l.qty'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof f.supplierContactId === 'string' && f.supplierContactId.length > 0) {
    clauses.push('po.supplier_contact_id = ?');
    params.push(f.supplierContactId);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS lineId, l.po_id AS poId, po.number AS poNumber, po.supplier_contact_id AS supplierContactId,
              l.item_id AS itemId, l.description AS description, l.qty AS qty, l.received_qty AS receivedQty,
              (l.qty - l.received_qty) AS openQty
         FROM po_line l JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY po.created_at, l.sort`,
    )
    .all(...params) as Record<string, unknown>[];
  return ok({ lines: rows });
}

export { resolveLines as resolvePoLines, lineMoneyOf };
export type { PoStatus, ResolvedLine as ResolvedPoLine };
