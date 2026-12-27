/**
 * What the earlier conversions of a request line order TODAY (I00, "A cost nobody stated"), for the comparison of the next
 * one with the approval.
 *
 * A conversion writes down what it ordered, and that stands. Two things it cannot know. A part ordered before anybody
 * knew the price was written down as 0: it counts what its order says now (a price somebody entered since), else what it
 * costs at the price the request has by now. And an order that was cancelled or deleted costs nothing, unless it is billed.
 * The order of a part that was offered to several suppliers is the one that counts in that comparison. Reads only;
 * §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { RATE_ONE } from '../fx/rateMath.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { draftCountsOnceSql } from '../purchase/openOrders.js';
import { factorOf, priceOf, valueAt } from '../purchase/orderUnit.js';
import { lineMoneyOf, priceIsUnknown } from '../purchase/poLineMath.js';
import type { PoLineRow } from '../purchase/poShared.js';
import { bookToday } from '../time/day.js';

interface RequestLine {
  id: string;
  requisition_id: string;
  item_id: string | null;
  qty_milli: number;
  estimated_total_rappen: number;
  price_rappen: number | null;
  price_main_milli: number | null;
}

interface Part {
  po_id: string;
  /** The how many-th part of this item on its order, of how many. */
  nth: number;
  of: number;
  qty_milli: number;
  order_total_rappen: number | null;
  order_main_milli: number | null;
}

type OrderLine = PoLineRow & { purchase_factor: number | null; currency: string };

export interface OrderedBefore {
  rappen: number;
  /** In thousandths of the main unit, null when a part does not say. */
  mainMilli: number | null;
  /** A part was written down as 0, so the estimate of the whole line is no measure of what was ordered. */
  late: boolean;
  /** Why the amount is not known: a part is in another currency and there is no rate. */
  refused: Result | null;
}

function partsOf(ctx: WorkspaceContext, line: RequestLine): Part[] {
  return ctx.store.db
    .prepare(
      `SELECT po_id, nth, parts AS "of", qty_milli, order_total_rappen, order_main_milli FROM (
         SELECT c.requisition_line_id AS line_id, v.purchase_order_id AS po_id, c.qty_milli, c.order_total_rappen, c.order_main_milli, c.rowid AS seq,
                ROW_NUMBER() OVER (PARTITION BY c.conversion_id, l.item_id ORDER BY c.rowid) AS nth,
                COUNT(*) OVER (PARTITION BY c.conversion_id, l.item_id) AS parts
           FROM requisition_conversion_line c
           JOIN requisition_conversion v ON v.workspace_id = c.workspace_id AND v.id = c.conversion_id
           JOIN requisition_line l ON l.workspace_id = c.workspace_id AND l.id = c.requisition_line_id
          WHERE c.workspace_id = ? AND v.requisition_id = ?)
        WHERE line_id = ? ORDER BY seq`,
    )
    .all(ctx.workspaceId, line.requisition_id, line.id) as Part[];
}

/**
 * The orders that stand for the one a conversion made: itself, or what a comparison with other suppliers left of it. A
 * cancelled order stands while a bill of it is counted (`billed_qty`); voiding the bill ends that.
 */
function standing(ctx: WorkspaceContext, poId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT po.id AS id FROM purchase_order po
        WHERE po.workspace_id = ? AND ${draftCountsOnceSql('po')}
          AND (po.status <> 'cancelled' OR EXISTS (SELECT 1 FROM po_line b WHERE b.workspace_id = po.workspace_id AND b.po_id = po.id AND b.billed_qty > 0))
          AND (po.id = ? OR EXISTS (
                SELECT 1 FROM po_rfq_member a JOIN po_rfq_member b ON b.workspace_id = a.workspace_id AND b.group_id = a.group_id
                 WHERE a.workspace_id = po.workspace_id AND a.po_id = ? AND b.po_id = po.id))
        ORDER BY po.created_at, po.id`,
    )
    .all(ctx.workspaceId, poId, poId) as { id: string }[];
  return rows.map((r) => r.id);
}

/** A priced order line in the currency of the request, through the base currency. The refusal without a rate for the day. */
function inCurrency(ctx: WorkspaceContext, currency: string, own: OrderLine): number | Result {
  const money = lineMoneyOf(own);
  if (own.currency === currency) return money.lineTotalRappen;
  const base = own.currency === baseCurrencyOf(ctx) ? money.lineTotalRappen : money.lineTotalBaseRappen;
  const fx = resolveFxRate(ctx, { currency, date: bookToday(ctx) });
  if (!fx.ok) return fx;
  const rate = fx.resolved.rateScaled;
  return Number((BigInt(base) * RATE_ONE * 2n + rate) / (rate * 2n));
}

/**
 * What a part written down as 0 costs now. The last part of an item takes the lines left over, so a line somebody split
 * counts whole. A refusal: a line of it is in another currency and there is no rate.
 */
function costNow(ctx: WorkspaceContext, currency: string, line: RequestLine, part: Part, orders: readonly string[]): number | Result {
  const own = ctx.store.db
    .prepare(
      `SELECT l.*, po.currency AS currency FROM po_line l
         JOIN purchase_order po ON po.workspace_id = l.workspace_id AND po.id = l.po_id
        WHERE l.workspace_id = ? AND l.item_id IS ? AND l.po_id IN (${orders.map(() => '?').join(', ')})
        ORDER BY po.created_at, po.id, l.sort, l.rowid LIMIT ? OFFSET ?`,
    )
    .all(ctx.workspaceId, line.item_id, ...orders, part.nth === part.of ? -1 : 1, part.nth - 1) as OrderLine[];
  const atRequest = (mainMilli: number | null): number =>
    mainMilli === null || line.price_rappen === null || line.price_main_milli === null ? 0 : valueAt(priceOf(line.price_rappen, line.price_main_milli), mainMilli);
  if (own.length === 0) return atRequest(part.order_main_milli);
  return own.reduce<number | Result>((sum, l) => {
    const cost = priceIsUnknown(l) ? atRequest(lineMoneyOf(l).qtyMilli * factorOf(l.purchase_factor)) : inCurrency(ctx, currency, l);
    return typeof sum !== 'number' ? sum : typeof cost !== 'number' ? cost : sum + cost;
  }, 0);
}

/** What the earlier conversions of `line` order, in `currency` (the request's). */
export function orderedBefore(ctx: WorkspaceContext, currency: string, line: RequestLine): OrderedBefore {
  const out: OrderedBefore = { rappen: 0, mainMilli: 0, late: false, refused: null };
  for (const part of partsOf(ctx, line)) {
    if (part.order_total_rappen === 0) out.late = true;
    const orders = standing(ctx, part.po_id);
    if (orders.length === 0) continue;
    // A row written before the amount was kept counts its share of the estimate.
    const kept = part.order_total_rappen ?? Math.round((line.estimated_total_rappen * part.qty_milli) / line.qty_milli);
    const cost = part.order_total_rappen === 0 ? costNow(ctx, currency, line, part, orders) : kept;
    if (typeof cost === 'number') out.rappen += cost;
    else out.refused = cost;
    out.mainMilli = out.mainMilli === null || part.order_main_milli === null ? null : out.mainMilli + part.order_main_milli;
  }
  return out;
}
