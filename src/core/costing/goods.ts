/**
 * J02 US-J02.9 (row stock-job): the goods component of the project reader (`./components.ts`), a pure read.
 *
 * COST: what J03 gives exactly the issues that name the project (`goodsIssuedCost`), by the method in force on the
 * slice's last day. Nothing is recomputed here, and units J03 knows no cost for are named, never guessed.
 *
 * ONE PURCHASE IS ONE COST: a bill or a received order line that names the project already counts in full. Once goods of
 * that item were taken from the store for the same project, the movement carries their cost, so the purchase of that
 * quantity is taken off again (`GoodsCoverRow`), oldest purchase first.
 *  - PRICE: the one the bill (or, before a bill, the order line) was written with, at the bill's rate. What a supplier
 *    credit or a Skonto was for is not guessed: it lowers what the bill counts and stays there. A purchase whose goods were
 *    all taken therefore stands below zero by exactly the reduction, and the job's cost is what it paid.
 *  - QUANTITY: what was bought, less what went back to the supplier (`supplier_return_line`, sent or later, not reversed)
 *    and was not delivered again. Goods sent back without a supplier return leave no trace here and are not assumed.
 */
import type { WorkspaceContext } from '../context.js';
import { goodsIssuedCost } from '../inventory/valuationPolicy.js';
import { ON_PROJECTS_SETTING } from '../inventory/projectGoods.js';
import { getSetting } from '../settings/settings.js';
import { purchaseOf } from './orderBills.js';
import type { CountedBill } from './orderBills.js';

/** Goods one movement took for the project, less what came back of them. */
export interface GoodsRow {
  movementId: string;
  itemId: string;
  itemName: string;
  day: string;
  phaseId: string | null;
  locationId: string;
  qty: number;
  /** Units J03 knows a cost for; the rest stands in `goodsWithoutCost`. */
  costedQty: number;
  costMinor: number;
}

/** A purchase of the project, for the part of it that came to the job out of the store. */
export interface GoodsCoverRow {
  sourceKind: 'vendor_bill' | 'po_line';
  sourceId: string;
  itemId: string;
  itemName: string;
  day: string;
  qty: number;
  /** The price of that quantity as it was bought, as a positive figure. */
  coveredMinor: number;
}

/** The most of an item that was ever out for the project at once. */
export interface MostOut {
  itemName: string;
  qty: number;
}

/** A purchase the reader counted for the project: `qty` stock units of the item at `minor`. */
export interface CountedPurchase {
  sourceKind: 'vendor_bill' | 'po_line';
  sourceId: string;
  itemId: string;
  day: string;
  qty: number;
  minor: number;
  /** The order line it was ordered on, where the book knows it: what went back to the supplier is known by it. */
  poLineId: string | null;
}

/** Whether the project answers anything about goods at all. */
export function goodsShownFor(ctx: WorkspaceContext, projectId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 FROM stock_movement WHERE workspace_id = ? AND project_id = ? LIMIT 1').get(ctx.workspaceId, projectId) !== undefined ||
    getSetting<string>(ctx, ON_PROJECTS_SETTING) === 'on'
  );
}

/** The goods taken for the project by `day`, and per item the most that was ever out at once. */
export function projectGoods(ctx: WorkspaceContext, projectId: string, day: string): { goods: GoodsRow[]; mostOut: Map<string, MostOut> } {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.id, m.item_id, i.name AS item_name, m.qty, m.moved_at, m.phase_id, m.location_id
         FROM stock_movement m JOIN item i ON i.id = m.item_id AND i.workspace_id = m.workspace_id
        WHERE m.workspace_id = ? AND m.project_id = ? AND m.moved_at <= ?
        ORDER BY m.moved_at, m.created_at, m.id`,
    )
    .all(ctx.workspaceId, projectId, day) as {
    id: string; item_id: string; item_name: string; qty: number; moved_at: string; phase_id: string | null; location_id: string;
  }[];
  const out = new Map<string, number>();
  const mostOut = new Map<string, MostOut>();
  const costs = new Map<string, ReturnType<typeof goodsIssuedCost>>();
  const goods: GoodsRow[] = [];
  for (const r of rows) {
    const now = (out.get(r.item_id) ?? 0) - r.qty;
    out.set(r.item_id, now);
    mostOut.set(r.item_id, { itemName: r.item_name, qty: Math.max(mostOut.get(r.item_id)?.qty ?? 0, now) });
    if (r.qty >= 0) continue;
    let ofItem = costs.get(r.item_id);
    if (ofItem === undefined) costs.set(r.item_id, (ofItem = goodsIssuedCost(ctx, r.item_id, day)));
    const cost = ofItem.get(r.id);
    // All of it came back: as if it had never left.
    if (cost === undefined) continue;
    goods.push({ movementId: r.id, itemId: r.item_id, itemName: r.item_name, day: r.moved_at, phaseId: r.phase_id, locationId: r.location_id, ...cost });
  }
  return { goods, mostOut };
}

/**
 * Of `bought` stock units of an order line, those still there to take: less what went back to the supplier by `day`. A
 * delivery beyond what is billed replaces returned goods, so it makes good for them; a return before the bill is off the
 * received quantity already, so the bill never held those pieces.
 */
function notSentBack(ctx: WorkspaceContext, poLineId: string, bought: number, day: string): number {
  const back = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.qty), 0) AS qty, COALESCE(SUM(l.reopened_qty), 0) AS reopened
         FROM supplier_return_line l JOIN supplier_return r ON r.workspace_id = l.workspace_id AND r.id = l.return_id
        WHERE l.workspace_id = ? AND COALESCE(l.po_line_id, (SELECT g.po_line_id FROM goods_receipt_doc_line g WHERE g.workspace_id = l.workspace_id AND g.id = l.gr_line_id)) = ?
          AND r.status IN ('sent', 'credited', 'closed') AND r.return_date <= ?`,
    )
    .get(ctx.workspaceId, poLineId, day) as { qty: number; reopened: number };
  if (back.qty === 0) return bought;
  // The trail of receipts: a return that opened the order again stands in it with a minus, the others do not.
  const line = ctx.store.db
    .prepare(
      `SELECT COALESCE(p.purchase_factor, 1) AS factor,
              (SELECT COALESCE(SUM(t.qty), 0) FROM goods_receipt_line t JOIN goods_receipt g ON g.workspace_id = t.workspace_id AND g.id = t.receipt_id
                WHERE t.workspace_id = p.workspace_id AND t.po_line_id = p.id AND t.stock_movement_id IS NOT NULL AND substr(g.received_at, 1, 10) <= ?) AS stored
         FROM po_line p WHERE p.workspace_id = ? AND p.id = ?`,
    )
    .get(day, ctx.workspaceId, poLineId) as { factor: number; stored: number };
  const delivered = (line.stored + back.reopened) * line.factor;
  return Math.max(0, bought - Math.max(0, back.qty * line.factor - Math.max(0, delivered - bought)));
}

/** What of the counted purchases came to the job out of the store by `day`: up to `mostOut` units per item, oldest first. */
export function coveredPurchases(
  ctx: WorkspaceContext,
  projectId: string,
  bills: readonly CountedBill[],
  accrued: readonly CountedPurchase[],
  mostOut: ReadonlyMap<string, MostOut>,
  day: string,
): GoodsCoverRow[] {
  if (mostOut.size === 0) return [];
  const billed = bills.flatMap((b) => purchaseOf(ctx, b, projectId).goods.map((g): CountedPurchase => ({ sourceKind: 'vendor_bill', sourceId: b.id, day: b.bill_date, ...g })));
  const purchases = [...billed, ...accrued].filter((p) => mostOut.has(p.itemId)).sort((a, b) =>
    a.day !== b.day ? (a.day < b.day ? -1 : 1) : a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0,
  );
  const bought = new Map<string, number>();
  for (const p of purchases) if (p.poLineId !== null) bought.set(p.poLineId, (bought.get(p.poLineId) ?? 0) + p.qty);
  const lineLeft = new Map([...bought].map(([id, qty]) => [id, notSentBack(ctx, id, qty, day)]));
  const left = new Map([...mostOut].map(([itemId, most]) => [itemId, most.qty]));
  const out: GoodsCoverRow[] = [];
  for (const p of purchases) {
    const qty = Math.min(left.get(p.itemId) as number, p.qty, p.poLineId === null ? p.qty : (lineLeft.get(p.poLineId) as number));
    if (qty <= 0) continue;
    left.set(p.itemId, (left.get(p.itemId) as number) - qty);
    if (p.poLineId !== null) lineLeft.set(p.poLineId, (lineLeft.get(p.poLineId) as number) - qty);
    out.push({
      sourceKind: p.sourceKind, sourceId: p.sourceId, itemId: p.itemId, itemName: (mostOut.get(p.itemId) as MostOut).itemName, day: p.day, qty,
      coveredMinor: Math.round((p.minor * qty) / p.qty),
    });
  }
  return out;
}

/** The goods J03 knows no cost for, by name: they count nothing until their receipt has one. */
export function goodsWithoutCost(goods: readonly GoodsRow[]): { movementId: string; itemId: string; itemName: string; qty: number }[] {
  return goods.filter((g) => g.costedQty < g.qty).map((g) => ({ movementId: g.movementId, itemId: g.itemId, itemName: g.itemName, qty: g.qty - g.costedQty }));
}
