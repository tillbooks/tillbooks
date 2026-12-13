/**
 * D236 Einkauf (REQ), DEMAND AND REORDER: the "Nachbestellen" list and the drafts made from it.
 *
 * Rows: ek-need-incoming (what is already on order counts against the need), ek-need-list (one list grouped
 * by supplier, "Bestellung anlegen" per supplier, dismiss), ek-need-max (top up to a maximum in whole packs,
 * `purchasing.reorder_to_max`), ek-need-location (a point per location, `purchasing.reorder_by_location`),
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
 * Quantities are whole stock units (D01). §H-TENANT on every query; every write rides a commit-on-ok
 * transaction and an idempotency key, so a refusal writes zero rows and a retry drafts nothing twice.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { poUpsert } from '../purchase/purchaseOrders.js';
import type { PoLineInput } from '../purchase/purchaseOrders.js';
import { preferredSupplierFor, resolveSupplierPrice } from '../purchase/supplierPrices.js';
import { itemOnHand, onHandFor } from '../stock/shared.js';
import { getSetting } from '../settings/settings.js';
import { requisitionUpsert } from './requisition.js';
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
 * ek-need-incoming: the whole units already on order for `itemId` (open = ordered minus received) on every
 * draft or sent PO. A draft counts: the person (or the scheduler) already decided to order it, and a second
 * draft would double-order. An RFQ alternative counts once per group: only the group's origin draft is read.
 */
export function incomingQty(ctx: WorkspaceContext, itemId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(pl.qty - pl.received_qty), 0) AS n
         FROM po_line pl
         JOIN purchase_order po ON po.workspace_id = pl.workspace_id AND po.id = pl.po_id
        WHERE pl.workspace_id = ? AND pl.item_id = ? AND po.status IN ('draft', 'sent')
          AND NOT EXISTS (SELECT 1 FROM po_rfq_member m WHERE m.workspace_id = po.workspace_id AND m.po_id = po.id AND m.role = 'alternative')`,
    )
    .get(ctx.workspaceId, itemId) as { n: number };
  return Math.max(0, row.n);
}

export interface ReorderLine {
  itemId: string;
  itemName: string;
  sku: string | null;
  unit: string | null;
  locationId: string | null;
  onHandQty: number;
  incomingQty: number;
  reorderPointQty: number;
  maxQty: number | null;
  orderMultiple: number | null;
  suggestedQty: number;
  supplierContactId: string | null;
  unitPriceRappen: number | null;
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
 * multiple. Zero when nothing is needed. Pure.
 */
export function reorderQuantity(input: {
  available: number;
  point: number;
  max: number | null;
  multiple: number | null;
  toMax: boolean;
}): number {
  if (input.available >= input.point) return 0;
  const target = input.toMax && input.max !== null && input.max > input.point ? input.max : input.point;
  const gap = target - input.available;
  return input.toMax ? roundToMultiple(gap, input.multiple) : gap;
}

/** Every reorder line of the workspace (unfiltered), dismissed ones flagged. */
export function reorderLines(ctx: WorkspaceContext, today: string = bookToday(ctx)): ReorderLine[] {
  const byLocation = getSetting<boolean>(ctx, 'purchasing.reorder_by_location') === true;
  const toMax = getSetting<boolean>(ctx, 'purchasing.reorder_to_max') === true;
  const mto = getSetting<boolean>(ctx, 'purchasing.buy_on_order') === true;
  const pol = policies(ctx);
  const itemPolicy = new Map(pol.filter((p) => p.location_id === '').map((p) => [p.item_id, p]));
  const items = ctx.store.db
    .prepare('SELECT id, name, item_sku AS sku, unit, reorder_point_qty FROM item WHERE workspace_id = ? AND track_stock = 1 AND archived = 0 ORDER BY name, id')
    .all(ctx.workspaceId) as ItemRow[];
  const out: ReorderLine[] = [];
  for (const item of items) {
    const ip = itemPolicy.get(item.id);
    if (mto && ip?.buy_on_order === 1) continue; // ek-need-mto: bought per order, never from stock
    const dismissed = ip?.dismissed_until !== null && ip?.dismissed_until !== undefined && ip.dismissed_until >= today;
    let incoming = incomingQty(ctx, item.id);
    const supplier = preferredSupplierFor(ctx, item.id);
    const price = supplier === null ? null : resolveSupplierPrice(ctx, { supplierContactId: supplier, itemId: item.id });
    const base = {
      itemId: item.id,
      itemName: item.name,
      sku: item.sku,
      unit: item.unit,
      supplierContactId: supplier,
      unitPriceRappen: price?.priceRappen ?? null,
      currency: price?.currency ?? null,
      dismissed,
    };
    const locPolicies = byLocation ? pol.filter((p) => p.item_id === item.id && p.location_id !== '' && p.reorder_point_qty !== null) : [];
    if (locPolicies.length > 0) {
      // ek-need-location: each location with its own point; the item's incoming fills the first short ones.
      for (const lp of locPolicies) {
        const onHand = onHandFor(ctx, item.id, lp.location_id);
        const point = lp.reorder_point_qty as number;
        const useIncoming = Math.min(incoming, Math.max(0, point - onHand));
        incoming -= useIncoming;
        const qty = reorderQuantity({ available: onHand + useIncoming, point, max: lp.max_qty, multiple: lp.order_multiple, toMax });
        if (qty <= 0) continue;
        out.push({ ...base, locationId: lp.location_id, onHandQty: onHand, incomingQty: useIncoming, reorderPointQty: point, maxQty: lp.max_qty, orderMultiple: lp.order_multiple, suggestedQty: qty });
      }
      continue;
    }
    const point = item.reorder_point_qty;
    if (point === null || point <= 0) continue;
    const onHand = itemOnHand(ctx, item.id);
    const qty = reorderQuantity({ available: onHand + incoming, point, max: ip?.max_qty ?? null, multiple: ip?.order_multiple ?? null, toMax });
    if (qty <= 0) continue;
    out.push({ ...base, locationId: null, onHandQty: onHand, incomingQty: incoming, reorderPointQty: point, maxQty: ip?.max_qty ?? null, orderMultiple: ip?.order_multiple ?? null, suggestedQty: qty });
  }
  return out;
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
    return {
      supplierContactId,
      supplierName: name?.name ?? null,
      lines: ls,
      estimatedTotalRappen: ls.reduce((s, l) => s + (l.unitPriceRappen ?? 0) * l.suggestedQty, 0),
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
  /** Override quantities per item (whole units), as the person corrected them in the list. */
  quantities?: Record<string, number>;
  idempotencyKey?: string;
}

/** Draft one PO per (supplier, currency) from the given reorder lines. Inside the caller's transaction. */
function draftGroups(ctx: WorkspaceContext, lines: ReorderLine[], key: string | undefined, quantities: Record<string, number>, day: string = bookToday(ctx)): Result {
  const groups = new Map<string, ReorderLine[]>();
  for (const l of lines) {
    if (l.supplierContactId === null) continue;
    const g = `${l.supplierContactId}|${l.currency ?? 'CHF'}`;
    groups.set(g, [...(groups.get(g) ?? []), l]);
  }
  if (groups.size === 0) return err('nothing_to_reorder', {});
  const made: { poId: string; supplierContactId: string; lineCount: number }[] = [];
  let index = 0;
  for (const [g, ls] of groups) {
    const [supplier, currency] = g.split('|') as [string, string];
    // One line per item: two locations of one item are one order line (the PO has no location).
    const perItem = new Map<string, number>();
    for (const l of ls) perItem.set(l.itemId, (perItem.get(l.itemId) ?? 0) + l.suggestedQty);
    const poLines: PoLineInput[] = [...perItem].map(([itemId, qty]) => ({ itemId, qty: quantities[itemId] ?? qty }));
    if (poLines.some((l) => typeof l.qty !== 'number' || !Number.isInteger(l.qty) || l.qty <= 0)) {
      return err('invalid_qty', { supplierContactId: supplier });
    }
    const subKey = key ? `${key}:po:${index}` : undefined;
    index += 1;
    const res = ctx.store.innerWrite('po_draft_from_candidates', () =>
      poUpsert(ctx, {
        supplierContactId: supplier,
        currency,
        lines: poLines,
        note: 'Nachbestellung',
        sourceDocumentType: 'reorder',
        sourceDocumentId: `${supplier}:${day}`,
        ...(subKey ? { idempotencyKey: subKey } : {}),
      }),
    );
    if (!res.ok) return res;
    made.push({ poId: (res as unknown as { poId: string }).poId, supplierContactId: supplier, lineCount: poLines.length });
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
}

/**
 * ek-use-backorder / ek-need-mto: the shortage of every open, confirmed sales-order line, in milli-units.
 * Stock-tracked lines are covered oldest order first by what is on hand plus already on order; what is left
 * is the line's shortage. A make-to-order item (`purchasing.buy_on_order` on and the item marked) is short by
 * its whole outstanding quantity: it is bought for this order, never taken from stock.
 */
export function salesOrderShortages(ctx: WorkspaceContext): { line: OpenSoLine; shortMilli: number; mto: boolean }[] {
  const mtoOn = getSetting<boolean>(ctx, 'purchasing.buy_on_order') === true;
  const mtoItems = new Set(policies(ctx).filter((p) => p.location_id === '' && p.buy_on_order === 1).map((p) => p.item_id));
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id, l.sales_order_id, o.number, l.item_id, l.description, l.qty, l.delivered_qty, l.backorder_qty, l.unit_price_rappen
         FROM so_line l
         JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
         JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE l.workspace_id = ? AND o.status IN ('confirmed', 'partially_delivered') AND l.qty > l.delivered_qty
          AND (i.track_stock = 1 OR l.item_id IN (SELECT item_id FROM reorder_policy WHERE workspace_id = ? AND location_id = '' AND buy_on_order = 1))
        ORDER BY o.created_at, o.id, l.sort`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as OpenSoLine[];
  const cover = new Map<string, number>();
  const out: { line: OpenSoLine; shortMilli: number; mto: boolean }[] = [];
  for (const line of rows) {
    const outstanding = line.qty - line.delivered_qty;
    if (mtoOn && mtoItems.has(line.item_id)) {
      out.push({ line, shortMilli: outstanding, mto: true });
      continue;
    }
    if (!cover.has(line.item_id)) cover.set(line.item_id, (itemOnHand(ctx, line.item_id) + incomingQty(ctx, line.item_id)) * 1000);
    const left = cover.get(line.item_id) as number;
    const used = Math.min(left, outstanding);
    cover.set(line.item_id, left - used);
    const short = Math.max(outstanding - used, line.backorder_qty > outstanding ? outstanding : 0);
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
      const price = supplier === null ? null : resolveSupplierPrice(ctx, { supplierContactId: supplier, itemId: s.line.item_id });
      const res = ctx.store.innerWrite('procurement_run_due', () => requisitionUpsert(ctx, {
        neededBy: day,
        urgency: 'high',
        description: `Rückstand Auftrag ${s.line.number}`,
        lines: [
          {
            itemId: s.line.item_id,
            description: s.line.description ?? s.line.number,
            qtyMilli: s.shortMilli,
            estimatedUnitCostRappen: price?.priceRappen ?? 0,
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
