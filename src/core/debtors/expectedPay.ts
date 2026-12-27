/**
 * When an open invoice will probably be paid (US-A16.16, the Zeitachse of Offene Posten).
 *
 * NO ESTIMATOR LIVES HERE. The days come from A40's one calculator (`expectedDelay` over `readDelayHistory`,
 * `../liquidity/delay.ts`), the same the liquidity forecast dates its receipts with, so the two can never disagree
 * about a customer (asserted in `test/debtors/expected-pay.test.mjs`). What differs is only that the forecast moves the
 * day onto the next bank day before it counts the money, and this read answers the calculated day itself.
 *
 * IT IS CALCULATED, never a promise and never stored: the answer names the source (`customer`, `pooled`, `no_history`),
 * the number of settled invoices behind it and the share of them that had arrived by then.
 *
 * The file is imported directly, never through the `liquidity` barrel: `flows.ts` reads the open items, so the barrel
 * would close a cycle. `delay.ts` imports nothing but the context and the calendar.
 */

import type { WorkspaceContext } from '../context.js';
import {
  DELAY_QUANTILE_DEFAULT,
  DELAY_QUANTILE_MAX,
  DELAY_QUANTILE_MIN,
  MIN_SAMPLES,
  expectedDelay,
  readDelayHistory,
} from '../liquidity/delay.js';
import type { DelaySource } from '../liquidity/delay.js';
import { addDays, daysBetween } from '../liquidity/calendar.js';
import type { OpenItem } from './openItems.js';

export interface ExpectedPay {
  /** The day by which it will probably be paid, or null when that cannot be said (`reason`). */
  date: string | null;
  reason: 'overdue_beyond_history' | 'overdue_no_history' | 'no_due_date' | null;
  /** Days after the due date; negative for a customer who pays early. */
  delayDays: number | null;
  /** Whose settled invoices it was calculated from. */
  source: DelaySource | null;
  samples: number;
}

/** How every `expectedPay` of one answer was calculated. */
export interface ExpectedPayBasis {
  calculated: true;
  from: 'settled_invoices';
  /** This share of the past payments, in percent, had arrived by that many days after the due date. */
  delayQuantile: number;
  /** Fewer settled invoices of the customer than this: those of all customers are used. */
  minSamples: number;
}

/** The quantile to use, or null when the caller's is not an integer in range. */
export function delayQuantileOf(value: unknown): number | null {
  if (value === undefined) return DELAY_QUANTILE_DEFAULT;
  return typeof value === 'number' && Number.isInteger(value) && value >= DELAY_QUANTILE_MIN && value <= DELAY_QUANTILE_MAX ? value : null;
}

export function expectedPayBasis(delayQuantile: number): ExpectedPayBasis {
  return { calculated: true, from: 'settled_invoices', delayQuantile, minSamples: MIN_SAMPLES };
}

/**
 * The items with their expected payment. Only an invoice with something still to pay carries one: a credit note, a
 * parked payment and an invoice its credit note covers answer null. `items` are the tenant's own already, and the
 * history is read with the workspace of `ctx` (§H-TENANT).
 */
export function withExpectedPay(
  ctx: WorkspaceContext,
  asOf: string,
  items: readonly OpenItem[],
  delayQuantile: number,
): (OpenItem & { expectedPay: ExpectedPay | null })[] {
  const history = readDelayHistory(ctx, asOf);
  return items.map((item) => {
    const owed = item.kind === 'document' && item.direction === 'incoming' && item.openMinor - item.creditedOpenMinor > 0;
    if (!owed) return { ...item, expectedPay: null };
    if (item.dueDate === null) return { ...item, expectedPay: { date: null, reason: 'no_due_date', delayDays: null, source: null, samples: 0 } };
    const own = item.customerId === null ? [] : (history.byCustomer.get(item.customerId) ?? []);
    const answer = expectedDelay(own, history.pooled, delayQuantile, daysBetween(item.dueDate, asOf));
    return {
      ...item,
      expectedPay: answer.ok
        ? { date: addDays(item.dueDate, answer.delayDays), reason: null, delayDays: answer.delayDays, source: answer.source, samples: answer.samples }
        : { date: null, reason: answer.reason, delayDays: null, source: answer.source, samples: answer.samples },
    };
  });
}
