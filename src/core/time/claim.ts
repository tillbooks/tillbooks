/**
 * D234 W3 (area 09, pj-bill-race): THE ONE CLAIM for billed hours. Two writers turn an approved time entry into
 * billed time: B02's hourly billing (`billing/timeBilling.ts`) and B04's Mandat draw (`retainers/draws.ts`). Both
 * read eligibility BEFORE their transaction, so with two writers on one database file (D12: the Studio and an
 * agent) both could read the same hours as open and draft them twice.
 *
 * The claim closes that inside the writer's own transaction: each entry flips with a CONDITIONAL update
 * (`status = 'approved' AND invoice_line_id IS NULL`), and every row must report exactly one change. One that
 * does not was taken by another writer since the read: the claim answers `already_billed` with those ids and the
 * caller aborts its whole transaction (its draft rolls back and nothing is memoised). Scoped to
 * `ctx.workspaceId` (§H-TENANT).
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

export interface TimeClaim {
  entryId: string;
  /** The invoice line the hours bill on; null when a Mandat fee covers them (billed, no line of their own). */
  invoiceLineId: string | null;
}

/**
 * Claim the entries for billing, once each (a repeated id keeps its last line, the writers' former behaviour).
 * Returns null when every entry was claimed, else the `already_billed` refusal; the caller must then abort.
 */
export function claimTimeEntries(ctx: WorkspaceContext, claims: readonly TimeClaim[]): Result | null {
  const byEntry = new Map<string, string | null>();
  for (const c of claims) byEntry.set(c.entryId, c.invoiceLineId);
  const now = ctx.clock.now();
  const flip = ctx.store.db.prepare(
    // D239 pj-appr-lock-bill (n8): a locked hour is billable too, and remembers that it was locked, so a release
    // restores the lock (`billed_from_status`, read by B02's release). The RHS reads the row before the update.
    "UPDATE time_entry SET billed_from_status = status, status = 'billed', invoice_line_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND status IN ('approved', 'locked') AND invoice_line_id IS NULL",
  );
  const taken: string[] = [];
  for (const [entryId, lineId] of byEntry) {
    if (flip.run(lineId, now, ctx.workspaceId, entryId).changes !== 1) taken.push(entryId);
  }
  if (taken.length === 0) return null;
  return err('already_billed', {
    entryIds: taken,
    reason: 'these hours were billed by another draft since they were read; nothing was drafted',
  });
}
