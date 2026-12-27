/**
 * D03 SEAM, named for D236 Einkauf (ek-drop-deliver, I01 US-I01.25): a sales order line delivered by the supplier
 * straight to the customer (Streckengeschäft). The goods never pass through our stock, so there is no Lieferschein
 * and no D01/J02 movement: the supplier's delivery, recorded as the goods receipt of the drop-ship purchase order
 * (`procurement/receipt.ts`), raises the line's `delivered_qty` here, and D03 invoices it as any delivered line.
 *
 * One exported function, called only inside the receipt's own transaction (it opens none and keys nothing):
 *  - a positive quantity delivers, a negative one (the receipt's reversal) takes the delivery back;
 *  - D03's own ceilings hold: `delivered_qty` never exceeds `qty` (`over_delivery`) and never falls below what is
 *    invoiced (`already_invoiced`); a draft or cancelled order is `invalid_transition`;
 *  - the Leistungsdatum is the supplier's delivery day: the first delivery states the line's `supply_date` (when the
 *    line has none), a later one on another day extends `supply_period_end`, which `orderSupplyDates.ts` reads as the
 *    line's stated date or period (MWSTG Art. 26 Abs. 2 lit. c);
 *  - the order status is derived again (`applyDerivedStatus`), the one D03 rule.
 *
 * A refusal is RETURNED (the caller's transaction throws it and rolls the whole receipt back). §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { readOrder, applyDerivedStatus, lineIsStockTracked, retakeLine, retakeBacklogs } from './salesOrders.js';
import type { SoLineRow } from './salesOrders.js';
import { committedAtLeast } from './orderInvoiceLink.js';

export interface DropshipDeliveryInput {
  soLineId: string;
  /** Thousandths of the line's unit, signed: positive delivers, negative takes a delivery back. */
  qtyMilli: number;
  /** The supplier's delivery day (YYYY-MM-DD), the Leistungsdatum. */
  deliveredOn: string;
}

export function recordDropshipDelivery(ctx: WorkspaceContext, input: DropshipDeliveryInput): Result {
  const line = ctx.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.soLineId) as
    | SoLineRow
    | undefined;
  if (line === undefined) return err('invalid_reference', { soLineId: input.soLineId });
  const order = readOrder(ctx, line.sales_order_id);
  if (order === undefined) return err('invalid_reference', { salesOrderId: line.sales_order_id });
  if (order.status === 'draft' || order.status === 'cancelled') {
    return err('invalid_transition', { salesOrderId: order.id, status: order.status, reason: 'dropship_needs_confirmed_order' });
  }
  if (!Number.isInteger(input.qtyMilli) || input.qtyMilli === 0) return err('invalid_qty', { qtyMilli: input.qtyMilli });
  const delivered = line.delivered_qty + input.qtyMilli;
  if (delivered > line.qty) {
    return err('over_delivery', { soLineId: line.id, qtyMilli: line.qty, deliveredQtyMilli: line.delivered_qty, requestedMilli: input.qtyMilli });
  }
  const invoicedQty = committedAtLeast(ctx, line.id);
  if (delivered < invoicedQty) {
    return err('already_invoiced', { soLineId: line.id, invoicedQty, deliveredQty: line.delivered_qty, reverseQty: -input.qtyMilli });
  }
  ctx.store.db
    .prepare('UPDATE so_line SET delivered_qty = ?, backorder_qty = MAX(0, MIN(backorder_qty, qty - ?)) WHERE workspace_id = ? AND id = ?')
    .run(delivered, delivered, ctx.workspaceId, line.id);
  // US-D03.47: a delivery taken back leaves the line open again, so what the shelf does not cover is a backlog again. The
  // MIN above can only lower it.
  if (lineIsStockTracked(ctx, line)) {
    if (input.qtyMilli < 0) retakeLine(ctx, line.id);
    // Either way the orders behind this one see another shelf (`sales_orders.backorder_after_reserved`).
    retakeBacklogs(ctx, [line.item_id as string]);
  }
  if (input.qtyMilli > 0 && /^\d{4}-\d{2}-\d{2}$/.test(input.deliveredOn)) {
    const stated = line.supply_date ?? null;
    if (stated === null) {
      ctx.store.db.prepare('UPDATE so_line SET supply_date = ? WHERE workspace_id = ? AND id = ?').run(input.deliveredOn, ctx.workspaceId, line.id);
    } else if (input.deliveredOn > stated && (line.supply_period_end ?? stated) < input.deliveredOn) {
      ctx.store.db.prepare('UPDATE so_line SET supply_period_end = ? WHERE workspace_id = ? AND id = ?').run(input.deliveredOn, ctx.workspaceId, line.id);
    }
  }
  const status = applyDerivedStatus(ctx, order.id);
  return ok({ soLineId: line.id, salesOrderId: order.id, deliveredQtyMilli: delivered, salesOrderStatus: status });
}
