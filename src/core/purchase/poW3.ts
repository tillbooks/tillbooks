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
import { lineMoneyOf, MILLI } from './poLineMath.js';
import { recordDropshipDelivery } from '../sales/dropshipDelivery.js';

// --- the extra columns, read off a row ---------------------------------------------------------------------------

export type PoW3Row = PoRow &
  Partial<{ kind: string | null; valid_from: string | null; valid_to: string | null; blanket_id: string | null; dropship: number; sales_order_id: string | null; order_date: string | null }>;
export type PoW3LineRow = PoLineRow &
  Partial<{ blanket_line_id: string | null; so_line_id: string | null; purchase_unit: string | null; purchase_factor: number | null; qty_milli: number | null }>;

export function poKindOf(po: PoRow | undefined): 'order' | 'blanket' {
  return (po as PoW3Row | undefined)?.kind === 'blanket' ? 'blanket' : 'order';
}

export function isDropship(po: PoRow | undefined): boolean {
  return ((po as PoW3Row | undefined)?.dropship ?? 0) === 1;
}

/** The stock units one order unit of this line is (1 unless it is ordered in a purchase unit). */
export function purchaseFactorOf(line: PoLineRow | undefined): number {
  const f = (line as PoW3LineRow | undefined)?.purchase_factor;
  return typeof f === 'number' && Number.isInteger(f) && f > 1 ? f : 1;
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
export function dropshipLineOf(ctx: WorkspaceContext, poLineId: string): { dropship: false } | { dropship: true; soLineId: string | null; factor: number } {
  const row = ctx.store.db
    .prepare(
      `SELECT po.dropship AS dropship, l.so_line_id AS so_line_id, l.purchase_factor AS purchase_factor
         FROM po_line l JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, poLineId) as { dropship: number | null; so_line_id: string | null; purchase_factor: number | null } | undefined;
  if (row === undefined || (row.dropship ?? 0) !== 1) return { dropship: false };
  return { dropship: true, soLineId: row.so_line_id, factor: purchaseFactorOf(row as unknown as PoLineRow) };
}

/**
 * ek-drop-deliver: hand a drop-ship receipt (or its reversal, a negative `qty`) to D03. A line without a sales line
 * (added to the order by hand) delivers nothing there. Returns the D03 refusal, which the receipt throws.
 */
export function deliverDropship(ctx: WorkspaceContext, poLineId: string, qty: number, deliveredOn: string): Result {
  const d = dropshipLineOf(ctx, poLineId);
  if (!d.dropship || d.soLineId === null) return ok({ delivered: false });
  return recordDropshipDelivery(ctx, { soLineId: d.soLineId, qtyMilli: qty * d.factor * MILLI, deliveredOn: deliveredOn.slice(0, 10) });
}

// --- blankets: the derived agreement -----------------------------------------------------------------------------

export interface BlanketLineState {
  blanketLineId: string;
  itemId: string | null;
  description: string | null;
  agreedQty: number;
  calledOffQty: number;
  remainingQty: number;
  unitPriceMicro: number;
  priceUnit: number;
}

export interface BlanketState {
  blanketId: string;
  validFrom: string | null;
  validTo: string | null;
  state: 'open' | 'used_up' | 'expired' | 'draft' | 'closed' | 'cancelled';
  lines: BlanketLineState[];
  callOffs: { poId: string; number: string; status: string; orderDate: string | null }[];
}

/** The quantity (thousandths) called off per agreement line, from every call-off that is not cancelled. */
function calledOffByLine(ctx: WorkspaceContext, blanketId: string, excludePoId?: string): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.blanket_line_id AS bl, SUM(COALESCE(l.qty_milli, l.qty * 1000)) AS q
         FROM po_line l JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND po.blanket_id = ? AND po.status <> 'cancelled' AND l.blanket_line_id IS NOT NULL
          AND po.id <> ?
        GROUP BY l.blanket_line_id`,
    )
    .all(ctx.workspaceId, blanketId, excludePoId ?? '') as { bl: string; q: number }[];
  return new Map(rows.map((r) => [r.bl, r.q]));
}

/** ek-blanket-remaining: the agreement as it stands, derived from its call-offs at `day` (never stored). */
export function blanketState(ctx: WorkspaceContext, blanket: PoRow, day: string, excludePoId?: string): BlanketState {
  const b = blanket as PoW3Row;
  const called = calledOffByLine(ctx, blanket.id, excludePoId);
  const lines = readPoLines(ctx, blanket.id).map((l) => {
    const m = lineMoneyOf(l);
    const calledOff = called.get(l.id) ?? 0;
    return {
      blanketLineId: l.id,
      itemId: l.item_id,
      description: l.description,
      agreedQty: m.qtyMilli / MILLI,
      calledOffQty: calledOff / MILLI,
      remainingQty: (m.qtyMilli - calledOff) / MILLI,
      unitPriceMicro: m.unitPriceMicro,
      priceUnit: m.priceUnit,
    };
  });
  let state: BlanketState['state'];
  if (blanket.status === 'draft' || blanket.status === 'cancelled' || blanket.status === 'closed') state = blanket.status;
  else if (b.valid_to !== null && b.valid_to !== undefined && b.valid_to < day) state = 'expired';
  else if (lines.length > 0 && lines.every((l) => l.remainingQty <= 0)) state = 'used_up';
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
  blanketLineId?: string | null;
  [k: string]: unknown;
}

/**
 * ek-blanket-calloff: check the agreement a call-off draws on and price its lines from it. A line naming
 * `blanketLineId`, or an item line whose item the agreement holds, draws on that agreement line and takes its price
 * unless the line states one. Answers the lines to resolve, the warnings (overrun) and the currency of the agreement.
 */
export function prepareCallOff(
  ctx: WorkspaceContext,
  input: { blanketId: string; supplierContactId: string; orderDate: string; currency?: string; poId?: string },
  lines: readonly CallOffLineInput[],
): Result {
  if (getSetting<boolean>(ctx, 'purchasing.blankets') !== true) return err('setting_off', { setting: 'purchasing.blankets' });
  const blanket = readPo(ctx, input.blanketId);
  if (blanket === undefined || poKindOf(blanket) !== 'blanket') return err('invalid_reference', { blanketId: input.blanketId });
  if (blanket.supplier_contact_id !== input.supplierContactId) {
    return err('supplier_mismatch', { blanketId: blanket.id, supplierContactId: input.supplierContactId, expected: blanket.supplier_contact_id });
  }
  if (blanket.status !== 'sent') return err('blanket_not_open', { blanketId: blanket.id, status: blanket.status });
  const b = blanket as PoW3Row;
  if ((b.valid_from !== null && b.valid_from !== undefined && input.orderDate < b.valid_from) || (b.valid_to !== null && b.valid_to !== undefined && input.orderDate > b.valid_to)) {
    return err('blanket_out_of_term', { blanketId: blanket.id, orderDate: input.orderDate, validFrom: b.valid_from ?? null, validTo: b.valid_to ?? null });
  }
  if (input.currency !== undefined && input.currency !== blanket.currency) {
    return err('currency_mismatch', { blanketId: blanket.id, orderCurrency: input.currency, blanketCurrency: blanket.currency });
  }
  const state = blanketState(ctx, blanket, input.orderDate, input.poId);
  const byId = new Map(state.lines.map((l) => [l.blanketLineId, l]));
  const usedNow = new Map<string, number>();
  const warnings: Record<string, unknown>[] = [];
  const out = lines.map((line, i) => {
    let bl = typeof line.blanketLineId === 'string' && line.blanketLineId.length > 0 ? byId.get(line.blanketLineId) : undefined;
    if (line.blanketLineId !== undefined && line.blanketLineId !== null && line.blanketLineId !== '' && bl === undefined) {
      return { refusal: err('invalid_reference', { blanketLineId: line.blanketLineId, position: i + 1 }) };
    }
    if (bl === undefined && typeof line.itemId === 'string') bl = state.lines.find((l) => l.itemId === line.itemId);
    if (bl === undefined) return { line: { ...line, blanketLineId: null } };
    const explicit = typeof line.unitPriceMicro === 'number' || typeof line.unitPriceRappen === 'number';
    const priced: CallOffLineInput = explicit
      ? { ...line, blanketLineId: bl.blanketLineId }
      : { ...line, unitPriceMicro: bl.unitPriceMicro, priceUnit: bl.priceUnit, blanketLineId: bl.blanketLineId };
    if (priced.itemId === undefined && bl.itemId !== null) priced.itemId = bl.itemId;
    const qtyMilli = typeof line.qtyMilli === 'number' ? line.qtyMilli : typeof line.qty === 'number' ? Math.round(line.qty * MILLI) : 0;
    const used = (usedNow.get(bl.blanketLineId) ?? 0) + qtyMilli;
    usedNow.set(bl.blanketLineId, used);
    if (used > bl.remainingQty * MILLI) {
      warnings.push({ code: 'blanket_overrun', blanketLineId: bl.blanketLineId, position: i + 1, remainingQty: bl.remainingQty, calledOffQty: used / MILLI });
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

// --- purchase units on a line ------------------------------------------------------------------------------------

const UNIT_LABEL_MAX = 40;
const FACTOR_MAX = 1_000_000;

/** Validate a stated purchase unit and factor (both or neither). Answers `{unit, factor}` or a refusal. */
export function purchaseUnitOf(ctx: WorkspaceContext, unit: unknown, factor: unknown, position: number): Result | { unit: string | null; factor: number | null } {
  const noUnit = unit === undefined || unit === null || unit === '';
  const noFactor = factor === undefined || factor === null;
  if (noUnit && noFactor) return { unit: null, factor: null };
  if (getSetting<boolean>(ctx, 'purchasing.purchase_units') !== true) return err('setting_off', { setting: 'purchasing.purchase_units', position });
  if (typeof unit !== 'string' || unit.trim().length === 0 || unit.length > UNIT_LABEL_MAX) return err('invalid_input', { field: 'purchaseUnit', position, max: UNIT_LABEL_MAX });
  if (typeof factor !== 'number' || !Number.isInteger(factor) || factor < 1 || factor > FACTOR_MAX) {
    return err('invalid_input', { field: 'purchaseFactor', position, min: 1, max: FACTOR_MAX });
  }
  return { unit: unit.trim(), factor };
}

export function isUnitRefusal(v: Result | { unit: string | null; factor: number | null }): v is Result {
  return typeof (v as { ok?: unknown }).ok === 'boolean';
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
}

/**
 * ek-drop-order: draft ONE purchase order for the open quantity of a sales order's item lines, delivered to the
 * customer (`deliverToKind: customer`, the order's contact). Each line names its sales line; a sales line already
 * on another drop-ship order that is not cancelled counts as covered, so a second draft of the same order adds only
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
    if (order.status === 'draft' || order.status === 'cancelled') return err('invalid_transition', { salesOrderId: order.id, status: order.status, reason: 'dropship_needs_confirmed_order' });
    if (!contactExists(ctx, input.supplierContactId)) return err('invalid_reference', { supplierContactId: input.supplierContactId ?? null });

    const wanted = Array.isArray(input.soLineIds) && input.soLineIds.length > 0 ? new Set(input.soLineIds) : undefined;
    const soLines = ctx.store.db
      .prepare('SELECT id, item_id, description, qty, delivered_qty, ancillary FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort, rowid')
      .all(ctx.workspaceId, order.id) as SoLineFacts[];
    if (wanted !== undefined) {
      const unknown = [...wanted].find((id) => !soLines.some((l) => l.id === id));
      if (unknown !== undefined) return err('invalid_reference', { soLineId: unknown });
    }
    // What other drop-ship orders (not cancelled) already cover, per sales line, in the line's thousandths.
    const covered = new Map(
      (
        ctx.store.db
          .prepare(
            `SELECT l.so_line_id AS so, SUM(COALESCE(l.qty_milli, l.qty * 1000) * COALESCE(l.purchase_factor, 1)) AS q
               FROM po_line l JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
              WHERE l.workspace_id = ? AND po.dropship = 1 AND po.status <> 'cancelled' AND l.so_line_id IS NOT NULL
              GROUP BY l.so_line_id`,
          )
          .all(ctx.workspaceId) as { so: string; q: number }[]
      ).map((r) => [r.so, r.q]),
    );
    const picked = soLines
      .filter((l) => l.item_id !== null && (l.ancillary ?? 0) !== 1 && (wanted === undefined || wanted.has(l.id)))
      .map((l) => ({ l, open: l.qty - l.delivered_qty - (covered.get(l.id) ?? 0) }))
      .filter((p) => p.open > 0);
    if (picked.length === 0) return err('nothing_open', { salesOrderId: order.id });

    const drafted = upsert(ctx, {
      supplierContactId: input.supplierContactId,
      lines: picked.map((p) => ({ itemId: p.l.item_id, qtyMilli: p.open, ...(p.l.description !== null ? { description: p.l.description } : {}) })),
      deliverToKind: 'customer',
      deliverToContactId: order.contact_id,
      sourceDocumentType: 'sales_order',
      sourceDocumentId: order.id,
    });
    if (!drafted.ok) return drafted;
    const poId = (drafted as unknown as { poId: string }).poId;
    ctx.store.db.prepare('UPDATE purchase_order SET dropship = 1, sales_order_id = ? WHERE workspace_id = ? AND id = ?').run(order.id, ctx.workspaceId, poId);
    const poLines = readPoLines(ctx, poId);
    poLines.forEach((pl, i) => {
      const so = picked[i];
      if (so !== undefined) ctx.store.db.prepare('UPDATE po_line SET so_line_id = ? WHERE workspace_id = ? AND id = ?').run(so.l.id, ctx.workspaceId, pl.id);
    });
    return ok({ poId, draftedPoId: poId, salesOrderId: order.id, salesOrderNumber: order.number, dropship: true, soLineIds: picked.map((p) => p.l.id) });
  };
  return runTx(ctx, 'po_draft_from_sales_order', input.idempotencyKey, run);
}
