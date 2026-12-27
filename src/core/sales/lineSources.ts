/**
 * D311: WHAT A DRAFT LINE BILLS, as every read of one document answers it (`lines[n].source`): the kind, the source's id
 * and number, and what of it is still open. A capability that links its own rows to a line answers for them through its
 * hook (`DraftLineHook.sources`, `draftLineHooks.ts`); an order line a sales order invoice billed is answered here until
 * its hook does. Reads only, §H-TENANT.
 */
import type { WorkspaceContext } from '../context.js';
import { draftLineSources, type DraftLineSource } from './draftLineHooks.js';
import { billableCeiling, captureLinks, committedQty, invoicingPolicy } from './orderInvoiceLink.js';

export function lineSources(ctx: WorkspaceContext, documentId: string): DraftLineSource[] {
  const answered = draftLineSources(ctx, documentId);
  const named = new Set(answered.map((s) => s.lineId));
  const policy = invoicingPolicy(ctx);
  for (const link of captureLinks(ctx, documentId)) {
    if (named.has(link.lineId)) continue;
    const row = ctx.store.db
      .prepare(
        `SELECT o.id, o.number, l.qty, l.delivered_qty FROM so_line l
           JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
          WHERE l.workspace_id = ? AND l.id = ?`,
      )
      .get(ctx.workspaceId, link.soLineId) as { id: string; number: string | null; qty: number; delivered_qty: number } | undefined;
    if (row === undefined) continue;
    named.add(link.lineId);
    // Open for THIS line: what may be billed minus what every other live document has taken.
    answered.push({ lineId: link.lineId, kind: 'order', id: row.id, number: row.number, openMilli: Math.max(0, billableCeiling(policy, row) - committedQty(ctx, link.soLineId, documentId)) });
  }
  return answered;
}
