/**
 * A10 US-A10.33 for D03: a saved set of lines appended to a DRAFT sales order. An order keeps its lines in `so_line`, so
 * `document_edit` does not reach it, and `sales_order_update` rewrites every line it is sent. This only adds: the lines
 * that stand there keep their id, their stamps and the quote position they came from.
 *
 * The rows are judged and priced by `lineSets.ts` and written by the one order line writer (`insertSoLine`). Posts nothing.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { insertSoLine } from './lineWriter.js';
import { NO_TRACE, TRACE, newTrace } from './priceTrace.js';
import { stampSoLines } from './lineStamp.js';
import { forOrderLine } from './orderDiscount.js';
import { lockedWrite, savedLines, type SavedRow } from './lineSets.js';
import { askedNow, orderView, readLines, readOrder, today } from './salesOrders.js';

/** `sales_order_add_line_set`. */
export function addLineSetToOrder(ctx: WorkspaceContext, input: { salesOrderId?: unknown; lineSetId?: unknown; prices?: unknown; withoutTexts?: unknown; idempotencyKey?: unknown }): Result {
  if (input.withoutTexts !== undefined && typeof input.withoutTexts !== 'boolean') return err('invalid_input', { field: 'withoutTexts' });
  return lockedWrite(ctx, 'sales_order_add_line_set', input.idempotencyKey, () => {
    const order = readOrder(ctx, input.salesOrderId);
    if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
    if (order.status !== 'draft') return err('invalid_transition', { from: order.status, to: 'updated', salesOrderId: order.id, reason: 'a set is added to a draft' });
    const day = today(ctx);
    const plan = savedLines(ctx, input, { store: 'sales_order', type: null, contactId: order.contact_id, currency: order.currency, supplyDate: order.supply_date ?? null, day });
    if (!plan.ok) return plan;
    const last = readLines(ctx, order.id).reduce((n, l) => Math.max(n, l.sort), 0);
    const added: string[] = [];
    const left: Record<string, unknown>[] = [];
    for (const row of plan.rows as SavedRow[]) {
      if (row.kind !== 'line') continue;
      const line = row.judged;
      const id = ctx.ids.next('soline');
      added.push(id);
      // An order line has no cost centre: it is named, never dropped in silence.
      if (row.costCenterId !== null) left.push({ what: 'cost_center', row: row.seq, costCenterId: row.costCenterId });
      insertSoLine(ctx, {
        ...line,
        id,
        salesOrderId: order.id,
        itemId: line.itemId ?? null,
        description: line.description ?? null,
        qty: line.quantityMilli as number,
        unitPriceRappen: line.unitPriceMinor as number,
        fxRate: order.fx_rate,
        taxCode: line.taxCode ?? null,
        sort: last + added.length,
        supplyDate: null,
        sourceLinePosition: null,
        supplyPeriodEnd: null,
        createdAt: ctx.clock.now(),
        ancillary: false,
        discount: forOrderLine(row.discount, line.quantityMilli as number),
        // D04.2: a price asked just now keeps how it was made. A saved price has no trace: it was not worked out for this order.
        // US-D00.37: a price asked now follows a later change of the day, a saved one stays. No line of a set came from an offer.
        priceOrigin: askedNow(line) ? 'calculated' : 'typed',
        fromOffer: false,
        [TRACE]: askedNow(line) ? newTrace(order.currency) : NO_TRACE,
      });
    }
    stampSoLines(ctx, added);
    return ok({ ...(orderView(ctx, order.id, day) as unknown as Record<string, unknown>), addedLineIds: added, lineSetId: plan.set.id, prices: plan.prices, left });
  });
}
