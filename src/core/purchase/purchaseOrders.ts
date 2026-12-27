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

import { erasedContactRefusal } from '../sales/erasedContacts.js';
import type { WorkspaceContext } from '../context.js';
import { agreedPlaces, linePlaceProblem, placeCleared, placeName, placeOf, placesOn } from './linePlaces.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { resolveTax } from '../vat/resolveTax.js';
import { effectiveRateBp } from '../vat/applyVat.js';
import { resolveFxRate } from '../fx/rates.js';
import { RATE_SCALE } from '../fx/rateMath.js';
import { applySavedView } from '../customization/views.js';
import { readProject } from '../projects/index.js';
import { getSetting } from '../settings/settings.js';
import { reachesThresholdIn } from '../settings/thresholdRule.js';
import { bringsGoodsSql } from './openOrders.js';
import { isPoTransitionAllowed } from './poEnums.js';
import type { PoStatus } from './poEnums.js';
import {
  itemNameOf,
  runTx,
  readPo,
  readPoLines,
  contactExists,
  poNotFound,
} from './poShared.js';
import type { PoRow, PoLineRow } from './poShared.js';
import { resolvePoLineTaxCode, keepStoredPurchaseCodes, PURCHASE_LINE_TAX_KINDS } from './poTaxCode.js';
import { keepOrderLineAccounts } from './itemPurchaseFill.js';
import type { PoLineTaxResolution, PurchaseLineFill } from './poTaxCode.js';
import { lineTotalRappen, lineBases, microToRappen, priceIsUnknown, qtyMilliOf, wholeQtyOf, lineMoneyOf, MICRO_PER_RAPPEN, MILLI } from './poLineMath.js';
// D236 Einkauf (W3PO): blanket orders and call-offs, purchase units.
import { isPoKind } from './poW3Schema.js';
import { blanketState, poKindOf, prepareCallOff } from './poW3.js';
import { factorOf, isUnitRefusal, purchaseUnitOf } from './orderUnit.js';
import type { PoW3Row, PoW3LineRow, CallOffLineInput } from './poW3.js';
import { openQtyOf, reservedByBills } from '../procurement/threeWayMatch.js';
import { carriedPrice, filledPrice, isFilledPrice } from './linePrice.js';
import { orderHeadOf, supplierDefaults } from './orderHead.js';
import { leadTimeOf } from './leadTime.js';
import { minimumRefusal, sentBelowMinimumView } from './supplierMinimum.js';
import { learnSupplierPricesFromPo, priceOnLine } from './supplierPrices.js';
import { followItemCost } from './itemCostFollow.js';
import { bookToday } from '../time/day.js';
import { judgeTermsRule, termsRuleAnswer } from '../setup/paymentTerms.js';
import { poHoldRefusal, poHoldView, poReleaseView } from './orderHold.js';
// D00 G3 (US-D00.41, .46): is_purchased and the receiving warehouse's purchase block, one check.
import { purchaseLineProblem, siteLeadTimeFor, blockWarningText, parseBlockWarning, auditBlockOverride } from '../sales/itemSite.js';
import type { BlockWarningStamp } from '../sales/itemSite.js';
import { movePoStatus } from './poStatusWrite.js';
import { keepPriceStatements, priceStatementsOf, readPriceStatements, standingWord, statementView } from './priceStatement.js';
import type { PriceOnOrder, PriceStatementInput, PriceStatementRow } from './priceStatement.js';
import { looksLikeTillsOwnPrice } from './tillsOwnPrice.js';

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
  /** The currency the stated price is in, when it is not the order's: it is converted (`linePrice.ts`). Not an input of the verb. */
  priceCurrency?: string;
  /** The price comes from another document (a request's estimate): nobody typed it for this order. Not an input of the verb. */
  priceCarried?: boolean;
  /** The number is one TILL made itself (a price a request found and converted, the item's cost): signed on the order. Not an input of the verb. */
  priceOfTill?: boolean;
  /** «This is his price, and this is whose word it is» (`priceStatement.ts`); absent: nobody stated it. */
  priceStatement?: PriceStatementInput | null;
  taxCode?: string | null;
  /**
   * B03, the project cost dimension: the B00 project this ordered line is for. A REPORTING tag
   * (D02 stays off the money path): B03's accrued_purchases/committed components read it.
   */
  projectId?: string | null;
  supplierSku?: string | null;
  expectedOn?: string | null;
  /** D354 buy-places: the place this line is delivered to; absent or null goes where the order goes. */
  locationId?: string | null;
  /** Nobody knows the price yet, and nothing is looked up for it: a line carried by an edit, a copy or a conversion. */
  priceUnknown?: boolean;
  /** D236 ek-blanket-calloff: the agreement line a call-off line draws on (filled from the item when absent). */
  blanketLineId?: string | null;
  /** D236 ek-line-unit: the purchase unit (a label such as Karton) and how many stock units one is. */
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  /** D00 G3 (US-D00.46): override a `refuse` purchase block for this line once (`override_item_block`), with a reason. */
  overrideBlock?: boolean | null;
  overrideReason?: string | null;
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
  /** D354: written only when defined; null goes where the order goes. */
  locationId?: string | null;
  /**
   * `explicit`: a person or an agent stated this price for this order; only such a price is news about the supplier.
   * `carried`: TILL converted a stated price, or took it over from a request. `unknown`: nobody stated or found a price. The
   * stored amounts are 0 then, and every reader says "not known".
   */
  priceSource: 'explicit' | 'carried' | 'supplier' | 'item_cost' | 'blanket' | 'unknown';
  /** TILL converted this price into the order's currency, or took the item's own cost: nobody's word (`priceStatement.ts`). */
  priceOfTill: boolean;
  leadTimeDays: number | null;
  /** W3PO: the agreement line, written only when defined. The unit is written with every line (an I01 apply has its own SQL). */
  blanketLineId?: string | null;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  /**
   * D00 G3 (R1): the block warning stamped at fill (JSON, `blockWarningText`); written only when defined, so a carried
   * line of an edit and an I01 apply keep the stamp the line was written with.
   */
  blockWarning?: string | null;
  /** D00 G3: the item whose block was overridden on this line, audited when the line is written. */
  blockOverriddenItemId?: string;
}

/** The key a purchase unit is recognised by on an order or its agreement (`ResolveOptions.knownUnits`). */
export function unitKey(itemId: string | null, unit: unknown, factor: unknown): string {
  return `${itemId ?? ''}\u0000${typeof unit === 'string' ? unit.trim() : ''}\u0000${typeof factor === 'number' ? factor : ''}`;
}

export function unitsOnOrder(lines: readonly PoLineRow[]): Set<string> {
  return new Set((lines as readonly PoW3LineRow[]).filter((l) => factorOf(l.purchase_factor) > 1).map((l) => unitKey(l.item_id, l.purchase_unit, l.purchase_factor)));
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

interface ResolveOptions {
  /** The order's fixed rate (scaled) for its currency; else today's. */
  rateScaled?: bigint;
  /** Carried lines of an edit: a stored sales code is dropped and refilled, never refused (existing POs stay readable). */
  carried?: boolean;
  /** Lines that already stand on this order, written again by the engine: no block is read and their stamp stays. */
  standing?: boolean;
  /**
   * The units that already stand on this order or on the agreement it draws on (`unitKey`), so an edit or a call-off
   * keeps them although `purchasing.purchase_units` was switched off since. A new unit still needs the setting.
   */
  knownUnits?: ReadonlySet<string>;
  /** D354: the places already on the order (`linePlaces.ts` `placesOn`). */
  knownPlaces?: ReadonlySet<string>;
  /** The act's book day (one clock read per act, engine-book-day): the day prices and rates are read on. */
  day?: string;
  /** D00 G3 (US-D00.41, .46): the location the PO receives into (its warehouse's purchase block applies). */
  locationId?: string | null;
  /** US-D00.14a: the day an item's own input VAT code must be valid on (the order date). Absent: `day`. */
  taxDay?: string;
  /** D00 G3: where a `warn` purchase block is reported (it never refuses). */
  warnings?: Record<string, unknown>[];
}

/**
 * Validate and price every line ONCE at upsert (P5 snapshot, never a cache that can drift). Each line:
 * item reference checked (§H-TENANT); qty positive (thousandths); price the caller's explicit value or the
 * supplier's price in the order currency (ek-price-currency); VAT code through THE chokepoint (`poTaxCode.ts`);
 * the line amount rounded once, and its CHF base allocated over the line totals (§H-FX, e15).
 */
export function resolveLines(ctx: WorkspaceContext, supplierContactId: string, currency: string, lines: PoLineInput[], opts: ResolveOptions = {}): Result {
  const day = opts.day ?? today(ctx);
  const fx = resolveFxRate(ctx, { currency, date: day });
  if (!fx.ok) return fx;
  const rateScaled = opts.rateScaled ?? fx.resolved.rateScaled;
  const fill = getSetting<PurchaseLineFill>(ctx, 'items.purchase_line.fill');

  const resolved: ResolvedLine[] = [];
  let position = 0;
  for (const line of lines) {
    position += 1;
    let itemId: string | null = null;
    let item: ItemFacts | undefined;
    // D00 G3 (R1): the block warning this NEW line keeps; null when no block spoke.
    let stamp: BlockWarningStamp | null = null;
    // D354 buy-places: the line's own place; none goes where the order goes.
    const place = typeof line.locationId === 'string' && line.locationId.length > 0 ? line.locationId : null;
    if (place !== null && opts.carried !== true) {
      const odd = linePlaceProblem(ctx, place, position, opts.knownPlaces);
      if (odd !== null) return odd;
    }
    if (line.itemId !== undefined && line.itemId !== null && line.itemId.length > 0) {
      item = itemFacts(ctx, line.itemId);
      if (item === undefined) return err('invalid_reference', { itemId: line.itemId });
      itemId = line.itemId;
      // D00 G3 (US-D00.41, .46): an item not bought, or blocked for purchase in the receiving warehouse, is refused
      // on a NEW line; a carried line of an edit keeps what it was (a block never changes a line already written).
      if (opts.carried !== true && opts.standing !== true) {
        const purchase = purchaseLineProblem(ctx, line.itemId, place ?? opts.locationId ?? null, position, line);
        if (purchase !== undefined && 'refusal' in purchase) return purchase.refusal;
        if (purchase !== undefined && 'warning' in purchase) {
          opts.warnings?.push({ code: purchase.warning.scope === 'site_stock_type' ? 'item_not_kept_here' : 'item_blocked_for_purchase', position, itemId, ...purchase.warning, overridden: purchase.stamp.overridden });
          stamp = purchase.stamp;
        }
      }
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
    const known = opts.knownUnits?.has(unitKey(itemId, line.purchaseUnit, line.purchaseFactor)) === true;
    const statedUnit = purchaseUnitOf(ctx, line.purchaseUnit, line.purchaseFactor, position, known);
    if (isUnitRefusal(statedUnit)) return statedUnit;
    let purchaseUnit = statedUnit.unit;
    let purchaseFactor = statedUnit.factor;

    // Price: an explicit micro or Rappen price wins; else the supplier's price (only for an item line), in the
    // order currency; else it is not known (`unknown`): the line stays on the draft and `po_send` refuses it by name.
    let unitPriceMicro = 0;
    let priceSource: ResolvedLine['priceSource'] = 'unknown';
    let leadTimeDays: number | null = null;
    let filledSku: string | null = null;
    let priceOfTill = false;
    if (typeof line.unitPriceMicro === 'number') {
      if (!Number.isInteger(line.unitPriceMicro) || line.unitPriceMicro < 0) return err('invalid_input', { field: 'unitPriceMicro', position });
      unitPriceMicro = line.unitPriceMicro;
      priceSource = 'explicit';
    } else if (typeof line.unitPriceRappen === 'number') {
      if (!Number.isInteger(line.unitPriceRappen) || line.unitPriceRappen < 0) return err('invalid_input', { field: 'unitPriceRappen', position });
      unitPriceMicro = line.unitPriceRappen * MICRO_PER_RAPPEN;
      priceSource = 'explicit';
    } else if (itemId !== null && line.priceUnknown !== true) {
      // ek-line-unit: a line that names no unit takes the one of its price, with the setting on (`linePrice.ts`).
      const filled = filledPrice(ctx, { supplierContactId, itemId, day, currency, rateScaled, qtyMilli, purchaseUnit, purchaseFactor, priceUnit: line.priceUnit ?? null });
      if (!isFilledPrice(filled)) return 'error' in filled && filled.error === 'currency_mismatch' ? { ...filled, position } : filled;
      unitPriceMicro = filled.unitPriceMicro ?? 0;
      ({ priceUnit, purchaseUnit, purchaseFactor } = filled);
      priceSource = filled.hit.source;
      priceOfTill = filled.unitPriceMicro !== null && (filled.hit.source === 'item_cost' || filled.hit.currency !== currency);
      leadTimeDays = filled.hit.leadTimeDays;
      filledSku = filled.hit.supplierSku ?? null;
    }
    // A price stated in another currency than the order (a copied free-text line, an order whose currency changes).
    if (priceSource === 'explicit' && typeof line.priceCurrency === 'string' && line.priceCurrency !== currency) {
      const carried = carriedPrice(ctx, { unitPriceMicro, priceUnit, from: line.priceCurrency, to: currency, day, rateScaled });
      if (!carried.ok) return carried;
      ({ unitPriceMicro, priceUnit } = carried as unknown as { unitPriceMicro: number; priceUnit: number });
      priceSource = 'carried';
      priceOfTill = true;
    }
    if (priceSource === 'explicit' && line.priceCarried === true) priceSource = 'carried';
    if (line.priceOfTill === true && priceSource === 'carried') priceOfTill = true;
    // D00 G3 (use-site, US-D00.45, .46): the receiving warehouse's row names the lead time first, while
    // items.site_records is on; off, or no lead time there: the supplier price's, exactly as before.
    if (itemId !== null) leadTimeDays = siteLeadTimeFor(ctx, itemId, place ?? opts.locationId) ?? leadTimeDays;
    if (itemId !== null && filledSku === null && fill === 'all') {
      filledSku = priceOnLine(ctx, { supplierContactId, itemId, at: day, qtyMilli, factor: purchaseFactor })?.hit.supplierSku ?? null;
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
      day: opts.taxDay ?? day,
    });
    if (!tax.ok) return tax;
    opts.warnings?.push(...((tax as unknown as PoLineTaxResolution).warnings ?? []));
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
      locationId: place,
      priceSource,
      priceOfTill,
      leadTimeDays,
      ...(line.blanketLineId !== undefined ? { blanketLineId: line.blanketLineId } : {}),
      // Always written: a line that names no unit counts in the main unit, whatever the line it replaces counted in.
      purchaseUnit,
      purchaseFactor,
      // D00 G3 (R1): a NEW line is stamped (null clears nothing it never had); a carried line keeps its stored stamp.
      ...(opts.carried !== true && opts.standing !== true && itemId !== null ? { blockWarning: blockWarningText(stamp) } : {}),
      ...(stamp !== null && stamp.overridden && itemId !== null ? { blockOverriddenItemId: itemId } : {}),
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
  const frac = (scaled % RATE_SCALE).toString().padStart(12, '0').replace(/(?<!0)0+$/, '');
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

/** The price of a stored line in the words a statement hangs on, null for a line without an item or a price. */
export function priceOnStoredLine(po: Pick<PoRow, 'currency'>, l: PoLineRow): PriceOnOrder | null {
  if (l.item_id === null || priceIsUnknown(l)) return null;
  const m = lineMoneyOf(l);
  const w = l as PoW3LineRow;
  return { itemId: l.item_id, currency: po.currency, unitPriceMicro: m.unitPriceMicro, priceUnit: m.priceUnit, purchaseUnit: w.purchase_unit ?? null, purchaseFactor: w.purchase_factor ?? null };
}

function lineView(po: Pick<PoRow, 'currency'>, l: PoLineRow, words: readonly PriceStatementRow[]) {
  const m = lineMoneyOf(l);
  const x = l as PoLineRow & Partial<{ supplier_sku: string | null; expected_on: string | null; price_source: string | null }>;
  const known = !priceIsUnknown(l);
  const price = priceOnStoredLine(po, l);
  return {
    id: l.id,
    itemId: l.item_id,
    description: l.description,
    qty: m.qtyMilli / MILLI,
    qtyMilli: m.qtyMilli,
    unitPriceRappen: known ? l.unit_price_rappen : null,
    unitPriceMicro: known ? m.unitPriceMicro : null,
    priceUnit: m.priceUnit,
    unitPriceBaseRappen: known ? l.unit_price_base_rappen : null,
    lineTotalRappen: known ? m.lineTotalRappen : null,
    lineTotalBaseRappen: known ? m.lineTotalBaseRappen : null,
    taxCode: l.tax_code,
    projectId: l.project_id,
    supplierSku: x.supplier_sku ?? null,
    expectedOn: x.expected_on ?? null,
    priceSource: x.price_source ?? null,
    // Whose word this price is, null: nobody's. Not the name of the input (`priceStatement`): a line read and sent back whole states nothing.
    priceStatedBy: price === null ? null : statementView(standingWord(words, price)),
    receivedQty: l.received_qty,
    billedQty: l.billed_qty,
    openQty: Math.max(0, l.qty - l.received_qty),
    sort: l.sort,
    // D236 W3PO: the agreement line, the sales line (drop shipment) and the purchase unit.
    blanketLineId: (l as PoW3LineRow).blanket_line_id ?? null,
    soLineId: (l as PoW3LineRow).so_line_id ?? null,
    purchaseUnit: (l as PoW3LineRow).purchase_unit ?? null,
    purchaseFactor: (l as PoW3LineRow).purchase_factor ?? null,
    // D00 G3 (R1): the block warning stamped when the line was written, null when no block spoke.
    blockWarning: parseBlockWarning((l as PoLineRow & { block_warning?: string | null }).block_warning),
    // US-D00.14a: the expense account the line keeps for its bill, answered only when it has one.
    ...((l as PoLineRow & { expense_account_id?: string | null }).expense_account_id ? { expenseAccountId: (l as PoLineRow & { expense_account_id?: string | null }).expense_account_id } : {}),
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
    payment_terms_rule: string | null;
    incoterm: string | null;
    incoterm_place: string | null;
    ship_via: string | null;
    header_text: string | null;
    footer_text: string | null;
    owner_id: string | null;
    project_id: string | null;
    language: string | null;
    cancel_reason: string | null;
    minimum_override_reason?: string | null;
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

/**
 * A bill made for the order stands as a draft and holds everything received so far: billed is nothing yet, but no bill is
 * missing either. With goods no bill holds, the order still waits for one.
 */
function billStandsAsDraft(ctx: WorkspaceContext, poId: string, lines: readonly PoLineRow[]): boolean {
  const draft = ctx.store.db.prepare("SELECT 1 FROM po_bill_link k JOIN vendor_bill b ON b.workspace_id = k.workspace_id AND b.id = k.bill_id WHERE k.workspace_id = ? AND k.po_id = ? AND b.status = 'draft' LIMIT 1").get(ctx.workspaceId, poId) !== undefined;
  if (!draft) return false;
  const reserved = reservedByBills(ctx, poId, null);
  return !lines.some((l) => openQtyOf(l, 'received', reserved) > 0);
}

function poView(ctx: WorkspaceContext, po: PoRow, lines?: PoLineRow[]) {
  const p = po as PoD236Row;
  const ls = lines ?? readPoLines(ctx, po.id);
  const day = p.order_date ?? po.created_at.slice(0, 10);
  let vatRappen = 0;
  for (const l of ls) vatRappen += expectedVatOf(ctx, l.tax_code, lineMoneyOf(l).lineTotalRappen, day);
  const t = today(ctx);
  const overdue = poKindOf(po) !== 'blanket' && po.status === 'sent' && po.expected_on !== null && po.expected_on < t;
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
    // The lines nobody has a price for: the totals hold the others only.
    unpricedLines: ls.filter(priceIsUnknown).length,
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
    ...termsRuleAnswer('paymentTermsRule', p.payment_terms_rule),
    incoterm: p.incoterm ?? null,
    incotermPlace: p.incoterm_place ?? null,
    shipVia: p.ship_via ?? null,
    headerText: p.header_text ?? null,
    footerText: p.footer_text ?? null,
    ownerId: p.owner_id ?? null,
    projectId: p.project_id ?? null,
    language: p.language ?? null,
    cancelReason: p.cancel_reason ?? null,
    minimumOverrideReason: p.minimum_override_reason ?? null,
    // D352: a person sent it although it is below the supplier's minimum.
    sentBelowMinimum: sentBelowMinimumView(po),
    approvalStatus: p.approval_status ?? null,
    approvedBy: p.approved_by ?? null,
    // D353: why, since when and by whom the order is on hold; null when it is not.
    hold: poHoldView(ctx, po),
    lastRelease: poReleaseView(po),
    billingStatus: billingStatusOf(ls),
    billInDraft: billStandsAsDraft(ctx, po.id, ls),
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

/** A call-off says which agreement it draws on by its number too. */
function agreementNumberOf(ctx: WorkspaceContext, po: PoRow): { blanketNumber?: string } {
  const blanketId = (po as PoW3Row).blanket_id ?? null;
  const number = blanketId === null ? undefined : readPo(ctx, blanketId)?.number;
  return number === undefined ? {} : { blanketNumber: number };
}

/** What the stored lines say against the places of the agreement they draw on (`agreedPlaces`). */
export function agreedPlacesOf(ctx: WorkspaceContext, po: PoRow, rows: readonly PoLineRow[], head: { locationId?: string | null; deliverToKind?: string | null } = {}): ReturnType<typeof agreedPlaces> {
  const p = po as PoD236Row & PoW3Row;
  return agreedPlaces(
    ctx,
    { blanketId: p.blanket_id ?? null, locationId: head.locationId !== undefined ? head.locationId : (p.location_id ?? null), deliverToKind: head.deliverToKind !== undefined ? head.deliverToKind : (p.deliver_to_kind ?? null) },
    rows.map((l) => ({ blanketLineId: (l as PoW3LineRow).blanket_line_id ?? null, locationId: placeOf(l) })),
  );
}

/** The full read for one PO (P5): header, lines, its receipts and its match records. */
export function poDetail(ctx: WorkspaceContext, poId: string): Result {
  const po = readPo(ctx, poId);
  if (po === undefined) return poNotFound(poId);
  const rows = readPoLines(ctx, poId);
  const names = new Map([...placesOn(rows)].map((id) => [id, placeName(ctx, id)]));
  // D354 buy-places: answered only on a line that names a place.
  const words = priceStatementsOf(ctx, poId);
  const agreed = agreedPlacesOf(ctx, po, rows);
  const lines = rows.map((l, i) => ({ ...lineView(po, l, words), itemName: itemNameOf(ctx, l.item_id), ...(placeOf(l) === null ? {} : { locationId: placeOf(l), locationName: names.get(placeOf(l) as string) ?? null }), ...(agreed[i] ?? {}) }));
  const receipts = ctx.store.db
    .prepare('SELECT id, location_id, received_at, note FROM goods_receipt WHERE workspace_id = ? AND po_id = ? ORDER BY received_at, id')
    .all(ctx.workspaceId, poId) as { id: string; location_id: string; received_at: string; note: string | null }[];
  const matches = ctx.store.db
    .prepare('SELECT id, bill_id, status, qty_variance, price_variance_rappen, expected_base_rappen, bill_base_rappen, overridden_by, matched_at FROM po_match WHERE workspace_id = ? AND po_id = ? ORDER BY matched_at, id')
    .all(ctx.workspaceId, poId) as Record<string, unknown>[];
  return ok({
    po: { ...poView(ctx, po, rows), ...agreementNumberOf(ctx, po) },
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
  // D354 buy-places: null puts the line back to where the order goes.
  if (r.locationId !== undefined) ctx.store.db.prepare('UPDATE po_line SET location_id = ? WHERE workspace_id = ? AND id = ?').run(r.locationId, ctx.workspaceId, id);
  // D236 W3PO: the agreement line and the purchase unit, only when the resolution named them (an I01 apply does not).
  if (r.blanketLineId !== undefined) {
    ctx.store.db.prepare('UPDATE po_line SET blanket_line_id = ? WHERE workspace_id = ? AND id = ?').run(r.blanketLineId, ctx.workspaceId, id);
  }
  if (r.purchaseFactor !== undefined) {
    ctx.store.db
      .prepare('UPDATE po_line SET purchase_unit = ?, purchase_factor = ? WHERE workspace_id = ? AND id = ?')
      .run(r.purchaseUnit ?? null, r.purchaseFactor ?? null, ctx.workspaceId, id);
  }
  // D00 G3 (R1, US-D00.46): the block warning stamped at fill, and the one audit row of an overridden block.
  if (r.blockWarning !== undefined) {
    ctx.store.db.prepare('UPDATE po_line SET block_warning = ? WHERE workspace_id = ? AND id = ?').run(r.blockWarning, ctx.workspaceId, id);
  }
  if (r.blockOverriddenItemId !== undefined) {
    const stamp = parseBlockWarning(r.blockWarning ?? null);
    if (stamp !== null) auditBlockOverride(ctx, { itemId: r.blockOverriddenItemId, lineKind: 'po_line', lineId: id, stamp });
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
/** Which stored line each named line is written over (-1: a new row). Free-text lines are always written anew. */
function storedLineOf(existing: readonly PoLineRow[], resolved: readonly ResolvedLine[]): number[] {
  const claimed = new Set<number>();
  const matches = resolved.map(() => -1);
  // D354: a line of the same place first, so what one branch received never moves to another; then any of the item.
  for (const samePlace of [true, false]) {
    resolved.forEach((r, n) => {
      if (r.itemId === null || matches[n] !== -1) return;
      const at = existing.findIndex((e, i) => !claimed.has(i) && e.item_id === r.itemId && (!samePlace || placeOf(e) === (r.locationId ?? null)));
      if (at < 0) return;
      claimed.add(at);
      matches[n] = at;
    });
  }
  return matches;
}

/** Whether a named line is a stored one as it stood, its place aside. An agreement line and a VAT code count only when the caller named them. */
function sentAsItStood(e: PoLineRow, r: ResolvedLine, named: PoLineInput | undefined): boolean {
  const m = lineMoneyOf(e);
  const { expected_on: day = null, project_id: project = null } = e as { expected_on?: string | null; project_id?: string | null };
  const w = e as PoW3LineRow & { supplier_sku?: string | null };
  const agreed = named?.blanketLineId ?? null;
  return (
    e.item_id === r.itemId &&
    m.qtyMilli === r.qtyMilli &&
    (e.description ?? null) === (r.description ?? null) &&
    m.unitPriceMicro === r.unitPriceMicro &&
    m.priceUnit === r.priceUnit &&
    priceIsUnknown(e) === (r.priceSource === 'unknown') &&
    project === (r.projectId ?? null) &&
    day === (r.expectedOn ?? null) &&
    (w.supplier_sku ?? null) === (r.supplierSku ?? null) &&
    (w.purchase_unit ?? null) === (r.purchaseUnit ?? null) &&
    factorOf(w.purchase_factor) === factorOf(r.purchaseFactor) &&
    (named?.taxCode === undefined || (e.tax_code ?? null) === (r.taxCode ?? null)) &&
    (agreed === null || agreed === (w.blanket_line_id ?? null))
  );
}

/**
 * D354: an edit that names its lines without a place takes the place off them, as it always has; a place said as null (or
 * empty) goes without a word. The answer says what is known and never guesses which line was which
 * (`docs/planning/design/agreement-places-paper.md`, «The notice of a lost place»): `line_place_cleared` for a line sent
 * back by its id, and for the others one `line_places_left_out` with the lines that name no place and the places the order
 * had for these items.
 */
function placesLost(ctx: WorkspaceContext, existing: readonly PoLineRow[], resolved: readonly ResolvedLine[], named: readonly PoLineInput[]): Record<string, unknown>[] {
  if (!existing.some((e) => placeOf(e) !== null)) return [];
  const open = new Set(existing.map((_, at) => at));
  /** The lines no id settles, and those of them that say nothing of a place. */
  const loose: number[] = [];
  const silentOnes: number[] = [];
  const cleared: Record<string, unknown>[] = [];
  resolved.forEach((r, n) => {
    const at = existing.findIndex((e, i) => open.has(i) && e.id === (named[n] as { id?: unknown } | undefined)?.id);
    const silent = !r.locationId && named[n]?.locationId === undefined;
    if (at < 0) {
      loose.push(n);
      if (silent) silentOnes.push(n);
      return;
    }
    open.delete(at);
    const place = placeOf(existing[at]!);
    if (silent && place !== null) cleared.push(placeCleared(ctx, n + 1, place));
  });
  const stood = (n: number, place: string | null): number | undefined => [...open].find((at) => placeOf(existing[at]!) === place && sentAsItStood(existing[at]!, resolved[n]!, named[n]));
  // A line that still names its place, and one that stands as it stood without a place, have lost nothing.
  for (const n of loose) {
    const at = resolved[n]!.locationId ? stood(n, resolved[n]!.locationId!) : undefined;
    if (at !== undefined) open.delete(at);
  }
  const placed = () => [...open].filter((at) => placeOf(existing[at]!) !== null);
  const unsettled = silentOnes.filter((n) => {
    const at = placed().some((i) => sentAsItStood(existing[i]!, resolved[n]!, named[n])) ? undefined : stood(n, null);
    if (at !== undefined) open.delete(at);
    return at === undefined;
  });
  const had = placed().filter((at) => unsettled.some((n) => resolved[n]!.itemId === existing[at]!.item_id));
  if (had.length === 0) return cleared;
  return [
    ...cleared,
    {
      code: 'line_places_left_out',
      // All of them, also one that stands as it stood: which line had the place is what nobody said.
      positions: silentOnes.filter((n) => had.some((at) => existing[at]!.item_id === resolved[n]!.itemId)).map((n) => n + 1),
      had: had.map((at) => {
        const e = existing[at]!;
        const previous = placeOf(e)!;
        return { position: at + 1, itemId: e.item_id, description: e.description ?? null, qty: lineMoneyOf(e).qtyMilli / MILLI, previous, previousName: placeName(ctx, previous) };
      }),
    },
  ];
}

function applyPoLines(ctx: WorkspaceContext, poId: string, existing: PoLineRow[], resolved: ResolvedLine[]): Result {
  const matches = storedLineOf(existing, resolved);
  const claimed = new Set(matches.filter((at) => at >= 0));
  const plan = resolved.map((r, n) => ({ r, existing: existing[matches[n]!] }));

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

/**
 * Where the price a person sees came from (`price_source`, a word for the reader: what the
 * supplier's list learns is a statement, `priceStatement.ts`). An edit sends the stored price back as the line's own, which does not make it a price somebody typed: a line that keeps
 * its price keeps where it came from. Without this a supplier's CHF price TILL converted read as his EUR price after a note
 * was added. The same number sent back while the order changes its currency is nobody's price in the
 * new one: it is `carried`.
 */
function keepPriceSources(stored: readonly PoLineRow[], resolved: ResolvedLine[], opts: { carried: boolean; sameCurrency: boolean }): void {
  const sourceOf = (l: PoLineRow) => (l as PoLineRow & { price_source?: ResolvedLine['priceSource'] | null }).price_source ?? 'carried';
  resolved.forEach((r, i) => {
    if (r.priceSource !== 'explicit' && r.priceSource !== 'carried') return;
    // Carried lines stand one for one, converted or not.
    const from = opts.carried
      ? stored[i]
      : stored.find((l) => {
          const m = lineMoneyOf(l);
          return l.item_id !== null && l.item_id === r.itemId && m.unitPriceMicro === r.unitPriceMicro && m.priceUnit === r.priceUnit && factorOf((l as PoW3LineRow).purchase_factor) === factorOf(r.purchaseFactor) && !['unknown', ...(opts.sameCurrency ? ['explicit'] : [])].includes(sourceOf(l));
        });
    if (from === undefined || sourceOf(from) === 'unknown') return;
    if (!opts.carried && !opts.sameCurrency) r.priceSource = 'carried';
    else if (sourceOf(from) !== 'explicit') r.priceSource = sourceOf(from);
  });
}

/** The stored lines of a PO as line inputs, so a header-only edit re-resolves exactly what is there. */
function carriedLinesOf(lines: PoLineRow[], priceCurrency: string): PoLineInput[] {
  return lines.map((l) => {
    const m = lineMoneyOf(l);
    const x = l as PoLineRow & Partial<{ supplier_sku: string | null; expected_on: string | null }>;
    const input: PoLineInput = { qtyMilli: m.qtyMilli, ...(priceIsUnknown(l) ? { priceUnknown: true } : { unitPriceMicro: m.unitPriceMicro, priceCurrency }), priceUnit: m.priceUnit, taxCode: l.tax_code, projectId: l.project_id };
    if (l.item_id !== null) input.itemId = l.item_id;
    if (l.description !== null) input.description = l.description;
    if (x.supplier_sku) input.supplierSku = x.supplier_sku;
    if (x.expected_on) input.expectedOn = x.expected_on;
    const place = placeOf(l);
    if (place !== null) input.locationId = place;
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
  /** A00 §12: how the order's days are counted; absent keeps, null is plain days. */
  paymentTermsRule?: string | null;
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
function headerPatchOf(ctx: WorkspaceContext, input: PoUpsertInput, storedTerms: { days: number | null }): Result {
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
  const terms = judgeTermsRule('paymentTermsRule', { days: input.paymentTermsDays, rule: input.paymentTermsRule }, storedTerms);
  if ('refusal' in terms) return terms.refusal;
  if (terms.write !== undefined) patch.payment_terms_rule = terms.write;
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

/**
 * The recipient goes with the kind, and the typed address with the recipient. An order that no longer goes to a customer names
 * none, also when the call says only the kind: else our own address would pass for that customer's. When a stored order leaves its customer (for our own place, for another
 * customer or for nobody) and the call brings no other text, the old text is that customer's address: the paper would
 * still send the goods there, and nothing would say any more whose address it is (US-C00.9). The form sends it back unchanged.
 */
function dropFormerRecipient(existing: PoD236Row | undefined, patch: Record<string, unknown>): void {
  // An order that was not a customer's holds an address of ours, also when a link stands beside it.
  if (existing === undefined || existing.deliver_to_kind !== 'customer') return;
  const text = existing.deliver_to_text ?? null;
  const kind = 'deliver_to_kind' in patch ? patch.deliver_to_kind : existing.deliver_to_kind;
  if (kind !== 'customer') patch.deliver_to_contact_id = null;
  const contact = 'deliver_to_contact_id' in patch ? patch.deliver_to_contact_id : existing.deliver_to_contact_id;
  const before = existing.deliver_to_contact_id ?? null;
  const leaves = kind !== 'customer' || (before !== null && contact !== before);
  if (text !== null && leaves && (!('deliver_to_text' in patch) || patch.deliver_to_text === text)) patch.deliver_to_text = null;
}

function writeHeaderPatch(ctx: WorkspaceContext, poId: string, patch: Record<string, unknown>): void {
  const cols = Object.keys(patch);
  if (cols.length === 0) return;
  ctx.store.db
    .prepare(`UPDATE purchase_order SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
    .run(...cols.map((c) => patch[c]), ctx.workspaceId, poId);
}

/**
 * `copyOf`: the order this one is copied from (no verb takes it), whose lines may keep a place archived since. `copySays`: what
 * the copy has to say beside the warnings of the save, kept with its answer.
 */
export function poUpsert(ctx: WorkspaceContext, input: PoUpsertInput, copyOf?: string, standing = false, copySays: readonly Record<string, unknown>[] = []): Result {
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
      const erased = erasedContactRefusal(ctx, input.supplierContactId, 'supplierContactId');
      if (erased !== null) return erased;
    }
    // Whose word each price is, checked before anything is written; the filing of a Vorschlag asks the same (`po_upsert`).
    const marks = readPriceStatements(ctx, input);
    if ('refusal' in marks) return marks.refusal;
    // A rule without days counts the days the order holds, or on a new order the ones it takes from the supplier.
    const header = headerPatchOf(ctx, input, {
      days: isUpdate ? ((existing as PoD236Row).payment_terms_days ?? null) : supplierDefaults(ctx, input.supplierContactId as string).paymentTermsDays,
    });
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

    const { supplierContactId, currency, blanketCurrency, defaults } = orderHeadOf(ctx, input, existing);

    // The project head (ek-po-project-head) fills every line that names no project of its own.
    const headProject = input.projectId !== undefined ? input.projectId : ((existing as PoD236Row | undefined)?.project_id ?? null);
    let lineInputs: PoLineInput[];
    let carried = false;
    if (input.lines !== undefined) {
      lineInputs = input.lines;
    } else if (existing !== undefined) {
      // A header-only edit keeps the stored lines; a currency change converts their prices at today's rates.
      lineInputs = carriedLinesOf(readPoLines(ctx, existing.id), existing.currency);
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
    // The agreed price is in the agreement's currency, so a call-off never moves to another one. One that already stands in
    // another keeps it and may go back.
    if (existing !== undefined && blanketId !== null && currency !== existing.currency && currency !== blanketCurrency) {
      return err('currency_mismatch', { blanketId, orderCurrency: currency, blanketCurrency });
    }
    const callOffAt = { supplierContactId, orderDate: (patch.order_date as string | null | undefined) ?? (existing as PoD236Row | undefined)?.order_date ?? bookToday(ctx, now), currency, ...(existing !== undefined ? { poId: existing.id } : {}) };
    if (existing !== undefined && blanketId !== null && carried && currency !== existing.currency) {
      // Back in the agreement's currency the agreed price holds again as it was agreed, not as it converts.
      const kept = readPoLines(ctx, existing.id) as (PoLineRow & { price_source?: string | null })[];
      const open = lineInputs.map((l, i) => {
        if (kept[i]?.price_source !== 'blanket') return l;
        const { unitPriceMicro: _micro, priceCurrency: _currency, priceUnit: _unit, ...rest } = l;
        return rest;
      });
      const again = prepareCallOff(ctx, { blanketId, ...callOffAt, standing: true }, open as CallOffLineInput[]);
      if (again.ok) {
        const c = again as unknown as { lines: PoLineInput[]; fromAgreement: boolean[]; warnings: Record<string, unknown>[] };
        lineInputs = c.lines;
        fromAgreement = c.fromAgreement;
        warnings = c.warnings;
      }
    }
    if (blanketId !== null && !carried) {
      const callOff = prepareCallOff(ctx, { blanketId, ...callOffAt, standing: standing && existing !== undefined }, lineInputs as CallOffLineInput[]);
      if (!callOff.ok) return callOff;
      const c = callOff as unknown as { lines: PoLineInput[]; fromAgreement: boolean[]; warnings: Record<string, unknown>[] };
      lineInputs = c.lines;
      fromAgreement = c.fromAgreement;
      warnings = c.warnings;
      if (existing === undefined) patch.blanket_id = blanketId;
    }
    dropFormerRecipient(existing as PoD236Row | undefined, patch);
    const goesTo = (patch.deliver_to_kind as string | undefined) ?? (existing as PoD236Row | undefined)?.deliver_to_kind;
    const placed = goesTo === 'customer' ? lineInputs.findIndex((l) => typeof l.locationId === 'string' && l.locationId.length > 0) : -1;
    if (placed >= 0) return err('invalid_input', { field: 'locationId', reason: 'delivered_to_customer', position: placed + 1 });
    const poLocationId =
      patch.location_id !== undefined ? (patch.location_id as string | null) : ((existing as { location_id?: string | null } | undefined)?.location_id ?? null);
    const taxDay = (patch.order_date as string | null | undefined) ?? (existing as PoD236Row | undefined)?.order_date ?? bookToday(ctx, now);
    if (existing !== undefined && !carried) lineInputs = keepStoredPurchaseCodes(ctx, readPoLines(ctx, existing.id), { supplierContactId, day: taxDay }, lineInputs, warnings);
    const ownAndAgreed = [...(existing !== undefined ? readPoLines(ctx, existing.id) : []), ...(blanketId !== null ? readPoLines(ctx, blanketId) : [])];
    const knownUnits = unitsOnOrder(ownAndAgreed);
    const resolvedLines = resolveLines(ctx, supplierContactId, currency, lineInputs, { carried, standing: standing && existing !== undefined, day: bookToday(ctx, now), taxDay, locationId: poLocationId, warnings, knownUnits, knownPlaces: placesOn([...ownAndAgreed, ...(copyOf !== undefined ? readPoLines(ctx, copyOf) : [])]) });
    if (!resolvedLines.ok) return resolvedLines;
    const resolved = (resolvedLines as unknown as { lines: ResolvedLine[] }).lines;
    resolved.forEach((r, i) => {
      if (fromAgreement[i] === true && !r.priceOfTill) r.priceSource = 'blanket';
    });
    if (existing !== undefined && existing.supplier_contact_id === supplierContactId) keepPriceSources(readPoLines(ctx, existing.id), resolved, { carried, sameCurrency: existing.currency === currency });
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
          `INSERT INTO purchase_order (id, workspace_id, number, supplier_contact_id, status, revision, currency, total_rappen, total_base_rappen, fx_rate, expected_on, sent_artifact_ref, note, source_document_type, source_document_id, created_at, updated_at, order_date, created_by)
           VALUES (?, ?, ?, ?, 'draft', 1, ?, 0, 0, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)`,
        )
        .run(poId, ctx.workspaceId, nextPoNumber(ctx, orderDate), supplierContactId, currency, isBase ? null : fxRate, srcType, srcId, now, now, orderDate, ctx.actor ?? null);
      // The supplier's defaults on a new order: payment terms (ek-po-terms) and language (ek-po-language).
      // Days and rule are one pair (A00 §12): days the caller states never take the supplier's rule.
      if (patch.payment_terms_days === undefined && defaults.paymentTermsDays !== null) {
        patch.payment_terms_days = defaults.paymentTermsDays;
        if (patch.payment_terms_rule === undefined && defaults.paymentTermsRule !== null) patch.payment_terms_rule = defaults.paymentTermsRule;
      }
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
    if (!carried) warnings.push(...placesLost(ctx, existingLines, resolved, input.lines ?? []), ...copySays);
    const applied = applyPoLines(ctx, poId, existingLines, resolved);
    if (!applied.ok) return applied;
    // US-D00.14a: a new line takes the item's expense account; a line that stands keeps its own.
    if (!carried) warnings.push(...keepOrderLineAccounts(ctx, poId, existingLines, resolved.map((r, i) => ({ ...r, description: lineInputs[i]?.description ?? null, projectId: lineInputs[i]?.projectId ?? null }))));
    // Whose word the prices are, and TILL's signature under the ones it made (`priceStatement.ts`).
    const said = resolved.map((r, i) => {
      const price: PriceOnOrder | null = r.itemId === null || r.priceSource === 'unknown' ? null : { itemId: r.itemId, currency, unitPriceMicro: r.unitPriceMicro, priceUnit: r.priceUnit, purchaseUnit: r.purchaseUnit ?? null, purchaseFactor: r.purchaseFactor ?? null };
      return { price, claim: marks.claims[i] ?? null, tillsOwn: r.priceOfTill, agreed: kind === 'blanket' || (r.blanketLineId ?? null) !== null };
    });
    const unstated = keepPriceStatements(ctx, poId, said, (i) => looksLikeTillsOwnPrice(ctx, { supplierContactId, price: said[i]!.price as PriceOnOrder, qtyMilli: resolved[i]!.qtyMilli, day: bookToday(ctx, now) }));
    // Said only to a company whose list learns: nobody else loses anything by it.
    if (getSetting<string>(ctx, 'purchasing.learn_supplier_price') === 'on_send') warnings.push(...unstated);
    // A typed price brings no lead time with it, so the day is asked again for each line: an edit that sends the prices back
    // as they stand keeps a day, and one whose items have no lead time has none. An agreement is not delivered itself.
    if (kind !== 'blanket' && getSetting<string>(ctx, 'purchasing.expected_day') === 'every_line') {
      for (const r of resolved) r.leadTimeDays ??= leadTimeOf(ctx, { itemId: r.itemId, supplierContactId, locationId: r.locationId ?? poLocationId, mainMilli: r.qtyMilli * factorOf(r.purchaseFactor) });
    }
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
      // An agreement works out no day of its own: the one a filled price gave it stays through an edit that says nothing about it.
      expectedOn = totals.leadExpectedOn ?? (kind === 'blanket' && input.expectedOn === undefined ? (existing?.expected_on ?? null) : null);
      manual = 0;
    }
    // ek-po-currency-edit: the currency is WRITTEN (it used to convert the lines and keep the old code).
    ctx.store.db
      .prepare('UPDATE purchase_order SET currency = ?, total_rappen = ?, total_base_rappen = ?, expected_on = ?, expected_on_manual = ?, fx_rate = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(currency, totals.totalRappen, totals.totalBaseRappen, expectedOn, manual, isBase ? null : fxRate, now, ctx.workspaceId, poId);
    writeHeaderPatch(ctx, poId, patch);

    const detail = poDetail(ctx, poId);
    if (!detail.ok) return detail;
    const withId = { ...(detail as unknown as Record<string, unknown>), poId, ...(blanketId !== null || warnings.length > 0 ? { warnings } : {}) };
    // po.drafted fires only on CREATE (result.draftedPoId present), never on every draft edit.
    return ok(created ? { ...withId, draftedPoId: poId } : withId);
  };

  return runTx(ctx, 'po_upsert', input.idempotencyKey, run);
}

export interface PoSendInput {
  poId?: string;
  /** D352: a person sends it although it is below the supplier's minimum (`purchasing.minimum_order` = `refuse`), and why. */
  belowMinimum?: boolean;
  overrideReason?: string;
  idempotencyKey?: string;
}

/** The net of an order in its currency, null while a line of it has no price (or for an unknown id). */
export function poNetKnown(ctx: WorkspaceContext, poId: string): number | null {
  const po = readPo(ctx, poId);
  return po === undefined || readPoLines(ctx, poId).some(priceIsUnknown) ? null : po.total_rappen;
}

/** An order is never submitted or sent with a line nobody has a price for: the first such line, by its position and name. */
export function unpricedRefusal(ctx: WorkspaceContext, poId: string): Result | null {
  const lines = readPoLines(ctx, poId);
  const at = lines.findIndex(priceIsUnknown);
  const line = lines[at];
  return line === undefined ? null : err('price_unknown', { poId, position: at + 1, lineId: line.id, itemId: line.item_id, description: line.description });
}

/** D236 ek-po-approval: whether this order must be approved before it is sent. */
export function poNeedsApproval(ctx: WorkspaceContext, po: PoRow): boolean {
  const threshold = getSetting<number>(ctx, 'purchasing.approval_threshold_rappen');
  // D284 point 5: «ab» everywhere (`approvals.threshold_rule`, default `from`: this amount and more).
  return reachesThresholdIn(ctx, po.total_base_rappen, threshold) && (po as PoD236Row).approval_status !== 'approved';
}

/** K0 critic H2: the statuses `po_send` itself moves from (the table holds every verb's edges). */
const PO_SEND_FROM: ReadonlySet<string> = new Set(['draft', 'received']);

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
    // K0 critic H2: the table lists every edge ANY verb walks (`closed -> sent` is `po_reopen`'s, behind
    // `purchasing.allow_reopen`, its reason and its open-quantity check), so a verb admits only its OWN sources. The send
    // walks `draft -> sent` and, as before K0, `received -> sent`; a closed order is never reopened by a send.
    if (!PO_SEND_FROM.has(po.status) || !isPoTransitionAllowed(po.status, 'sent')) return err('invalid_transition', { poId: po.id, from: po.status, to: 'sent' });
    const held = poHoldRefusal(ctx, po, 'send');
    if (held !== null) return held;
    // A zero-line PO cannot leave draft (spec §2 boundary).
    if (readPoLines(ctx, po.id).length === 0) return err('no_lines', { poId: po.id });
    const missing = unpricedRefusal(ctx, po.id);
    if (missing !== null) return missing;
    if (poNeedsApproval(ctx, po)) return err('approval_required', { poId: po.id, totalBaseRappen: po.total_base_rappen, approvalStatus: (po as PoD236Row).approval_status ?? null });
    const belowMinimum = minimumRefusal(ctx, po, input);
    if (belowMinimum !== null) return belowMinimum;
    const artifactRef = `po-artifact/${po.id}/rev${po.revision}`;
    const now = ctx.clock.now();
    movePoStatus(ctx, { poId: po.id, from: po.status, to: 'sent', set: { sent_artifact_ref: artifactRef, sent_at: now } });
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
    const { learned, skipped } = poKindOf(po) === 'blanket' ? { learned: [], skipped: [] } : learnSupplierPricesFromPo(ctx, po.id);
    const itemCosts = poKindOf(po) === 'blanket' ? [] : followItemCost(ctx, 'send', { poId: po.id }).changed;
    const detail = poDetail(ctx, po.id);
    if (!detail.ok) return detail;
    return ok({ ...(detail as unknown as Record<string, unknown>), sentPoId: po.id, artifactRef, fileId, transmitted: false, learnedPrices: learned.length, learnedPricesSkipped: skipped, itemCostsChanged: itemCosts.length, itemCosts });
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
    movePoStatus(ctx, { poId: po.id, from: po.status, to: 'closed' });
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
    movePoStatus(ctx, { poId: po.id, from: po.status, to: 'cancelled', set: { cancel_reason: reason } });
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
    clauses.push("po.status = 'sent' AND po.expected_on IS NOT NULL AND po.expected_on < ? AND " + bringsGoodsSql('po'));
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
 * same table and tenant fence (the area figure "open" is `sent`: ordered and not yet fully received). A framework
 * agreement is never received, so it would stay open for its whole term: it is not counted, its call-offs are.
 */
export function countPurchaseOrders(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM purchase_order po WHERE po.workspace_id = ? AND po.status IN (${statuses.map(() => '?').join(', ')}) AND ${bringsGoodsSql('po')}`)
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
 * `open_qty = qty - received_qty`. A framework agreement is never received, so it owes nothing. The backorder queue (US-D02.4); an agent polls it after a receipt.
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
  const clauses: string[] = ["po.workspace_id = ?", "po.status = 'sent'", 'l.received_qty < l.qty', bringsGoodsSql('po')];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof f.supplierContactId === 'string' && f.supplierContactId.length > 0) {
    clauses.push('po.supplier_contact_id = ?');
    params.push(f.supplierContactId);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS lineId, l.po_id AS poId, po.number AS poNumber, po.supplier_contact_id AS supplierContactId,
              l.item_id AS itemId, i.name AS itemName, l.description AS description, l.qty AS qty, l.received_qty AS receivedQty,
              (l.qty - l.received_qty) AS openQty
         FROM po_line l JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
         LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY po.created_at, l.sort`,
    )
    .all(...params) as Record<string, unknown>[];
  return ok({ lines: rows });
}

export { resolveLines as resolvePoLines, lineMoneyOf };
export type { PoStatus, ResolvedLine as ResolvedPoLine };
