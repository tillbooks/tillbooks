/**
 * D249 (D233 P0): the reads the OTHER writers of a receivable's VAT consult before they write.
 *
 * A LEAF: SQL only, it imports nothing from payments, sales or dunning, so A13's credit note
 * (`sales/creditNote.ts`) and A10's cancel (`sales/document.ts`) can consult it without closing an
 * import cycle through the payments barrel. The rules they serve are in
 * `docs/planning/p0-writeoff-vat-design.md` §2.4. §H-TENANT on every query: the piece, the allocation and
 * the payment are each scoped to the workspace.
 */

import type { WorkspaceContext } from '../context.js';

/**
 * The net still written off per invoice position, in the document's currency: over the live write-off
 * pieces with a position that are not fully recovered by gross, the piece's net less the net of its live
 * recovery pieces. A13's per-position credit cap counts it as taken under `payments.credit_after_write_off =
 * cap` (guard 2). Legacy write-offs (before D249) have no piece with a position and released no VAT, so they
 * never appear here.
 */
export function writtenOffNetByPosition(ctx: WorkspaceContext, invoiceId: string): Map<number, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT w.line_position AS position, w.gross_minor AS gross, w.net_minor AS net,
              COALESCE((SELECT SUM(r.gross_minor) FROM payment_vat_piece r
                          JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
                         WHERE r.workspace_id = w.workspace_id AND r.recovers_piece_id = w.id
                           AND rp.status = 'posted'), 0) AS recoveredGross,
              COALESCE((SELECT SUM(r.net_minor) FROM payment_vat_piece r
                          JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
                         WHERE r.workspace_id = w.workspace_id AND r.recovers_piece_id = w.id
                           AND rp.status = 'posted'), 0) AS recoveredNet
         FROM payment_vat_piece w
         JOIN payment p ON p.id = w.payment_id AND p.workspace_id = w.workspace_id
        WHERE w.workspace_id = ? AND w.target_kind = 'document' AND w.target_id = ?
          AND w.kind = 'write_off' AND w.line_position IS NOT NULL AND p.status = 'posted'`,
    )
    .all(ctx.workspaceId, invoiceId) as {
    position: number;
    gross: number;
    net: number;
    recoveredGross: number;
    recoveredNet: number;
  }[];
  const out = new Map<number, number>();
  for (const r of rows) {
    if (r.recoveredGross >= r.gross) continue; // fully recovered by gross (cash, exact)
    const left = r.net - r.recoveredNet;
    if (left > 0) out.set(r.position, (out.get(r.position) ?? 0) + left);
  }
  return out;
}

/** True when the invoice carries a live write-off piece with a position that is not fully recovered (guard 2, `refuse`). */
export function hasLiveWriteOff(ctx: WorkspaceContext, invoiceId: string): boolean {
  return writtenOffNetByPosition(ctx, invoiceId).size > 0;
}

/**
 * Guard 3: the live allocations of posted payments on this invoice that carry a write-off or a Skonto. A
 * cancel reverses the issue entry and with it the whole output VAT, so either reduction would be released a
 * second time. Legacy write-offs count here too: their gross on 3805 would otherwise stand beside a cancelled
 * invoice.
 */
export function liveReductionPayments(ctx: WorkspaceContext, documentId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT a.payment_id AS paymentId
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'document' AND a.target_id = ?
          AND p.status = 'posted' AND (a.writeoff_minor > 0 OR a.skonto_minor > 0)
        ORDER BY a.payment_id`,
    )
    .all(ctx.workspaceId, documentId) as { paymentId: string }[];
  return rows.map((r) => r.paymentId);
}
