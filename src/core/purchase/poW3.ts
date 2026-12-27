/**
 * D236 Einkauf, slice W3PO: the purchase order's off-by-default depth, in one module.
 *
 *  - ek-blanket, ek-blanket-calloff, ek-blanket-remaining (I01 US-I01.21 to .23, decision e10): a Rahmenbestellung is a
 *    `purchase_order` of `kind = 'blanket'` with a term (`valid_from`, `valid_to`). It is sent like an order (the
 *    supplier gets the agreement) and then only called off: it is NEVER received (`blanket_not_receivable` at the one
 *    receipt path), moves no stock and posts nothing. A call-off is an ordinary order naming `blanketId`; each item
 *    line draws on the agreement line of the same item and takes the AGREED price before the supplier price, so the
 *    price the match later compares (the order line's own price, `procurement/threeWayMatch.ts#priceLine`) is the
 *    agreed one. Called-off and remaining quantities are DERIVED from the call-off lines (never stored); a call-off
 *    above the remaining quantity warns (`blanket_overrun`), never refuses; the agreement reads `used_up` when nothing
 *    remains and `expired` past its term, and a call-off outside the term is refused (`blanket_out_of_term`).
 *  - ek-drop-order, ek-drop-deliver (I01 US-I01.24, .25): `po_draft_from_sales_order` drafts the order for the open
 *    quantity of a sales order's item lines, delivered to the customer. A receipt on it writes NO stock movement and
 *    calls D03's seam `recordDropshipDelivery` (the sales line's delivered quantity, the Leistungsdatum). The receipt
 *    engine asks `dropshipLineOf` and `stockQtyOf` below (the minimal branch in `procurement/receipt.ts`).
 *  - ek-line-unit (D02 US-D02.48): a line in a purchase unit (Karton) with a factor in stock units. The receipt books
 *    `qty x factor` stock units at the line's unit cost divided by the factor, rounded once per stock unit exactly as a
 *    line ordered in the stock unit is, so the value of the receipt does not depend on the unit the order used.
 *
 * Pure reads and helpers plus one verb; every write rides the caller's `runTx`. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { readPo, readPoLines, runTx, contactExists } from './poShared.js';
import type { PoRow, PoLineRow } from './poShared.js';
import { poHoldRefusal } from './orderHold.js';
import { lineMoneyOf, MILLI, priceIsUnknown } from './poLineMath.js';
import { recordDropshipDelivery } from '../sales/dropshipDelivery.js';
import { convertsFrom } from '../customization/process/convertTable.js';
import { factorOf, orderedOf, priceForLine, purchaseUnitOf, isUnitRefusal } from './orderUnit.js';
import { draftCountsOnceSql } from './openOrders.js';
import { offerForNeed } from './supplierPrices.js';
import { stampedStockMilli } from '../sales/itemUnits.js';
import { bookToday } from '../time/day.js';
import { placeName, placeOf } from './linePlaces.js';

export { purchaseUnitOf, isUnitRefusal };

// --- the extra columns, read off a row ---------------------------------------------------------------------------

export type PoW3Row = PoRow &
  Partial<{ kind: string | null; valid_from: string | null; valid_to: string | null; blanket_id: string | null; dropship: number; sales_order_id: string | null; order_date: string | null }>;
export type PoW3LineRow = PoLineRow &
  Partial<{ blanket_line_id: string | null; so_line_id: string | null; so_qty_milli: number | null; purchase_unit: string | null; purchase_factor: number | null; qty_milli: number | null }>;

export function poKindOf(po: PoRow | undefined): 'order' | 'blanket' {
  return (po as PoW3Row | undefined)?.kind === 'blanket' ? 'blanket' : 'order';
}

export function isDropship(po: PoRow | undefined): boolean {
  return ((po as PoW3Row | undefined)?.dropship ?? 0) === 1;
}

/** The stock units one order unit of this line is (1 unless it is ordered in a purchase unit). */
export function purchaseFactorOf(line: PoLineRow | undefined): number {
  return factorOf((line as PoW3LineRow | undefined)?.purchase_factor);
}

/**
 * ek-line-unit: what a receipt of `qty` order units of a line books in the stock ledger: `qty x factor` stock units
 * at `unitCost / factor` per stock unit, rounded once half up (the rounding a line ordered in the stock unit takes,
 * `purchaseOrders.ts#resolveLines`). Factor 1 is the identity.
 */
export function stockQtyOf(ctx: WorkspaceContext, poLineId: string, qty: number, unitCostRappen: number): { qty: number; unitCostRappen: number; factor: number } {
  const line = ctx.store.db.prepare('SELECT purchase_factor FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, poLineId) as
    | { purchase_factor: number | null }
    | undefined;
  const factor = purchaseFactorOf(line as unknown as PoLineRow | undefined);
  if (factor === 1) return { qty, unitCostRappen, factor };
  return { qty: qty * factor, unitCostRappen: Math.round(unitCostRappen / factor), factor };
}

// --- drop shipment: the receipt branch ---------------------------------------------------------------------------

/** Whether a receipt line of this order line moves no stock (a drop-ship order), and the sales line it delivers. */
export function dropshipLineOf(
  ctx: WorkspaceContext,
  poLineId: string,
): { dropship: false } | { dropship: true; soLineId: string | null; factor: number; soQtyMilli: number | null; receivedQty: number } {
  const row = ctx.store.db
    .prepare(
      `SELECT po.dropship AS dropship, l.so_line_id AS so_line_id, l.purchase_factor AS purchase_factor,
              l.so_qty_milli AS so_qty_milli, l.received_qty AS received_qty
         FROM po_line l JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, poLineId) as { dropship: number | null; so_line_id: string | null; purchase_factor: number | null; so_qty_milli: number | null; received_qty: number } | undefined;
  if (row === undefined || (row.dropship ?? 0) !== 1) return { dropship: false };
  return { dropship: true, soLineId: row.so_line_id, factor: purchaseFactorOf(row as unknown as PoLineRow), soQtyMilli: row.so_qty_milli, receivedQty: row.received_qty };
}

/**
 * How much of its sales line an order line covers once `mainQty` main units of it arrived, in the SALES line's own
 * thousandths: the main units read back into the sales line's unit (its stamp), and never more than the order line was
 * drafted for (`so_qty_milli`), because whole cartons bring more than the customer ordered.
 */
function soMilliFor(stamp: { unit_num: number | null; unit_den: number | null } | undefined, mainQty: number, soQtyMilli: number): number {
  const num = stamp?.unit_num ?? 1;
  const den = stamp?.unit_den ?? 1;
  return Math.min(soQtyMilli, Math.floor((mainQty * MILLI * den) / num));
}

function soStampOf(ctx: WorkspaceContext, soLineId: string): { unit_num: number | null; unit_den: number | null } | undefined {
  return ctx.store.db.prepare('SELECT unit_num, unit_den FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, soLineId) as
    | { unit_num: number | null; unit_den: number | null }
    | undefined;
}

/**
 * ek-drop-deliver: hand a drop-ship receipt (or its reversal, a negative `qty`) to D03. A line without a sales line
 * (added to the order by hand) delivers nothing there. Returns the D03 refusal, which the receipt throws.
 *
 * The delivery is the DIFFERENCE between what the line covers before and after this receipt (`soMilliFor`), read before the
 * receipt raises `received_qty`: 1 carton of 12 for a sales line of 10 pieces delivers 10, and its reversal takes 10 back.
 * A line written before `so_qty_milli` delivers its quantity times its factor in the sales line's unit, as it did.
 */
export function deliverDropship(ctx: WorkspaceContext, poLineId: string, qty: number, deliveredOn: string): Result {
  const d = dropshipLineOf(ctx, poLineId);
  if (!d.dropship || d.soLineId === null) return ok({ delivered: false });
  let qtyMilli = qty * d.factor * MILLI;
  if (d.soQtyMilli !== null) {
    const stamp = soStampOf(ctx, d.soLineId);
    const before = soMilliFor(stamp, d.receivedQty * d.factor, d.soQtyMilli);
    const after = soMilliFor(stamp, Math.max(0, d.receivedQty + qty) * d.factor, d.soQtyMilli);
    qtyMilli = after - before;
    if (qtyMilli === 0) return ok({ delivered: false });
  }
  return recordDropshipDelivery(ctx, { soLineId: d.soLineId, qtyMilli, deliveredOn: deliveredOn.slice(0, 10) });
}

/**
 * What the open direct deliveries still bring, per sales line, in the SALES line's own thousandths: what the order line
 * covers in all minus what its receipts covered already (those are in `so_line.delivered_qty`). Draft and sent orders
 * count, as in `incomingQty`; a closed, received or cancelled one brings nothing more. One sales order, or all of them.
 * `sentOnly` leaves the drafts out, for the reader who must not free goods on an order nobody placed (`reservedLines`).
 */
export function openDropshipMilli(ctx: WorkspaceContext, salesOrderId?: string, sentOnly = false): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.so_line_id AS so, COALESCE(l.qty_milli, l.qty * 1000) AS q, l.received_qty AS r, l.purchase_factor AS f, l.so_qty_milli AS sq,
              s.unit_num, s.unit_den
         FROM po_line l
         JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
         JOIN so_line s ON s.workspace_id = l.workspace_id AND s.id = l.so_line_id
        WHERE l.workspace_id = ? AND po.dropship = 1 AND po.status IN (${sentOnly ? "'sent'" : "'draft', 'sent'"})
          AND ${draftCountsOnceSql('po')}
          ${salesOrderId === undefined ? '' : 'AND s.sales_order_id = ?'}`,
    )
    .all(ctx.workspaceId, ...(salesOrderId === undefined ? [] : [salesOrderId])) as {
    so: string; q: number; r: number; f: number | null; sq: number | null; unit_num: number | null; unit_den: number | null;
  }[];
  const open = new Map<string, number>();
  for (const l of rows) {
    const factor = factorOf(l.f);
    // A line written before `so_qty_milli` covers its quantity times its factor in the sales line's unit, as its receipt does.
    const covers = (mainQty: number): number => (l.sq === null ? Math.round(mainQty * MILLI) : soMilliFor(l, mainQty, l.sq));
    const still = Math.max(0, covers((l.q * factor) / MILLI) - covers(l.r * factor));
    open.set(l.so, (open.get(l.so) ?? 0) + still);
  }
  return open;
}

// --- blankets: the derived agreement -----------------------------------------------------------------------------

export interface BlanketLineState {
  blanketLineId: string;
  itemId: string | null;
  description: string | null;
  agreedQty: number;
  calledOffQty: number;
  remainingQty: number;
  /** Null on a draft agreement line nobody has a price for. */
  unitPriceMicro: number | null;
  priceUnit: number;
  /** The unit the agreement counts in (its quantities and its price), null for the main unit. */
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  /** What remains, exactly, in thousandths of the main unit (the two quantities above are rounded to a thousandth). */
  remainingMainMilli: number;
  /** D354: the agreed place of delivery, null when none is agreed. */
  locationId: string | null;
  locationName: string | null;
}

export interface BlanketState {
  blanketId: string;
  validFrom: string | null;
  validTo: string | null;
  state: 'open' | 'used_up' | 'expired' | 'draft' | 'closed' | 'cancelled';
  lines: BlanketLineState[];
  callOffs: { poId: string; number: string; status: string; orderDate: string | null }[];
}

/**
 * The quantity (thousandths of the MAIN unit) called off per agreement line, from every call-off that is not
 * cancelled. A call-off line that names its unit is converted (12 pieces draw 1 carton of 12); one without a unit
 * (written before call-offs kept it) counts in the agreement's unit, as it always did.
 */
function calledOffByLine(ctx: WorkspaceContext, blanketId: string, excludePoId?: string): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.blanket_line_id AS bl, COALESCE(l.qty_milli, l.qty * 1000) AS q, l.purchase_factor AS f, a.purchase_factor AS af
         FROM po_line l
         JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
         LEFT JOIN po_line a ON a.workspace_id = l.workspace_id AND a.id = l.blanket_line_id
        WHERE l.workspace_id = ? AND po.blanket_id = ? AND po.status <> 'cancelled' AND l.blanket_line_id IS NOT NULL
          AND po.id <> ?`,
    )
    .all(ctx.workspaceId, blanketId, excludePoId ?? '') as { bl: string; q: number; f: number | null; af: number | null }[];
  const main = new Map<string, number>();
  for (const r of rows) main.set(r.bl, (main.get(r.bl) ?? 0) + r.q * (r.f === null ? factorOf(r.af) : factorOf(r.f)));
  return main;
}

/** ek-blanket-remaining: the agreement as it stands, derived from its call-offs at `day` (never stored). */
export function blanketState(ctx: WorkspaceContext, blanket: PoRow, day: string, excludePoId?: string): BlanketState {
  const b = blanket as PoW3Row;
  const called = calledOffByLine(ctx, blanket.id, excludePoId);
  const lines = readPoLines(ctx, blanket.id).map((l) => {
    const m = lineMoneyOf(l);
    const factor = purchaseFactorOf(l);
    const calledMain = called.get(l.id) ?? 0;
    const calledOff = Math.round(calledMain / factor);
    return {
      blanketLineId: l.id,
      itemId: l.item_id,
      description: l.description,
      agreedQty: m.qtyMilli / MILLI,
      calledOffQty: calledOff / MILLI,
      remainingQty: (m.qtyMilli - calledOff) / MILLI,
      unitPriceMicro: priceIsUnknown(l) ? null : m.unitPriceMicro,
      priceUnit: m.priceUnit,
      purchaseUnit: (l as PoW3LineRow).purchase_unit ?? null,
      purchaseFactor: (l as PoW3LineRow).purchase_factor ?? null,
      remainingMainMilli: m.qtyMilli * factor - calledMain,
      locationId: placeOf(l),
      locationName: placeName(ctx, placeOf(l)),
    };
  });
  let state: BlanketState['state'];
  if (blanket.status === 'draft' || blanket.status === 'cancelled' || blanket.status === 'closed') state = blanket.status;
  else if (b.valid_to !== null && b.valid_to !== undefined && b.valid_to < day) state = 'expired';
  else if (lines.length > 0 && lines.every((l) => l.remainingMainMilli <= 0)) state = 'used_up';
  else state = 'open';
  const callOffs = ctx.store.db
    .prepare('SELECT id, number, status, order_date FROM purchase_order WHERE workspace_id = ? AND blanket_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, blanket.id) as { id: string; number: string; status: string; order_date: string | null }[];
  return {
    blanketId: blanket.id,
    validFrom: b.valid_from ?? null,
    validTo: b.valid_to ?? null,
    state,
    lines,
    callOffs: callOffs.map((c) => ({ poId: c.id, number: c.number, status: c.status, orderDate: c.order_date })),
  };
}

/** One line input of a call-off, in the shape `purchaseOrders.ts#PoLineInput` reads (kept structural, no import cycle). */
export interface CallOffLineInput {
  itemId?: string;
  qty?: number;
  qtyMilli?: number;
  unitPriceRappen?: number;
  unitPriceMicro?: number;
  priceUnit?: number;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  blanketLineId?: string | null;
  [k: string]: unknown;
}

/** Two lines of one item that a call-off cannot take for each other: another price, unit or place. */
function agreedOtherwise(a: BlanketLineState, b: BlanketLineState): boolean {
  if (a.locationId !== b.locationId || a.purchaseUnit !== b.purchaseUnit || factorOf(a.purchaseFactor) !== factorOf(b.purchaseFactor)) return true;
  if (a.unitPriceMicro === null || b.unitPriceMicro === null) return a.unitPriceMicro !== b.unitPriceMicro;
  return BigInt(a.unitPriceMicro) * BigInt(b.priceUnit) !== BigInt(b.unitPriceMicro) * BigInt(a.priceUnit);
}

/** An agreement line as a caller tells it from the other ones of its item. */
const candidateOf = (l: BlanketLineState) => ({
  blanketLineId: l.blanketLineId, unitPriceMicro: l.unitPriceMicro, priceUnit: l.priceUnit, purchaseUnit: l.purchaseUnit, purchaseFactor: l.purchaseFactor, remainingQty: l.remainingQty, locationId: l.locationId, locationName: l.locationName,
});

/**
 * ek-blanket-calloff: check the agreement a call-off draws on and price its lines from it. A line naming
 * `blanketLineId`, or an item line whose item the agreement holds, draws on that agreement line and takes its price
 * unless the line states one. The agreed price is per the agreement's unit, so a line that names neither a price nor a
 * unit takes that unit with it; a line in another unit takes the agreed price of that unit. A line with its own price and
 * no unit counts in the main unit, and says so, so the agreement counts it as pieces. A line that names no agreement line
 * draws on the first one of its item; where the item stands on lines that differ, `purchasing.agreement_line_unnamed` says
 * whether that is named, passed over or refused. `standing`: the lines stand as they are, so nothing is refused for it. Answers the lines to resolve, the warnings (overrun) and the currency of the agreement.
 */
export function prepareCallOff(
  ctx: WorkspaceContext,
  input: { blanketId: string; supplierContactId: string; orderDate: string; currency?: string; poId?: string; standing?: boolean },
  lines: readonly CallOffLineInput[],
): Result {
  if (getSetting<boolean>(ctx, 'purchasing.blankets') !== true) return err('setting_off', { setting: 'purchasing.blankets' });
  const blanket = readPo(ctx, input.blanketId);
  if (blanket === undefined || poKindOf(blanket) !== 'blanket') return err('invalid_reference', { blanketId: input.blanketId });
  if (blanket.supplier_contact_id !== input.supplierContactId) {
    return err('supplier_mismatch', { blanketId: blanket.id, supplierContactId: input.supplierContactId, expected: blanket.supplier_contact_id });
  }
  if (blanket.status !== 'sent') return err('blanket_not_open', { blanketId: blanket.id, status: blanket.status });
  const held = poHoldRefusal(ctx, blanket, 'send');
  if (held !== null) return held;
  const b = blanket as PoW3Row;
  if ((b.valid_from !== null && b.valid_from !== undefined && input.orderDate < b.valid_from) || (b.valid_to !== null && b.valid_to !== undefined && input.orderDate > b.valid_to)) {
    return err('blanket_out_of_term', { blanketId: blanket.id, orderDate: input.orderDate, validFrom: b.valid_from ?? null, validTo: b.valid_to ?? null });
  }
  // One that already stands in another currency (from before) keeps it: the agreed price is converted into it.
  const standsIn = input.poId === undefined ? undefined : readPo(ctx, input.poId)?.currency;
  if (input.currency !== undefined && input.currency !== blanket.currency && input.currency !== standsIn) {
    return err('currency_mismatch', { blanketId: blanket.id, orderCurrency: input.currency, blanketCurrency: blanket.currency });
  }
  const state = blanketState(ctx, blanket, input.orderDate, input.poId);
  const byId = new Map(state.lines.map((l) => [l.blanketLineId, l]));
  const drawnOn = new Set(
    input.poId === undefined
      ? []
      : (ctx.store.db.prepare('SELECT blanket_line_id AS id FROM po_line WHERE workspace_id = ? AND po_id = ? AND blanket_line_id IS NOT NULL').all(ctx.workspaceId, input.poId) as { id: string }[]).map((r) => r.id),
  );
  const usedNow = new Map<string, number>();
  const unnamed = getSetting<'warn' | 'silent' | 'refuse'>(ctx, 'purchasing.agreement_line_unnamed');
  const warnings: Record<string, unknown>[] = [];
  const out = lines.map((line, i) => {
    const named = typeof line.blanketLineId === 'string' && line.blanketLineId.length > 0 ? line.blanketLineId : undefined;
    let bl = named === undefined ? undefined : byId.get(named);
    // An amendment replaced the agreement line this very order drew on: the one line of its item is the new one, and of two
    // nobody can tell which. Any other unknown id is refused.
    if (named !== undefined && bl === undefined) {
      if (!drawnOn.has(named)) return { refusal: err('invalid_reference', { blanketLineId: named, position: i + 1 }) };
      const ofItem = state.lines.filter((l) => l.itemId !== null && l.itemId === line.itemId).map((l) => l.blanketLineId);
      if (ofItem.length > 1) return { refusal: err('invalid_reference', { blanketLineId: named, position: i + 1, reason: 'agreement_line_replaced', candidates: ofItem }) };
    }
    if (named !== undefined && bl !== undefined && bl.itemId !== null && typeof line.itemId === 'string' && line.itemId.length > 0 && line.itemId !== bl.itemId) {
      return { refusal: err('invalid_reference', { blanketLineId: named, position: i + 1, reason: 'other_item' }) };
    }
    if (bl === undefined && typeof line.itemId === 'string') bl = state.lines.find((l) => l.itemId === line.itemId);
    if (bl === undefined) return { line: { ...line, blanketLineId: null } };
    const taken = bl;
    if (named === undefined && unnamed !== 'silent') {
      const ofItem = state.lines.filter((l) => l.itemId === taken.itemId);
      if (ofItem.some((l) => agreedOtherwise(l, taken))) {
        const candidates = ofItem.map(candidateOf);
        if (unnamed === 'refuse' && input.standing !== true) return { refusal: err('agreement_line_needed', { position: i + 1, itemId: taken.itemId, candidates }) };
        warnings.push({ code: 'agreement_line_assumed', position: i + 1, itemId: taken.itemId, blanketLineId: taken.blanketLineId, candidates });
      }
    }
    const explicit = typeof line.unitPriceMicro === 'number' || typeof line.unitPriceRappen === 'number';
    const agreed = factorOf(bl.purchaseFactor);
    const stated = line.purchaseFactor !== undefined && line.purchaseFactor !== null;
    const priced: CallOffLineInput = { ...line, blanketLineId: bl.blanketLineId };
    if (!stated && agreed > 1) {
      if (explicit) Object.assign(priced, { purchaseUnit: null, purchaseFactor: 1 });
      else Object.assign(priced, { purchaseUnit: bl.purchaseUnit, purchaseFactor: agreed });
    }
    const factor = factorOf(priced.purchaseFactor);
    const qtyMilli = typeof line.qtyMilli === 'number' ? line.qtyMilli : typeof line.qty === 'number' ? Math.round(line.qty * MILLI) : 0;
    if (!explicit && bl.unitPriceMicro !== null) {
      const price =
        factor === agreed
          ? { unitPriceMicro: bl.unitPriceMicro, priceUnit: bl.priceUnit }
          : priceForLine({ micro: bl.unitPriceMicro, mainMilli: agreed * bl.priceUnit * MILLI }, factor, Math.max(1, qtyMilli));
      Object.assign(priced, price, { priceCurrency: blanket.currency });
    }
    if (priced.itemId === undefined && bl.itemId !== null) priced.itemId = bl.itemId;
    // Counted in main units, so twelve lines of 1 piece are exactly 1 carton.
    const used = (usedNow.get(bl.blanketLineId) ?? 0) + qtyMilli * factor;
    usedNow.set(bl.blanketLineId, used);
    if (used > bl.remainingMainMilli) {
      warnings.push({ code: 'blanket_overrun', blanketLineId: bl.blanketLineId, position: i + 1, remainingQty: bl.remainingQty, calledOffQty: Math.round(used / agreed) / MILLI });
    }
    return { line: priced, fromAgreement: !explicit };
  });
  for (const o of out) if ('refusal' in o && o.refusal !== undefined) return o.refusal;
  return ok({
    lines: out.map((o) => (o as { line: CallOffLineInput }).line),
    fromAgreement: out.map((o) => (o as { fromAgreement?: boolean }).fromAgreement === true),
    warnings,
    currency: blanket.currency,
    blanketNumber: blanket.number,
  });
}

// --- po_draft_from_sales_order -----------------------------------------------------------------------------------

export interface PoDraftFromSalesOrderInput {
  salesOrderId?: string;
  supplierContactId?: string;
  /** Only these sales order lines (default: every item line with an open quantity). */
  soLineIds?: string[];
  /** The order goes straight to the customer (default true; the only kind this verb drafts while D236 W3 stands). */
  dropship?: boolean;
  idempotencyKey?: string;
}

interface SoLineFacts {
  id: string;
  item_id: string | null;
  description: string | null;
  qty: number;
  delivered_qty: number;
  ancillary: number | null;
  /** The sales line's unit stamp: stock = qty x num / den (null: the line counts in the main unit). */
  unit_num: number | null;
  unit_den: number | null;
}

/**
 * ek-drop-order: draft ONE purchase order for the open quantity of a sales order's item lines, delivered to the
 * customer (`deliverToKind: customer`, the order's contact). Each line names its sales line; a sales line already
 * on another open drop-ship order counts as covered by what that order still brings, so a second draft adds only
 * what is left (`nothing_open` when nothing is). Prices and VAT codes resolve as on any order (`po_upsert`).
 * Refusals: `setting_off` (purchasing.dropship), an unknown order or supplier `invalid_reference`, a draft or
 * cancelled sales order `invalid_transition`. Idempotent under the key; a refusal writes zero rows.
 */
export function poDraftFromSalesOrder(
  ctx: WorkspaceContext,
  input: PoDraftFromSalesOrderInput,
  upsert: (ctx: WorkspaceContext, input: Record<string, unknown>) => Result,
): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const run = (): Result => {
    if (input.dropship === false) return err('invalid_input', { field: 'dropship', reason: 'only_dropship' });
    if (getSetting<boolean>(ctx, 'purchasing.dropship') !== true) return err('setting_off', { setting: 'purchasing.dropship' });
    const order = ctx.store.db
      .prepare('SELECT id, number, status, contact_id, currency FROM sales_order WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.salesOrderId ?? '') as { id: string; number: string; status: string; contact_id: string | null; currency: string } | undefined;
    if (order === undefined) return err('invalid_reference', { salesOrderId: input.salesOrderId ?? null });
    // K6: the one convert table names the statuses a drop-ship order is drafted from (all but draft and cancelled).
    if (!convertsFrom('sales_order', 'purchase_order', order.status)) return err('invalid_transition', { salesOrderId: order.id, status: order.status, reason: 'dropship_needs_confirmed_order' });
    if (!contactExists(ctx, input.supplierContactId)) return err('invalid_reference', { supplierContactId: input.supplierContactId ?? null });

    const wanted = Array.isArray(input.soLineIds) && input.soLineIds.length > 0 ? new Set(input.soLineIds) : undefined;
    const soLines = ctx.store.db
      .prepare('SELECT id, item_id, description, qty, delivered_qty, ancillary, unit_num, unit_den FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort, rowid')
      .all(ctx.workspaceId, order.id) as SoLineFacts[];
    if (wanted !== undefined) {
      const unknown = [...wanted].find((id) => !soLines.some((l) => l.id === id));
      if (unknown !== undefined) return err('invalid_reference', { soLineId: unknown });
    }
    // What the open drop-ship orders still bring, per sales line: their received part is in `delivered_qty` already.
    const covered = openDropshipMilli(ctx, order.id);
    const picked = soLines
      .filter((l) => l.item_id !== null && (l.ancillary ?? 0) !== 1 && (wanted === undefined || wanted.has(l.id)))
      .map((l) => ({ l, open: l.qty - l.delivered_qty - (covered.get(l.id) ?? 0) }))
      .filter((p) => p.open > 0);
    if (picked.length === 0) return err('nothing_open', { salesOrderId: order.id });
    // A request raised for one of these lines still wants to order the same goods for our stock: not a second time.
    const asked = ctx.store.db
      .prepare(
        `SELECT s.source_id AS so_line_id, r.id, r.number FROM requisition_source s
           JOIN requisition r ON r.workspace_id = s.workspace_id AND r.id = s.requisition_id
          WHERE s.workspace_id = ? AND s.source_kind = 'sales_order_line'
            AND r.status IN ('draft', 'pending_approval', 'approved', 'partially_converted')
          ORDER BY r.number`,
      )
      .all(ctx.workspaceId) as { so_line_id: string; id: string; number: string }[];
    const request = asked.find((a) => picked.some((p) => p.l.id === a.so_line_id));
    if (request !== undefined) return err('requisition_open', { salesOrderId: order.id, soLineId: request.so_line_id, requisitionId: request.id, requisitionNumber: request.number });
    const supplier = input.supplierContactId as string;
    const day = bookToday(ctx);
    const needs = picked.map((p) => {
      const itemId = p.l.item_id as string;
      const tracked = (ctx.store.db.prepare('SELECT track_stock FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { track_stock: number } | undefined)?.track_stock === 1;
      // A stamp whose factor leaves a fraction of the main unit needs the next whole one.
      const needMilli = stampedStockMilli(p.l, p.open) ?? Math.ceil((p.open * (p.l.unit_num ?? 1)) / (p.l.unit_den ?? 1));
      return offerForNeed(ctx, { supplierContactId: supplier, itemId, needMilli, at: day, wholeMain: tracked })?.need;
    });

    const drafted = upsert(ctx, {
      supplierContactId: input.supplierContactId,
      lines: picked.map((p, i) => ({ itemId: p.l.item_id, ...needs[i]?.line, ...(p.l.description !== null ? { description: p.l.description } : {}) })),
      deliverToKind: 'customer',
      deliverToContactId: order.contact_id,
      sourceDocumentType: 'sales_order',
      sourceDocumentId: order.id,
    });
    if (!drafted.ok) return drafted;
    const poId = (drafted as unknown as { poId: string }).poId;
    const warnings = (drafted as unknown as { warnings?: unknown[] }).warnings;
    ctx.store.db.prepare('UPDATE purchase_order SET dropship = 1, sales_order_id = ? WHERE workspace_id = ? AND id = ?').run(order.id, ctx.workspaceId, poId);
    const poLines = readPoLines(ctx, poId);
    poLines.forEach((pl, i) => {
      const so = picked[i];
      if (so !== undefined) ctx.store.db.prepare('UPDATE po_line SET so_line_id = ?, so_qty_milli = ? WHERE workspace_id = ? AND id = ?').run(so.l.id, so.open, ctx.workspaceId, pl.id);
    });
    return ok({ poId, draftedPoId: poId, salesOrderId: order.id, salesOrderNumber: order.number, dropship: true, soLineIds: picked.map((p) => p.l.id), lines: picked.map((p, i) => ({ soLineId: p.l.id, itemId: p.l.item_id, ...orderedOf(needs[i]) })), ...(warnings !== undefined ? { warnings } : {}) });
  };
  return runTx(ctx, 'po_draft_from_sales_order', input.idempotencyKey, run);
}
