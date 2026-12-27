/**
 * D340 (bills-typo, US-A17.29): the dates and the exchange rate of a bill that look mistyped.
 *
 * A bill dated 2062, a due date before the bill, or 9.4 typed for 0.94 is a valid value and a wrong one. The engine
 * cannot know what the paper says, so it NAMES the value and never changes or refuses it: the figures, the posting
 * and the draft are what they would be without this check.
 *
 * `unusualValuesOf` is pure (no store, no clock), so the Studio's form runs the very same rule while a person types.
 * `unusualBillValues` feeds it from the book: the settings, the work day and the rate on file for the bill date.
 */
import type { WorkspaceContext } from '../context.js';
import { parseRate } from '../fx/rateMath.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { unusualValuesOf } from './billTypoRules.js';
import type { UnusualValue } from './billTypoRules.js';

export { unusualValuesOf };
export type { UnusualValue };

/** The values of one bill that look mistyped, under `bills.typo_check` (off by default: none, and nothing is read). */
export function unusualBillValues(
  ctx: WorkspaceContext,
  bill: { billDate: string; dueDate?: string | null; supplyDate?: string | null; receivedDate?: string | null; currency: string; fxRate?: string | null },
): UnusualValue[] {
  if (getSetting<string>(ctx, 'bills.typo_check') !== 'warn') return [];
  let tableRate: string | null = null;
  if (typeof bill.fxRate === 'string' && parseRate(bill.fxRate) !== null && bill.currency !== baseCurrencyOf(ctx)) {
    // No rate on file is no comparison: the check says nothing rather than guess a rate.
    const onFile = resolveFxRate(ctx, { currency: bill.currency, date: bill.billDate });
    if (onFile.ok) tableRate = onFile.resolved.rate;
  }
  return unusualValuesOf({
    billDate: bill.billDate,
    dueDate: bill.dueDate ?? null,
    supplyDate: bill.supplyDate ?? null,
    receivedDate: bill.receivedDate ?? null,
    fxRate: tableRate === null ? null : (bill.fxRate ?? null),
    tableRate,
    today: bookToday(ctx),
    days: getSetting<number>(ctx, 'bills.typo_days'),
    ratePercent: getSetting<number>(ctx, 'bills.typo_rate_percent'),
  });
}
