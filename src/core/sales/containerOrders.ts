/**
 * J02: THE CONTAINERS OF AN ORDER, PUT ON ITS DRAFT INVOICE. An order can have the crates as a line of its own. An invoice
 * that bills only goods of it lacks them, and `container_fill` then takes them from the order: at the price of the order,
 * with the link that says the order has billed them, so the next invoice of the order does not charge them again.
 *
 * Only what the order can bill now is taken, and only a line that is a plain number of pieces. Everything else is refused
 * and billed from the order itself, which knows its deliveries, discounts and charges: never beside it.
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { orderedContainers } from './containerDeposits.js';
import { billableCeiling, committedQty, invoicingPolicy, refreshOrderLines } from './orderInvoiceLink.js';
import { planSupplyDates, type PlannedLine } from './orderSupplyDates.js';
import type { SalesOrderRow, SoLineRow } from './salesOrders.js';
import { orderHoldRefusal } from './salesOrders.js';

/** One line of an order, or a part of it, as it goes onto the draft. */
export interface TakenFromOrder {
  itemId: string;
  line: Record<string, unknown>;
  planned: PlannedLine;
}

/** What of `qty` pieces of a container the orders of this invoice bill, and how many stand on no order. */
export function takeFromOrders(ctx: WorkspaceContext, doc: { id: string; currency: string }, itemId: string, qty: number): { refused: Result } | { taken: TakenFromOrder[]; rest: number } {
  if (!orderedContainers(ctx, doc.id).has(itemId)) return { taken: [], rest: qty };
  const orders = ctx.store.db
    .prepare(
      `SELECT * FROM sales_order WHERE workspace_id = ? AND id IN (SELECT l.sales_order_id FROM so_line_invoice i
         JOIN so_line l ON l.workspace_id = i.workspace_id AND l.id = i.so_line_id WHERE i.workspace_id = ? AND i.invoice_id = ?) ORDER BY rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, doc.id) as SalesOrderRow[];
  const policy = invoicingPolicy(ctx);
  const taken: TakenFromOrder[] = [];
  let rest = qty * 1000;
  for (const order of orders) {
    const lines = ctx.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort, rowid').all(ctx.workspaceId, order.id) as SoLineRow[];
    const charges = lines.some((l) => Number(l.ancillary ?? 0) === 1);
    for (const line of lines.filter((l) => l.item_id === itemId)) {
      const billed = committedQty(ctx, line.id);
      if (rest === 0 || line.qty <= billed) continue;
      const refused = (reason: string): { refused: Result } => ({ refused: err('containers_on_order', { documentId: doc.id, itemId, salesOrderId: order.id, orderNumber: order.number, soLineId: line.id, reason, hint: 'bill them with sales_order_invoice' }) });
      if (orderHoldRefusal(ctx, order) !== null) return refused('the order is on hold');
      if (order.currency !== doc.currency) return refused('the invoice is in another currency than the order');
      if (charges || (line.discount_kind ?? null) !== null || (line.unit_num ?? 1) !== (line.unit_den ?? 1)) return refused('the order bills them with its charges, their discount or in their unit');
      const milli = Math.min(rest, line.qty - billed);
      if (billableCeiling(policy, line) - billed < milli) return refused('they are not delivered yet');
      for (const planned of planSupplyDates(ctx, [{ line, qty: milli }])) {
        taken.push({
          itemId,
          planned,
          line: {
            itemId,
            description: line.description,
            quantityMilli: planned.qty,
            unitPriceMinor: line.unit_price_rappen,
            taxCode: line.tax_code ?? 'none',
            ...(planned.supplyDate === null ? {} : { supplyDate: planned.supplyDate }),
            ...(planned.supplyPeriodEnd === null ? {} : { supplyPeriodEnd: planned.supplyPeriodEnd }),
          },
        });
      }
      rest -= milli;
    }
  }
  return { taken, rest: rest / 1000 };
}

/** The links of the lines that were taken: the order has billed them. In the transaction that wrote the lines. */
export function linkTaken(ctx: WorkspaceContext, documentId: string, taken: readonly (TakenFromOrder & { lineId: string })[]): void {
  const put = ctx.store.db.prepare(
    `INSERT INTO so_line_invoice (id, workspace_id, so_line_id, invoice_id, invoice_line_id, qty, idempotency_key, created_at, deliveries, net_minor)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`,
  );
  for (const t of taken) put.run(ctx.ids.next('soli'), ctx.workspaceId, t.planned.line.id, documentId, t.lineId, t.planned.qty, ctx.clock.now(), JSON.stringify(t.planned.shipped));
  refreshOrderLines(ctx, taken.map((t) => t.planned.line.id));
}
