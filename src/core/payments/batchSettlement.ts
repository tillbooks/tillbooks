/**
 * D237 (kr-pay-double, Fehler): the one door through which a bill that sits in a live payment run may be
 * settled. A bill in a draft or generated run is paid by that run (`mark_batch_paid`, or the bank inbox
 * booking the run's debit); a payment recorded beside it by hand paid the bill twice. `recordPayment`
 * refuses an allocation to such a bill (`bill_in_payment_run`) unless it runs inside
 * `runAsBatchSettlement`, which only A18's run settlement enters. Synchronous by construction: every
 * write in the engine is, so a depth counter is the whole scope.
 */

import type { WorkspaceContext } from '../context.js';

/**
 * The LIVE run a bill is an item of, or null: `draft` or `generated`. A paid run has settled the bill and a discarded
 * one has let it go, so neither holds it. The payment guard below, the credit note's set-offs and their undoing (A49)
 * and the reversal of a payment (A14) ask this one function.
 */
export function liveRunOfBill(ctx: WorkspaceContext, vendorBillId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT pb.id FROM payment_batch_item pbi JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated') LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * The live run that holds a bill: as an item, or because a credit note covers it whole (A18 US-A18.24), so it is set off by
 * the run and never became an item. What undoes a part of that (a release, a void, a payment reversal) asks this; what pays
 * a bill asks `liveRunOfBill`, because a covered bill is in no file.
 */
export function liveRunHoldingBill(ctx: WorkspaceContext, vendorBillId: string): string | null {
  const asItem = liveRunOfBill(ctx, vendorBillId);
  if (asItem !== null) return asItem;
  const row = ctx.store.db
    .prepare(
      `SELECT pb.id FROM vendor_credit_application a JOIN payment_batch pb ON pb.id = a.batch_id AND pb.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.vendor_bill_id = ? AND pb.status IN ('draft', 'generated')
          AND NOT EXISTS (SELECT 1 FROM vendor_credit_application_release rel WHERE rel.workspace_id = a.workspace_id AND rel.application_id = a.id) LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** A49 US-A49.6: what a person can do when something a live run was made from is to be undone. */
export const LIVE_RUN_HINT =
  'the payment run was made from what is open on this bill now: take the bill out of the run (remove_payment_batch_item) or discard the run (discard_payment_batch) first; if the bank has executed the run, mark it paid first (mark_batch_paid)';

let depth = 0;

export function runAsBatchSettlement<T>(fn: () => T): T {
  depth += 1;
  try {
    return fn();
  } finally {
    depth -= 1;
  }
}

export function inBatchSettlement(): boolean {
  return depth > 0;
}
