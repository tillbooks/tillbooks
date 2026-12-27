/**
 * US-A14.26: money received on an invoice that was cancelled afterwards is the customer's again.
 *
 * A cancel reverses the invoice's entry, never the payment's: the money stays on 1100, and nothing it could settle is
 * left. The allocation row stays as it was written (append-only); from the day of the cancel it settles nothing, so the
 * cash counts as unallocated money of its payment. DERIVED from the cancel itself, never stored: a book that was
 * cancelled before this rule reads right without a row touched. The same holds for a refund on a cancelled credit note.
 *
 * A leaf module: SQL only, so the payments, the open items and the assets can all ask it.
 */

import { liveAllocation } from './allocationLive.js';

/**
 * SQL: the day the allocation `a` stopped settling its document, or NULL while it settles. The posted reversal's day
 * (`receivableDocuments`' own rule), and for a migrated document, which posts nothing, always once it is cancelled.
 * §H-TENANT on every table.
 */
export const releasedDaySql = (a: string): string => `(CASE WHEN ${a}.target_kind = 'document' THEN COALESCE(
  (SELECT MIN(rel.date) FROM document rd
     JOIN journal_entry rel ON rel.workspace_id = rd.workspace_id AND rel.reverses_entry_id = rd.posted_entry_id AND rel.status = 'posted'
    WHERE rd.workspace_id = ${a}.workspace_id AND rd.id = ${a}.target_id),
  (SELECT '0000-01-01' FROM document rd
    WHERE rd.workspace_id = ${a}.workspace_id AND rd.id = ${a}.target_id AND rd.posted_entry_id IS NULL AND rd.status = 'cancelled')) END)`;

/**
 * SQL: the allocation still settles its target, as the book stands now: its document was not cancelled since, and nobody
 * took it off (US-A14.28), where both the row and the one that takes it back are left out.
 */
export const settlesNowSql = (a: string): string => `(${releasedDaySql(a)} IS NULL AND ${liveAllocation(a)})`;
