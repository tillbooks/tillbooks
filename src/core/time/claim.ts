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
import { tryMoveStatus } from '../customization/process/statusDoor.js';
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
  // D239 pj-appr-lock-bill (n8): a locked hour is billable too, and remembers that it was locked, so a release
  // restores the lock (`billed_from_status`, read by B02's release). K6: the flip goes through the status door,
  // guarded on the status read here inside the writer's transaction; the unlinked check is read with it.
  const read = ctx.store.db.prepare(
    'SELECT status, invoice_line_id FROM time_entry WHERE workspace_id = ? AND id = ?',
  );
  const taken: string[] = [];
  for (const [entryId, lineId] of byEntry) {
    const row = read.get(ctx.workspaceId, entryId) as { status: string; invoice_line_id: string | null } | undefined;
    const claimable =
      row !== undefined && (row.status === 'approved' || row.status === 'locked') && row.invoice_line_id === null;
    const moved =
      claimable &&
      tryMoveStatus(ctx, {
        family: 'time_entry',
        id: entryId,
        from: row.status,
        to: 'billed',
        set: { billed_from_status: row.status, invoice_line_id: lineId, updated_at: now },
      }).moved;
    if (!moved) taken.push(entryId);
  }
  if (taken.length === 0) return null;
  return err('already_billed', {
    entryIds: taken,
    reason: 'these hours were billed by another draft since they were read; nothing was drafted',
  });
}
