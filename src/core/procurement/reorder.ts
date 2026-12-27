/**
 * D236 Einkauf (REQ), DEMAND AND REORDER: the "Nachbestellen" list and the drafts made from it.
 *
 * Rows: ek-need-incoming (what is already on order counts against the need), ek-need-list (one list grouped
 * by supplier, "Bestellung anlegen" per supplier, dismiss), ek-need-max (top up to a maximum in whole packs,
 * `purchasing.reorder_to_max`), ek-need-location (a point per location, `purchasing.reorder_by_location`), the
 * warehouse's own values (D00 US-D00.45, `items.site_records`, `purchasing.reorder_safety_stock`),
 * ek-need-auto (`purchasing.reorder_auto`, the scheduler's `procurement_run_due`), ek-need-mto
 * (`purchasing.buy_on_order`) and ek-use-backorder (`purchasing.backorder_requisition`).
 *
 * WHAT IT READS AND NEVER CHANGES. Area 08 Lager owns the item's stock fields (`item.reorder_point_qty`,
 * `item.track_stock`) and the movements; this module only reads them (`itemOnHand`, `onHandFor`). What
 * Einkauf adds beside them (a per-location point, a maximum, a multiple, "bought for each order", a dismissal)
 * lives in its own `reorder_policy` table. Supplier prices are resolved through D02's `resolveSupplierPrice`,
 * and every draft is made through D02's own `poUpsert` (the conversion's precedent), so the PO pipeline owns
 * the order.
 *
 * NO MONEY PATH: a PO posts nothing (D02 P3), and a draft is never sent here (P8: a person sends it).
 * Quantities are whole MAIN units (D01: pieces, never cartons); what is on order is read in main units, and a supplier
 * who sells per carton is asked for whole cartons (`purchase/orderUnit.ts#needInOrderUnit`, `purchasing.need_rounding`).
 * Both quantities are said: the need and what is ordered. Money is never added across currencies. §H-TENANT on every query; every write rides a commit-on-ok
 * transaction and an idempotency key, so a refusal writes zero rows and a retry drafts nothing twice.
 */

import { erasedContactRefusal } from '../sales/erasedContacts.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { poUpsert } from '../purchase/purchaseOrders.js';
import type { PoLineInput } from '../purchase/purchaseOrders.js';
import { offerForNeed, preferredSupplierFor } from '../purchase/supplierPrices.js';
import { itemOnHand, onHandFor } from '../stock/shared.js';
import { itemKeptOutside, sitePlanningRows, warehouseReceivingLocation, warehouseOfLocation, warehouseOnHand } from '../sales/itemSite.js';
import { resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { requisitionUpsert } from './requisition.js';
import { stampedStockMilli } from '../sales/itemUnits.js';
import { bringsStockSql, draftCountsOnceSql } from '../purchase/openOrders.js';
import { openDropshipMilli } from '../purchase/poW3.js';
import { microPerMainUnit, needInOrderUnit, orderedOf, valueAt } from '../purchase/orderUnit.js';
import { bookToday } from '../time/day.js';

// --- Commit-on-ok transaction (the requisition module's shape) -------------------------------------

class TxAbort extends Error {
  constructor(readonly result: Result) {
    super('tx_abort');
  }
}

function runTx(ctx: WorkspaceContext, verb: string, idempotencyKey: string | undefined, run: () => Result): Result {
  const guarded = (): Result => {
    const r = run();
    if (!r.ok) throw new TxAbort(r);
    return r;
  };
  try {
    return typeof idempotencyKey === 'string' && idempotencyKey.length > 0
      ? ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, verb, guarded)
      : ctx.store.tx(guarded);
  } catch (e) {
    if (e instanceof TxAbort) return e.result;
    throw e;
  }
}

// --- Reads -----------------------------------------------------------------------------------------

interface ItemRow {
  id: string;
  name: string;
  sku: string | null;
  unit: string | null;
  reorder_point_qty: number | null;
}

interface PolicyRow {
  item_id: string;
  location_id: string;
  reorder_point_qty: number | null;
  max_qty: number | null;
  order_multiple: number | null;
  buy_on_order: number;
  dismissed_until: string | null;
}

function policies(ctx: WorkspaceContext): PolicyRow[] {
  return ctx.store.db
    .prepare('SELECT item_id, location_id, reorder_point_qty, max_qty, order_multiple, buy_on_order, dismissed_until FROM reorder_policy WHERE workspace_id = ?')
    .all(ctx.workspaceId) as PolicyRow[];
}

/**
 * The supplier a reorder goes to: the item's rank-1 supplier (row ek-price-preferred), else the supplier with the
 * newest price; null when the item has no supplier price (the line shows under "ohne Lieferant" and drafts
 * nothing). One definition, in the supplier-price module.
 */
export { preferredSupplierFor };

/**
 * ek-need-incoming: the whole MAIN units already on order for `itemId` (open = ordered minus received, times the
 * line's purchase factor: 1 carton of 12 is 12 pieces) on every draft or sent PO. An over-received line is open by
 * nothing; it never takes away what another order still brings. A draft counts: the person (or the scheduler) already decided to order it, and a second
 * draft would double-order. Requests to several suppliers count once (the first one until the choice, then the chosen one).
 * A framework agreement brings nothing itself (its call-offs do), and a direct delivery goes to the customer, never into
 * our stock (`purchase/openOrders.ts`).
 */
export function incomingQty(ctx: WorkspaceContext, itemId: string, only?: 'draft'): number {
  return incomingByPlace(ctx, itemId, only).reduce((sum, r) => sum + r.qty, 0);
}

interface IncomingRow {
  /** The place the line itself names (D354 buy-places), else null. */
  linePlace: string | null;
  /** Where the line is received: its own place, else its order's; null when neither names one. */
  place: string | null;
  qty: number;
  /** Of `qty`: goods that are here and wait for their inspection. */
  inspected: number;
}

/** The same quantity by the place it is received into. */
function incomingByPlace(ctx: WorkspaceContext, itemId: string, only?: 'draft'): IncomingRow[] {
  const open = (less: string): string => `(MAX(0, COALESCE(pl.qty_milli, pl.qty * 1000) - pl.received_qty * 1000${less}) * MAX(COALESCE(pl.purchase_factor, 1), 1) + 999) / 1000`;
  const waiting = `COALESCE((SELECT SUM(gl.qty) FROM goods_receipt_doc_line gl JOIN goods_receipt_doc g ON g.workspace_id = gl.workspace_id AND g.id = gl.gr_id
                             WHERE gl.workspace_id = pl.workspace_id AND gl.po_line_id = pl.id AND g.status = 'posted' AND gl.inspection_status = 'pending'), 0)`;
  return ctx.store.db
    .prepare(
      `SELECT pl.location_id AS linePlace, COALESCE(pl.location_id, po.location_id) AS place,
              SUM(${open('')}) AS qty, SUM(${open('')} - ${open(` - ${waiting} * 1000`)}) AS inspected
         FROM po_line pl
         JOIN purchase_order po ON po.workspace_id = pl.workspace_id AND po.id = pl.po_id
        WHERE pl.workspace_id = ? AND pl.item_id = ? AND po.status IN (${only === 'draft' ? "'draft'" : "'draft', 'sent'"}) AND ${bringsStockSql('po')}
          AND ${draftCountsOnceSql('po')}
        GROUP BY linePlace, place`,
    )
    .all(ctx.workspaceId, itemId) as IncomingRow[];
}

export interface ReorderLine {
  itemId: string;
  itemName: string;
  sku: string | null;
  unit: string | null;
  locationId: string | null;
  /** The warehouse the line is for, when it plans the item by its own values (US-D00.45); null on every other line. */
  warehouseId: string | null;
  warehouseName: string | null;
  onHandQty: number;
  incomingQty: number;
  reorderPointQty: number;
  /** The warehouse's own safety stock and minimum order; null when it has none and on every other line. */
  safetyStockQty: number | null;
  minOrderQty: number | null;
  /** What the available stock is compared with and filled up to: the point, with the safety stock by its setting. */
  levelQty: number;
  maxQty: number | null;
  orderMultiple: number | null;
  /** The need, in main units. */
  suggestedQty: number;
  /** What the order asks for, in main units (whole cartons can be more than the need) and in the purchase unit. */
  orderQty: number;
  orderPurchaseQty: number | null;
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  supplierContactId: string | null;
  /** The supplier's price per MAIN unit in whole Rappen (shown); `unitPriceMicro` is the finer figure. */
  unitPriceRappen: number | null;
  unitPriceMicro: number | null;
  /** The value of `orderQty` at the exact price, rounded once. Null without a supplier. */
  lineValueRappen: number | null;
  currency: string | null;
  dismissed: boolean;
}

function roundToMultiple(qty: number, multiple: number | null): number {
  if (multiple === null || multiple <= 1) return qty;
  return Math.ceil(qty / multiple) * multiple;
}

/**
 * The quantity to order so the available stock (on hand plus incoming) comes back above the point: the gap
 * below the point (default), or under `purchasing.reorder_to_max` up to the maximum, rounded up to the order
 * multiple. A need is at least `minOrder`. Zero when nothing is needed. Pure.
 */
export function reorderQuantity(input: {
  available: number;
  point: number;
  max: number | null;
  multiple: number | null;
  toMax: boolean;
  minOrder?: number | null;
}): number {
  if (input.available >= input.point) return 0;
  const target = input.toMax && input.max !== null && input.max > input.point ? input.max : input.point;
  const gap = Math.max(target - input.available, input.minOrder ?? 0);
  return input.toMax ? roundToMultiple(gap, input.multiple) : gap;
}

/** `purchasing.reorder_safety_stock`: the safety stock on top of the point, or already in it (then the higher counts). */
export function reorderLevel(point: number, safety: number | null, mode: string): number {
  return mode === 'in_point' ? Math.max(point, safety ?? 0) : point + (safety ?? 0);
}

/** One reorder point as the list judged it, short or not. */
export type ReorderPoint = Pick<ReorderLine, 'locationId' | 'warehouseId' | 'warehouseName' | 'onHandQty' | 'incomingQty' | 'reorderPointQty' | 'safetyStockQty' | 'minOrderQty' | 'maxQty' | 'orderMultiple'>;
/** A warehouse with values of its own that gets no proposal: nothing may be bought into it, or its level is 0. Its stock is in no other point. */
export type ReorderPassedOver = Pick<ReorderPoint, 'onHandQty' | 'incomingQty' | 'reorderPointQty' | 'safetyStockQty' | 'minOrderQty'> & { warehouseId: string; warehouseName: string; buysHere: boolean };

/** Every reorder line of the workspace (unfiltered), dismissed ones flagged. */
export const reorderLines = (ctx: WorkspaceContext, today: string = bookToday(ctx)): ReorderLine[] => judge(ctx, today).lines;

/**
 * The same judgement for ONE item, with what the list leaves out: every point it looked at, and why there is no line. So whoever has to say
 * why nothing is ordered asks here and works nothing out a second time.
 */
export function itemReorder(ctx: WorkspaceContext, itemId: string, today: string = bookToday(ctx)): {
  lines: ReorderLine[];
  points: ReorderPoint[];
  reason: 'archived' | 'per_order' | 'no_point' | 'enough' | null;
  /** Over all places, with what is booked for later days, as the points count it. */
  onHandQty: number;
  incomingQty: number;
  incomingDraftQty: number;
  /** Of `incomingQty`: what is here and waits for its inspection, never more than its order still has open. */
  incomingInspectionQty: number;
  dismissedUntil: string | null;
  /** The warehouses that plan the item by their own values: a line or point without a place then speaks of all the others. */
  ownWarehouses: string[];
  /** Those of them no point stands for. */
  passedOver: ReorderPassedOver[];
  /** `purchasing.reorder_safety_stock`: whether a safety stock counts on top of its reorder point, or is in it. */
  safetyOnTop: boolean;
} {
  const { lines, points, perOrder, ownWarehouses, passedOver } = judge(ctx, today, itemId);
  const row = ctx.store.db.prepare('SELECT archived FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { archived: number } | undefined;
  const until = policies(ctx).find((p) => p.item_id === itemId && p.location_id === '')?.dismissed_until ?? null;
  return {
    lines,
    points,
    reason: lines.length > 0 ? null : row?.archived === 1 ? 'archived' : perOrder ? 'per_order' : points.length === 0 ? 'no_point' : 'enough',
    onHandQty: itemOnHand(ctx, itemId),
    incomingQty: incomingQty(ctx, itemId),
    incomingDraftQty: incomingQty(ctx, itemId, 'draft'),
    incomingInspectionQty: incomingByPlace(ctx, itemId).reduce((sum, r) => sum + r.inspected, 0),
    dismissedUntil: until !== null && until >= today ? until : null,
    ownWarehouses,
    passedOver,
    safetyOnTop: getSetting<string>(ctx, 'purchasing.reorder_safety_stock') !== 'in_point',
  };
}

function judge(ctx: WorkspaceContext, today: string, onlyItemId?: string): { lines: ReorderLine[]; points: ReorderPoint[]; perOrder: boolean; ownWarehouses: string[]; passedOver: ReorderPassedOver[] } {
  const byLocation = getSetting<boolean>(ctx, 'purchasing.reorder_by_location') === true;
  const toMax = getSetting<boolean>(ctx, 'purchasing.reorder_to_max') === true;
  const mto = getSetting<boolean>(ctx, 'purchasing.buy_on_order') === true;
  const pol = policies(ctx);
  const itemPolicy = new Map(pol.filter((p) => p.location_id === '').map((p) => [p.item_id, p]));
  const safetyMode = getSetting<string>(ctx, 'purchasing.reorder_safety_stock');
  const sites = sitePlanningRows(ctx);
  const items = ctx.store.db
    .prepare(`SELECT id, name, item_sku AS sku, unit, reorder_point_qty FROM item WHERE workspace_id = ? AND track_stock = 1 AND archived = 0${onlyItemId === undefined ? '' : ' AND id = ?'} ORDER BY name, id`)
    .all(ctx.workspaceId, ...(onlyItemId === undefined ? [] : [onlyItemId])) as ItemRow[];
  const out: ReorderLine[] = [];
  const points: ReorderPoint[] = [];
  let perOrder = false;
  const ownWarehouses: string[] = [];
  const passedOver: ReorderPassedOver[] = [];
  // US-C00.6: an erased supplier is nobody to order from, so the item stands on the list without one and waits for a person.
  // Asked once per supplier: the answer «yes» reads the audit trail.
  const erased = new Map<string, boolean>();
  const orderable = (id: string | null): string | null => {
    if (id === null) return null;
    if (!erased.has(id)) erased.set(id, erasedContactRefusal(ctx, id) !== null);
    return erased.get(id) === true ? null : id;
  };
  for (const item of items) {
    const ip = itemPolicy.get(item.id);
    if (mto && ip?.buy_on_order === 1) {
      perOrder = true;
      continue; // ek-need-mto: bought per order, never from stock
    }
    const dismissed = ip?.dismissed_until !== null && ip?.dismissed_until !== undefined && ip.dismissed_until >= today;
    const supplier = orderable(preferredSupplierFor(ctx, item.id));
    const base = { itemId: item.id, itemName: item.name, sku: item.sku, unit: item.unit, dismissed };
    type Short = Pick<
      ReorderLine,
      | 'locationId' | 'warehouseId' | 'warehouseName' | 'onHandQty' | 'incomingQty' | 'reorderPointQty' | 'safetyStockQty' | 'minOrderQty' | 'levelQty'
      | 'maxQty' | 'orderMultiple' | 'suggestedQty' | 'supplierContactId'
    >;
    const plain = { warehouseId: null, warehouseName: null, safetyStockQty: null, minOrderQty: null, supplierContactId: supplier };
    // Two places of one item in one order share its line, so their needs are priced and rounded to whole cartons TOGETHER: the
    // first line shows the carton it opens, the next one only what goes beyond it.
    const pushOf = (supplierContactId: string | null, shorts: readonly Short[]): void => {
      const needMilli = shorts.reduce((sum, s) => sum + s.suggestedQty, 0) * 1000;
      if (needMilli === 0) return;
      const offer = supplierContactId === null ? null : offerForNeed(ctx, { supplierContactId, itemId: item.id, needMilli, at: today, wholeMain: true });
      const unit = { unit: offer?.need.purchaseUnit ?? null, factor: offer?.need.purchaseFactor ?? null };
      const price = offer?.hit.price ?? null;
      let before = 0;
      let needSoFar = 0;
      for (const s of shorts) {
        needSoFar += s.suggestedQty * 1000;
        const after = needInOrderUnit(ctx, { needMilli: needSoFar, unit }).orderMilli;
        const orderQty = (after - before) / 1000;
        out.push({
          ...base,
          ...s,
          orderQty,
          orderPurchaseQty: unit.factor === null ? null : orderQty / unit.factor,
          purchaseUnit: unit.unit,
          purchaseFactor: unit.factor,
          unitPriceRappen: price === null ? null : valueAt(price, 1000),
          unitPriceMicro: price === null ? null : microPerMainUnit(price),
          lineValueRappen: price === null ? null : valueAt(price, after) - valueAt(price, before),
          currency: offer?.hit.currency ?? null,
        });
        before = after;
      }
    };
    const locPolicies = byLocation ? pol.filter((p) => p.item_id === item.id && p.location_id !== '' && p.reorder_point_qty !== null) : [];
    // US-D00.45: the warehouses that plan this item by their own values. A location with its own point is the finer
    // level and is read first, so its warehouse is planned by its locations.
    const byItsLocations = new Set(locPolicies.map((p) => warehouseOfLocation(ctx, p.location_id)));
    const own = (sites.get(item.id) ?? []).filter((s) => !byItsLocations.has(s.warehouseId));
    if (onlyItemId !== undefined) ownWarehouses.push(...own.map((s) => s.warehouseId));
    // Everything else is one line against the item's own point, as it always was; beside warehouses that plan by
    // themselves only while the item is kept somewhere else too.
    const itemPoint = item.reorder_point_qty ?? 0;
    const hasRest = locPolicies.length === 0 && itemPoint > 0 && (own.length === 0 || itemKeptOutside(ctx, item.id, own.map((s) => s.warehouseId)));
    // What is on order counts where it is received: at a warehouse that plans by itself (`forSite`), else for the lines
    // that name no warehouse (`shared`; a place a line names among the locations: `atLocation`). Only without such a line
    // does what names no place (`unplaced`) fill the warehouses, each up to its gap. The supplier plays no part, so a
    // drafted need is never asked for twice.
    const forSite = new Map<string, number>(own.map((s) => [s.warehouseId, 0]));
    const atLocation = new Map<string, number>();
    let shared = 0;
    let unplaced = 0;
    for (const r of incomingByPlace(ctx, item.id)) {
      const wh = own.length === 0 ? null : warehouseOfLocation(ctx, r.place);
      if (wh !== null && forSite.has(wh)) forSite.set(wh, (forSite.get(wh) as number) + r.qty);
      else if (locPolicies.length > 0 && r.linePlace !== null) atLocation.set(r.linePlace, (atLocation.get(r.linePlace) ?? 0) + r.qty);
      else if (r.place === null && !hasRest && locPolicies.length === 0) unplaced += r.qty;
      else shared += r.qty;
    }
    const shorts: Short[] = [];
    // ek-need-location: each location with its own point; the item's incoming fills the first short ones.
    // D354 buy-places: what an order line brings to a named place counts there and nowhere else.
    for (const lp of locPolicies) {
      const onHand = onHandFor(ctx, item.id, lp.location_id);
      const point = lp.reorder_point_qty as number;
      const placed = atLocation.get(lp.location_id) ?? 0;
      const filled = Math.min(shared, Math.max(0, point - onHand - placed));
      shared -= filled;
      const incoming = placed + filled;
      const qty = reorderQuantity({ available: onHand + incoming, point, max: lp.max_qty, multiple: lp.order_multiple, toMax });
      points.push({ locationId: lp.location_id, warehouseId: null, warehouseName: null, onHandQty: onHand, incomingQty: incoming, reorderPointQty: point, safetyStockQty: null, minOrderQty: null, maxQty: lp.max_qty, orderMultiple: lp.order_multiple });
      if (qty <= 0) continue;
      shorts.push({ ...plain, locationId: lp.location_id, onHandQty: onHand, incomingQty: incoming, reorderPointQty: point, levelQty: point, maxQty: lp.max_qty, orderMultiple: lp.order_multiple, suggestedQty: qty });
    }
    pushOf(supplier, shorts);
    const multiple = ip?.order_multiple ?? null;
    let ownStock = 0;
    for (const s of own) {
      const onHand = warehouseOnHand(ctx, item.id, s.warehouseId);
      ownStock += onHand;
      const point = s.reorderPointQty ?? itemPoint;
      const level = reorderLevel(point, s.safetyStockQty, safetyMode);
      // a level of 0 proposes nothing, also below zero stock
      if (!s.buysHere || level <= 0) {
        if (onlyItemId !== undefined) {
          passedOver.push({ warehouseId: s.warehouseId, warehouseName: s.warehouseName, onHandQty: onHand, incomingQty: forSite.get(s.warehouseId) as number, reorderPointQty: point, safetyStockQty: s.safetyStockQty, minOrderQty: s.minOrderQty, buysHere: s.buysHere });
        }
        continue;
      }
      const placed = forSite.get(s.warehouseId) as number;
      const useUnplaced = Math.min(unplaced, Math.max(0, level - onHand - placed));
      unplaced -= useUnplaced;
      const incoming = placed + useUnplaced;
      // The item's maximum is one figure for all places, so a warehouse is filled up to its own level.
      const qty = reorderQuantity({ available: onHand + incoming, point: level, max: null, multiple, toMax, minOrder: s.minOrderQty });
      points.push({ locationId: null, warehouseId: s.warehouseId, warehouseName: s.warehouseName, onHandQty: onHand, incomingQty: incoming, reorderPointQty: point, safetyStockQty: s.safetyStockQty, minOrderQty: s.minOrderQty, maxQty: null, orderMultiple: multiple });
      if (qty <= 0) continue;
      // Its own order (`draftGroups`), so priced by itself.
      const supplierContactId = s.preferredSupplierId === null ? supplier : orderable(resolveContactRef(ctx, s.preferredSupplierId)?.id ?? s.preferredSupplierId);
      pushOf(supplierContactId, [
        {
          locationId: null,
          warehouseId: s.warehouseId,
          warehouseName: s.warehouseName,
          onHandQty: onHand,
          incomingQty: incoming,
          reorderPointQty: point,
          safetyStockQty: s.safetyStockQty,
          minOrderQty: s.minOrderQty,
          levelQty: level,
          maxQty: null,
          orderMultiple: multiple,
          suggestedQty: qty,
          supplierContactId,
        },
      ]);
    }
    if (hasRest) {
      const onHand = itemOnHand(ctx, item.id) - ownStock;
      const max = ip?.max_qty ?? null;
      const qty = reorderQuantity({ available: onHand + shared, point: itemPoint, max, multiple, toMax });
      points.push({ locationId: null, warehouseId: null, warehouseName: null, onHandQty: onHand, incomingQty: shared, reorderPointQty: itemPoint, safetyStockQty: null, minOrderQty: null, maxQty: max, orderMultiple: multiple });
      if (qty > 0) pushOf(supplier, [{ ...plain, locationId: null, onHandQty: onHand, incomingQty: shared, reorderPointQty: itemPoint, levelQty: itemPoint, maxQty: max, orderMultiple: multiple, suggestedQty: qty }]);
    }
  }
  return { lines: out, points, perOrder, ownWarehouses, passedOver };
}

export interface ReorderListInput {
  supplierContactId?: string;
  includeDismissed?: boolean;
}

/** ek-need-list: the reorder list grouped by supplier (`suppliers`), the lines without one apart. */
export function reorderList(ctx: WorkspaceContext, input: ReorderListInput = {}): Result {
  const all = reorderLines(ctx).filter((l) => input.includeDismissed === true || !l.dismissed);
  const lines = typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 ? all.filter((l) => l.supplierContactId === input.supplierContactId) : all;
  const groups = new Map<string, ReorderLine[]>();
  const unassigned: ReorderLine[] = [];
  for (const l of lines) {
    if (l.supplierContactId === null) unassigned.push(l);
    else groups.set(l.supplierContactId, [...(groups.get(l.supplierContactId) ?? []), l]);
  }
  const suppliers = [...groups].map(([supplierContactId, ls]) => {
    const name = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, supplierContactId) as { name: string } | undefined;
    const unpricedLines = ls.filter((l) => l.lineValueRappen === null).length;
    const byCurrency = new Map<string, number>();
    for (const l of ls) if (l.currency !== null && l.lineValueRappen !== null) byCurrency.set(l.currency, (byCurrency.get(l.currency) ?? 0) + l.lineValueRappen);
    const totals = [...byCurrency].map(([currency, totalRappen]) => ({ currency, totalRappen })).sort((a, b) => a.currency.localeCompare(b.currency));
    return {
      supplierContactId,
      supplierName: name?.name ?? null,
      lines: ls,
      // One total per currency. `estimatedTotalRappen` is the total of a group in ONE currency and null in a mixed one.
      totals,
      // The totals hold the priced lines; `unpricedLines` says how many are not in them.
      unpricedLines,
      estimatedTotalRappen: totals.length === 1 && unpricedLines === 0 ? (totals[0]?.totalRappen ?? null) : null,
      currency: totals.length === 1 ? (totals[0]?.currency ?? null) : null,
    };
  });
  suppliers.sort((a, b) => (a.supplierName ?? '').localeCompare(b.supplierName ?? '', 'de-CH'));
  return ok({ suppliers, unassigned, count: lines.length });
}

/** The count Pendenzen shows under `purchasing.reorder_notify` (dismissed lines are not counted). */
export function reorderDueCount(ctx: WorkspaceContext): number {
  return reorderLines(ctx).filter((l) => !l.dismissed).length;
}

// --- po_draft_from_candidates ------------------------------------------------------------------------

export interface DraftFromCandidatesInput {
  /** One supplier's group ("Bestellung anlegen" on that group); absent: every supplier's group. */
  supplierContactId?: string;
  /** Only these items; absent: every line of the chosen group(s). */
  itemIds?: string[];
  /** Override needs per item (whole MAIN units), as the person corrected them; a carton supplier still gets whole cartons. */
  quantities?: Record<string, number>;
  idempotencyKey?: string;
}

/**
 * Draft one PO per (supplier, currency) from the given reorder lines, and one of its own for each warehouse that plans by
 * itself: an order names one receiving place, and what it brings counts there (US-D00.45). Inside the caller's transaction.
 */
function draftGroups(ctx: WorkspaceContext, lines: ReorderLine[], key: string | undefined, quantities: Record<string, number>, day: string = bookToday(ctx)): Result {
  const groups = new Map<string, ReorderLine[]>();
  for (const l of lines) {
    if (l.supplierContactId === null) continue;
    const g = `${l.supplierContactId}|${l.currency ?? 'CHF'}|${l.warehouseId ?? ''}`;
    groups.set(g, [...(groups.get(g) ?? []), l]);
  }
  if (groups.size === 0) return err('nothing_to_reorder', {});
  // `quantities` names an item, so it cannot say which of two drafts it means.
  for (const itemId of Object.keys(quantities)) {
    if ([...groups.values()].filter((ls) => ls.some((l) => l.itemId === itemId)).length > 1) return err('invalid_input', { field: 'quantities', itemId, reason: 'several_orders' });
  }
  const made: { poId: string; supplierContactId: string; currency: string; lineCount: number; lines: Record<string, unknown>[] }[] = [];
  let index = 0;
  for (const [g, ls] of groups) {
    const [supplier, currency, warehouseId] = g.split('|') as [string, string, string];
    const locationId = warehouseId === '' ? null : warehouseReceivingLocation(ctx, warehouseId);
    // One line per item: two places of one item with one supplier are one order line.
    const perItem = new Map<string, number>();
    for (const l of ls) perItem.set(l.itemId, (perItem.get(l.itemId) ?? 0) + l.suggestedQty);
    const wanted = [...perItem].map(([itemId, qty]) => ({ itemId, qty: quantities[itemId] ?? qty }));
    if (wanted.some((l) => typeof l.qty !== 'number' || !Number.isInteger(l.qty) || l.qty <= 0)) {
      return err('invalid_qty', { supplierContactId: supplier });
    }
    const asked = wanted.map((w) => offerForNeed(ctx, { supplierContactId: supplier, itemId: w.itemId, needMilli: w.qty * 1000, at: day, wholeMain: true })?.need);
    const poLines: PoLineInput[] = wanted.map((w, i) => ({ itemId: w.itemId, ...asked[i]?.line }));
    const subKey = key ? `${key}:po:${index}` : undefined;
    index += 1;
    const res = ctx.store.innerWrite('po_draft_from_candidates', () =>
      poUpsert(ctx, {
        supplierContactId: supplier,
        currency,
        lines: poLines,
        ...(locationId === null ? {} : { locationId }),
        note: 'Nachbestellung',
        sourceDocumentType: 'reorder',
        sourceDocumentId: `${supplier}:${day}`,
        ...(subKey ? { idempotencyKey: subKey } : {}),
      }),
    );
    if (!res.ok) return res;
    made.push({ poId: (res as unknown as { poId: string }).poId, supplierContactId: supplier, currency, lineCount: poLines.length, lines: wanted.map((w, i) => ({ itemId: w.itemId, ...orderedOf(asked[i]) })) });
  }
  return ok({
    purchaseOrders: made,
    // ek-agent-events: `reorder.drafted` keys on the first draft of the call.
    reorderDraftedPoId: made[0]?.poId ?? null,
  });
}

export function poDraftFromCandidates(ctx: WorkspaceContext, input: DraftFromCandidatesInput): Result {
  const run = (): Result => {
    const day = bookToday(ctx); // ONE book day for the candidates and the drafts (critic EBD-3 sweep)
    let lines = reorderLines(ctx, day).filter((l) => !l.dismissed);
    if (typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0) {
      lines = lines.filter((l) => l.supplierContactId === input.supplierContactId);
    }
    if (Array.isArray(input.itemIds) && input.itemIds.length > 0) {
      const wanted = new Set(input.itemIds);
      lines = lines.filter((l) => wanted.has(l.itemId));
    }
    return draftGroups(ctx, lines, input.idempotencyKey, input.quantities ?? {}, day);
  };
  return runTx(ctx, 'po_draft_from_candidates', input.idempotencyKey, run);
}

// --- reorder_policy_set ------------------------------------------------------------------------------

export interface ReorderPolicyInput {
  itemId?: string;
  locationId?: string | null;
  reorderPointQty?: number | null;
  maxQty?: number | null;
  orderMultiple?: number | null;
  buyOnOrder?: boolean;
  /** ek-need-list dismiss: hide the item from the list until this ISO date; null shows it again. */
  dismissedUntil?: string | null;
  idempotencyKey?: string;
}

function optionalQty(v: unknown): number | null | 'bad' {
  if (v === undefined || v === null) return null;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 'bad';
}

export function reorderPolicySet(ctx: WorkspaceContext, input: ReorderPolicyInput): Result {
  const run = (): Result => {
    const itemId = input.itemId;
    if (typeof itemId !== 'string' || itemId.length === 0) return err('invalid_input', { field: 'itemId' });
    const item = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId);
    if (item === undefined) return err('not_found', { itemId });
    const locationId = typeof input.locationId === 'string' ? input.locationId : '';
    if (locationId !== '') {
      const loc = ctx.store.db.prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, locationId);
      if (loc === undefined) return err('not_found', { locationId });
    }
    const existing = ctx.store.db
      .prepare('SELECT * FROM reorder_policy WHERE workspace_id = ? AND item_id = ? AND location_id = ?')
      .get(ctx.workspaceId, itemId, locationId) as PolicyRow | undefined;
    const pick = (field: 'reorderPointQty' | 'maxQty' | 'orderMultiple', current: number | null | undefined): number | null | 'bad' =>
      input[field] === undefined ? current ?? null : optionalQty(input[field]);
    const point = pick('reorderPointQty', existing?.reorder_point_qty);
    const max = pick('maxQty', existing?.max_qty);
    const multiple = pick('orderMultiple', existing?.order_multiple);
    if (point === 'bad' || max === 'bad' || multiple === 'bad') return err('invalid_qty', { itemId });
    if (multiple !== null && multiple < 1) return err('invalid_qty', { itemId, orderMultiple: multiple });
    if (locationId !== '' && point === null && max === null) {
      // a location row without a point says nothing; refused so the list never reads an empty policy
      return err('invalid_input', { field: 'reorderPointQty' });
    }
    if (max !== null && point !== null && max < point) return err('max_below_point', { itemId, maxQty: max, reorderPointQty: point });
    const dismissed = input.dismissedUntil === undefined ? existing?.dismissed_until ?? null : input.dismissedUntil;
    if (dismissed !== null && (typeof dismissed !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dismissed))) {
      return err('invalid_input', { field: 'dismissedUntil' });
    }
    const buy = input.buyOnOrder === undefined ? existing?.buy_on_order ?? 0 : input.buyOnOrder ? 1 : 0;
    ctx.store.db
      .prepare(
        `INSERT INTO reorder_policy (workspace_id, item_id, location_id, reorder_point_qty, max_qty, order_multiple, buy_on_order, dismissed_until, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, item_id, location_id) DO UPDATE SET
           reorder_point_qty = excluded.reorder_point_qty, max_qty = excluded.max_qty, order_multiple = excluded.order_multiple,
           buy_on_order = excluded.buy_on_order, dismissed_until = excluded.dismissed_until, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(ctx.workspaceId, itemId, locationId, point, max, multiple, buy, dismissed, ctx.clock.now(), ctx.actor ?? null);
    return ok({
      policy: { itemId, locationId: locationId === '' ? null : locationId, reorderPointQty: point, maxQty: max, orderMultiple: multiple, buyOnOrder: buy === 1, dismissedUntil: dismissed },
    });
  };
  return runTx(ctx, 'reorder_policy_set', input.idempotencyKey, run);
}

export function reorderPolicyList(ctx: WorkspaceContext, input: { itemId?: string } = {}): Result {
  const rows = policies(ctx).filter((p) => input.itemId === undefined || p.item_id === input.itemId);
  return ok({
    policies: rows.map((p) => ({
      itemId: p.item_id,
      locationId: p.location_id === '' ? null : p.location_id,
      reorderPointQty: p.reorder_point_qty,
      maxQty: p.max_qty,
      orderMultiple: p.order_multiple,
      buyOnOrder: p.buy_on_order === 1,
      dismissedUntil: p.dismissed_until,
    })),
  });
}

// --- procurement_run_due (the scheduler step: ek-need-auto, ek-use-backorder, ek-need-mto) -------------

interface OpenSoLine {
  id: string;
  sales_order_id: string;
  number: string;
  item_id: string;
  description: string | null;
  qty: number;
  delivered_qty: number;
  backorder_qty: number;
  unit_price_rappen: number;
  unit_num: number | null;
  unit_den: number | null;
}

/**
 * ek-use-backorder / ek-need-mto: the shortage of every open, confirmed sales-order line, in thousandths of the item's
 * MAIN unit (2 boxes of 6 are 12 pieces, by the line's own stamp).
 * Stock-tracked lines are covered oldest order first by what is on hand plus already on order; what is left
 * is the line's shortage. A make-to-order item (`purchasing.buy_on_order` on and the item marked) is short by
 * its whole outstanding quantity: it is bought for this order, never taken from stock.
 */
export function salesOrderShortages(ctx: WorkspaceContext): { line: OpenSoLine; shortMilli: number; mto: boolean }[] {
  const mtoOn = getSetting<boolean>(ctx, 'purchasing.buy_on_order') === true;
  const mtoItems = new Set(policies(ctx).filter((p) => p.location_id === '' && p.buy_on_order === 1).map((p) => p.item_id));
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id, l.sales_order_id, o.number, l.item_id, l.description, l.qty, l.delivered_qty, l.backorder_qty, l.unit_price_rappen, l.unit_num, l.unit_den
         FROM so_line l
         JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
         JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE l.workspace_id = ? AND o.status IN ('confirmed', 'partially_delivered') AND l.qty > l.delivered_qty
          AND (i.track_stock = 1 OR l.item_id IN (SELECT item_id FROM reorder_policy WHERE workspace_id = ? AND location_id = '' AND buy_on_order = 1))
        ORDER BY o.created_at, o.id, l.sort`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as OpenSoLine[];
  const cover = new Map<string, number>();
  const direct = openDropshipMilli(ctx);
  const out: { line: OpenSoLine; shortMilli: number; mto: boolean }[] = [];
  for (const line of rows) {
    const open = line.qty - line.delivered_qty;
    // What its OWN direct delivery still brings is on its way to this customer: not short, and never bought twice.
    const toCover = Math.max(0, open - (direct.get(line.id) ?? 0));
    if (toCover === 0) continue;
    // A stamp that leaves a fraction of the main unit needs the next whole one.
    const outstanding = stampedStockMilli(line, toCover) ?? Math.ceil((toCover * (line.unit_num ?? 1)) / (line.unit_den ?? 1));
    if (mtoOn && mtoItems.has(line.item_id)) {
      out.push({ line, shortMilli: outstanding, mto: true });
      continue;
    }
    if (!cover.has(line.item_id)) cover.set(line.item_id, (itemOnHand(ctx, line.item_id) + incomingQty(ctx, line.item_id)) * 1000);
    const left = cover.get(line.item_id) as number;
    const used = Math.min(left, outstanding);
    cover.set(line.item_id, left - used);
    const short = Math.max(outstanding - used, line.backorder_qty > open ? outstanding : 0);
    if (short > 0) out.push({ line, shortMilli: short, mto: false });
  }
  return out;
}

export interface RunDueInput {
  idempotencyKey?: string;
}

/**
 * The scheduler's Einkauf step (one call per tick per workspace, as the owner seat). Under
 * `purchasing.reorder_auto = draft` it drafts the reorder list, once per supplier and day
 * (`reorder_auto_run`), never sending anything. Under `purchasing.backorder_requisition` (and for a
 * make-to-order item under `purchasing.buy_on_order`) it raises one DRAFT requisition per short sales-order
 * line, once per line (`requisition_source_once`). With every key at its default it does nothing and writes
 * nothing. Self-keyed: a re-run on the same day writes nothing new.
 */
export function procurementRunDue(ctx: WorkspaceContext, _input: RunDueInput = {}): Result {
  const day = bookToday(ctx);
  const drafted: string[] = [];
  const raised: string[] = [];
  if (getSetting<string>(ctx, 'purchasing.reorder_auto') === 'draft') {
    const lines = reorderLines(ctx, day).filter((l) => !l.dismissed && l.supplierContactId !== null);
    const bySupplier = new Map<string, ReorderLine[]>();
    for (const l of lines) bySupplier.set(l.supplierContactId as string, [...(bySupplier.get(l.supplierContactId as string) ?? []), l]);
    for (const [supplier, ls] of bySupplier) {
      const runKey = `reorder:${supplier}:${day}`;
      const seen = ctx.store.db.prepare('SELECT 1 AS one FROM reorder_auto_run WHERE workspace_id = ? AND run_key = ?').get(ctx.workspaceId, runKey);
      if (seen !== undefined) continue;
      const res = runTx(ctx, 'procurement_run_due', undefined, () => {
        const r = draftGroups(ctx, ls, `auto:${runKey}`, {}, day);
        if (!r.ok) return r;
        const poId = (r as unknown as { reorderDraftedPoId: string | null }).reorderDraftedPoId;
        ctx.store.db
          .prepare('INSERT INTO reorder_auto_run (workspace_id, run_key, po_id, created_at) VALUES (?, ?, ?, ?)')
          .run(ctx.workspaceId, runKey, poId, ctx.clock.now());
        return r;
      });
      if (res.ok) drafted.push(...((res as unknown as { purchaseOrders: { poId: string }[] }).purchaseOrders.map((p) => p.poId)));
    }
  }
  const backorders = getSetting<boolean>(ctx, 'purchasing.backorder_requisition') === true;
  const mto = getSetting<boolean>(ctx, 'purchasing.buy_on_order') === true;
  if (backorders || mto) {
    for (const s of salesOrderShortages(ctx)) {
      if (!s.mto && !backorders) continue;
      const supplier = preferredSupplierFor(ctx, s.line.item_id);
      // No cost and no currency: the request takes both from the supplier's offer, else the item's cost, else says it has none.
      const res = ctx.store.innerWrite('procurement_run_due', () => requisitionUpsert(ctx, {
        neededBy: day,
        urgency: 'high',
        description: `Rückstand Auftrag ${s.line.number}`,
        lines: [
          {
            itemId: s.line.item_id,
            description: s.line.description ?? s.line.number,
            qtyMilli: s.shortMilli,
            ...(supplier !== null ? { preferredSupplierId: supplier } : {}),
          },
        ],
        sourceSalesOrderLineId: s.line.id,
        idempotencyKey: `backorder:${s.line.id}`,
      }));
      if (res.ok && (res as unknown as { existing?: boolean }).existing !== true) {
        raised.push((res as unknown as { requisition: { id: string } }).requisition.id);
      }
    }
  }
  return ok({ draftedPoIds: drafted, raisedRequisitionIds: raised, reorderDraftedPoId: drafted[0] ?? null });
}
