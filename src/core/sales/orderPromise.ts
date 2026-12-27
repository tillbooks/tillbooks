/**
 * D03 US-D03.38 (D349, row orders-calc): `sales_order_propose_dates`, a day that can be kept for each open line of an order.
 *
 * It asks the one stock timeline every other promise is made of (`stock/itemStock.ts`), so it says what `item_can_promise`
 * says: everything other orders were promised is taken off, late arrivals and arrivals without a day are named and never
 * counted, goods in inspection count from `stock.inspection_days` on and the line says so. The lines of one item are
 * placed one after the other in the order they are served, so two lines never count on the same goods.
 *
 * A pure read: nothing is written and nothing is reserved. `sales_order_set_dates` takes a day over.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { bookToday } from '../time/day.js';
import { getSetting } from '../settings/settings.js';
import { preferredSupplierFor, resolveSupplierPrice } from '../purchase/supplierPrices.js';
import { addDays, firstDayWith, inspectionDayOf, reservedLines, stockFacts, stockTimeline, type NotCounted, type StockFacts, type StockFlow, type TimelineDay } from '../stock/itemStock.js';
import { DATE_PROPOSAL_SETTING, HANDLING_DAYS_SETTING } from './orderDays.js';
import { readLines, readOrder } from './salesOrders.js';

export interface DateProposal {
  soLineId: string;
  itemId: string | null;
  /** The open quantity in the item's main unit; null for a line that needs no goods. */
  qty: number | null;
  /** The day to promise: the goods plus the handling days. Null when no known arrival covers the line. */
  day: string | null;
  /** The day the goods are there. */
  goodsDay: string | null;
  /** The day holds only when the goods in inspection are accepted. */
  ifInspected: boolean;
  /** Why there is no day. `direct_delivery`: the supplier delivers it himself, so our shelf says nothing about it. */
  reason: 'short' | 'direct_delivery' | null;
  missingQty: number | null;
  /** The day the goods could be here if they were ordered today, by the lead time of the preferred supplier. Never a promise. */
  ifOrderedToday: string | null;
}

/** One item: what is known about it, and what the lines placed so far take on which day. */
interface Shelf {
  facts: StockFacts;
  placed: StockFlow[];
  placedWithoutInspection: StockFlow[];
}

/**
 * The first day all of `qty` is free, and the goods taken on it. A line that finds too little takes what there is, because it
 * is served before the next one: so what the lines miss together is what is really missing.
 */
function place(days: readonly TimelineDay[], qty: number, today: string, placed: StockFlow[], soLineId: string): { goodsDay: string | null; missingQty: number | null } {
  const goodsDay = firstDayWith(days, qty, today);
  if (goodsDay !== null) {
    placed.push({ day: goodsDay, qty: -qty, soLineId });
    return { goodsDay, missingQty: null };
  }
  const part = Math.min(qty, Math.max(0, ...days.map((d) => d.free)));
  if (part > 0) placed.push({ day: firstDayWith(days, part, today) ?? today, qty: -part, soLineId });
  return { goodsDay: null, missingQty: qty - part };
}

function leadDay(ctx: WorkspaceContext, itemId: string, qty: number, today: string): string | null {
  const days = resolveSupplierPrice(ctx, { supplierContactId: preferredSupplierFor(ctx, itemId), itemId, at: today, qty })?.leadTimeDays ?? null;
  return days === null ? null : addDays(today, days);
}

export function proposeOrderDates(ctx: WorkspaceContext, input: { salesOrderId?: unknown } = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (getSetting<string>(ctx, DATE_PROPOSAL_SETTING) !== 'on') return err('setting_off', { setting: DATE_PROPOSAL_SETTING });
  const order = readOrder(ctx, typeof input.salesOrderId === 'string' ? input.salesOrderId : undefined);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status === 'cancelled') return err('invalid_transition', { from: order.status, to: 'dates_proposed', salesOrderId: order.id });

  const today = bookToday(ctx);
  const handling = getSetting<number>(ctx, HANDLING_DAYS_SETTING);
  const inspectionDay = inspectionDayOf(ctx, today);
  const open = readLines(ctx, order.id).filter((l) => l.ancillary !== 1 && l.qty > l.delivered_qty);
  /** What each line takes from OUR shelf, in main units, in the order the lines are served. */
  const fromShelf = reservedLines(ctx, null, order.id).filter((r) => r.salesOrderId === order.id);
  const shelves = new Map<string, Shelf>();
  const notCounted: (NotCounted & { itemId: string })[] = [];
  const answers = new Map<string, DateProposal>();

  for (const r of fromShelf) {
    let shelf = shelves.get(r.itemId);
    if (shelf === undefined) {
      const facts = stockFacts(ctx, r.itemId, today);
      if ('refusal' in facts) continue; // A service, or an item that keeps no stock: it needs no goods.
      shelves.set(r.itemId, (shelf = { facts, placed: [], placedWithoutInspection: [] }));
      notCounted.push(...stockTimeline(facts, { inspectionDay, skipOrderId: order.id }).notCounted.map((n) => ({ itemId: r.itemId, ...n })));
    }
    const { facts, placed, placedWithoutInspection } = shelf;
    // US-J01.21: the line counts on the goods named for it; what is named for another line of the order stays that line's.
    const asking = { skipOrderId: order.id, forLineId: r.soLineId };
    const days = stockTimeline(facts, { inspectionDay, ...asking, also: placed }).days;
    const certain = stockTimeline(facts, { inspectionDay: null, ...asking, also: placedWithoutInspection }).days;
    const { goodsDay, missingQty } = place(days, r.qty, today, placed, r.soLineId);
    const certainDay = place(certain, r.qty, today, placedWithoutInspection, r.soLineId).goodsDay;
    answers.set(r.soLineId, {
      soLineId: r.soLineId,
      itemId: r.itemId,
      qty: r.qty,
      day: goodsDay === null ? null : addDays(goodsDay, handling),
      goodsDay,
      ifInspected: goodsDay !== null && goodsDay !== certainDay,
      reason: goodsDay === null ? 'short' : null,
      missingQty,
      ifOrderedToday: missingQty === null ? null : leadDay(ctx, r.itemId, missingQty, today),
    });
  }

  const lines = open.map((l): DateProposal => {
    const known = answers.get(l.id);
    if (known !== undefined) return known;
    const none = { soLineId: l.id, itemId: l.item_id, qty: null, ifInspected: false, missingQty: null, ifOrderedToday: null };
    const stocked = l.item_id !== null && !('refusal' in stockFacts(ctx, l.item_id, today));
    if (stocked) return { ...none, day: null, goodsDay: null, reason: 'direct_delivery' };
    return { ...none, day: addDays(today, handling), goodsDay: today, reason: null };
  });
  const dayOfAll = lines.length === 0 || lines.some((l) => l.day === null) ? null : lines.reduce((last, l) => ((l.day as string) > last ? (l.day as string) : last), '');
  return ok({ salesOrderId: order.id, asOf: today, handlingDays: handling, /** The day the whole order can be promised for; null while one line has none. */ day: dayOfAll, lines, notCounted });
}
