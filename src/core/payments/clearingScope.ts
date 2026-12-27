/**
 * A43 §2b: the one door through which a customer payment may land on a settlement source's CLEARING account. A card
 * payment of an invoice reaches the company with the payout, so until then the money stands on that account, which is no
 * money account (`payments.money_accounts` keeps every hand-made payment off it). Only `settlement/saleInvoice.ts` enters
 * this scope, for the clearing account of the source whose sale pays the invoice. Synchronous, as every engine write.
 */

export interface ClearingScope {
  /** The ledger account id of the source's clearing account. */
  accountId: string;
  /** What the entry says: the source and the invoice. */
  text: string;
}

let current: ClearingScope | null = null;

export function payingFromClearing<T>(scope: ClearingScope, fn: () => T): T {
  const outer = current;
  current = scope;
  try {
    return fn();
  } finally {
    current = outer;
  }
}

export function clearingScope(): ClearingScope | null {
  return current;
}
