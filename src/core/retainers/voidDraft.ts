/**
 * Critic 0424 (B04): the one question A10 and B02 ask about a Mandat invoice, in its own module so A10's
 * `transitionDocument` / `updateDocument` and B02's `releaseLines` can ask it without importing the draws
 * engine (which imports A10). Reads only, §H-TENANT on every query.
 *
 * Parked 24.11.2026 (critic 0424, three FAILs, B04 US-B04.2 "Parked: void of Mandat drafts"): a Mandat
 * invoice is never voided. Its draws chain into later periods (carry, advance fee, settled time), and three
 * designs of a void each left a hole. A document that carries live Mandat draws is LOCKED against delete and
 * cancel (`mandate_invoice_locked`, A10) and against line edits (`mandate_invoice`, A10 and B02); the
 * correction path is to issue it and correct it with a credit note (plus a manual invoice when more is owed).
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

/** True when the invoice is a Mandat draft or invoice (it carries live retainer draws). Tenant-scoped. */
export function isMandateInvoice(ctx: WorkspaceContext, invoiceId: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT 1 AS one FROM retainer_draws_live WHERE workspace_id = ? AND invoice_id = ? LIMIT 1')
      .get(ctx.workspaceId, invoiceId) !== undefined
  );
}

/**
 * A10's one chokepoint for delete and cancel: a document carrying live Mandat draws refuses
 * `mandate_invoice_locked`, draft or issued, naming the correction path. A pure read; null when the
 * document is not a Mandat invoice.
 */
export function mandateInvoiceLockedRefusal(ctx: WorkspaceContext, documentId: string, status: string): Result | null {
  if (!isMandateInvoice(ctx, documentId)) return null;
  const draft = status === 'draft';
  return err('mandate_invoice_locked', {
    documentId,
    status,
    correction: draft ? ['issue', 'credit_note', 'manual_invoice'] : ['credit_note', 'manual_invoice'],
    message: draft
      ? 'Eine Mandat-Rechnung lässt sich weder löschen noch stornieren: stelle sie aus und korrigiere sie mit einer Gutschrift, bei Bedarf mit einer neuen Rechnung von Hand.'
      : 'Eine Mandat-Rechnung lässt sich nicht stornieren: korrigiere sie mit einer Gutschrift, bei Bedarf mit einer neuen Rechnung von Hand.',
  });
}
