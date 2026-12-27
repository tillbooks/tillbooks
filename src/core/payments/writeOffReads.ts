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
 * J02 US-J02.10: everything still written off on an invoice, with or without a position, and the payments that did it. A
 * loss is booked on the goods first and touches no deposit line, so the positions above say nothing about a deposit; what
 * the customer never paid is this amount, and no deposit is paid back out of it.
 */
export function lossStanding(ctx: WorkspaceContext, invoiceId: string): { minor: number; paymentIds: string[] } {
  const rows = ctx.store.db
    .prepare(
      `SELECT w.payment_id AS paymentId,
              w.gross_minor - COALESCE((SELECT SUM(r.gross_minor) FROM payment_vat_piece r
                                          JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
                                         WHERE r.workspace_id = w.workspace_id AND r.recovers_piece_id = w.id
                                           AND rp.status = 'posted'), 0) AS standing
         FROM payment_vat_piece w
         JOIN payment p ON p.id = w.payment_id AND p.workspace_id = w.workspace_id
        WHERE w.workspace_id = ? AND w.target_kind = 'document' AND w.target_id = ? AND w.kind = 'write_off' AND p.status = 'posted'
        ORDER BY w.rowid`,
    )
    .all(ctx.workspaceId, invoiceId) as { paymentId: string; standing: number }[];
  const left = rows.filter((r) => r.standing > 0);
  return { minor: left.reduce((n, r) => n + r.standing, 0), paymentIds: [...new Set(left.map((r) => r.paymentId))] };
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

/** One stored part of a customer's Skonto that still counts, in the document's currency and in the currency of the books. */
export interface LiveSkontoPart {
  netMinor: number;
  taxMinor: number;
  baseNetMinor: number;
  baseTaxMinor: number;
  taxCode: string | null;
  /** The Leistungsdatum it was taxed at, else the day of its payment. */
  supplyDate: string;
  /** The invoice positions it was weighed from; empty: all of them. */
  positions: number[];
}

/**
 * What the Skonto of posted payments took off an invoice (N37 of the VAT benchmark): its stored parts (`payment_skonto_part`),
 * and what an allocation from before those parts took, which names no line (`unstored`).
 */
export function liveSkonto(ctx: WorkspaceContext, invoiceId: string): { parts: LiveSkontoPart[]; unstored: { netMinor: number; taxMinor: number } | null; paymentIds: string[] } {
  const allocations = ctx.store.db
    .prepare(
      `SELECT a.id, a.payment_id AS paymentId, a.skonto_minor AS net, a.skonto_vat_minor AS tax, p.date AS date
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'document' AND a.target_id = ? AND a.skonto_minor > 0 AND p.status = 'posted'
        ORDER BY a.rowid`,
    )
    .all(ctx.workspaceId, invoiceId) as { id: string; paymentId: string; net: number; tax: number; date: string }[];
  const read = ctx.store.db.prepare(
    `SELECT net_minor AS netMinor, tax_minor AS taxMinor, base_net_minor AS baseNetMinor, base_tax_minor AS baseTaxMinor,
            tax_code AS taxCode, supply_date AS supplyDate, line_positions AS positions
       FROM payment_skonto_part WHERE workspace_id = ? AND allocation_id = ? ORDER BY rowid`,
  );
  const parts: LiveSkontoPart[] = [];
  const unstored = { netMinor: 0, taxMinor: 0 };
  for (const a of allocations) {
    const rows = read.all(ctx.workspaceId, a.id) as (Omit<LiveSkontoPart, 'supplyDate' | 'positions'> & { supplyDate: string | null; positions: string })[];
    if (rows.length === 0) {
      unstored.netMinor += a.net;
      unstored.taxMinor += a.tax;
    }
    for (const r of rows) parts.push({ ...r, supplyDate: r.supplyDate ?? a.date, positions: JSON.parse(r.positions) as number[] });
  }
  return { parts, unstored: unstored.netMinor > 0 ? unstored : null, paymentIds: [...new Set(allocations.map((a) => a.paymentId))] };
}

/** What the live Skonto took off an invoice in the document's currency, VAT included. */
export function skontoGrossOf(ctx: WorkspaceContext, invoiceId: string): number {
  const { parts, unstored } = liveSkonto(ctx, invoiceId);
  return parts.reduce((n, p) => n + p.netMinor + p.taxMinor, (unstored?.netMinor ?? 0) + (unstored?.taxMinor ?? 0));
}
