/**
 * D237 (kr-pay-double, Fehler): the one door through which a bill that sits in a live payment run may be
 * settled. A bill in a draft or generated run is paid by that run (`mark_batch_paid`, or the bank inbox
 * booking the run's debit); a payment recorded beside it by hand paid the bill twice. `recordPayment`
 * refuses an allocation to such a bill (`bill_in_payment_run`) unless it runs inside
 * `runAsBatchSettlement`, which only A18's run settlement enters. Synchronous by construction: every
 * write in the engine is, so a depth counter is the whole scope.
 */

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
