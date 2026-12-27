/**
 * How long a rate reaches forward, and which group rate is in force on a day: one rule for a company that converts at
 * the group rate (`resolveFxRate`, US-A46.78) and for a reading over the companies of a group (US-A46.124).
 */

/**
 * How many days a rate may reach forward to price a posting, as long as the company sets nothing else
 * (`fx.rate_max_age_days`, US-A22.8, read by `maxRateAgeDays`). Seven covers a weekend plus a
 * public-holiday cluster (Easter, the year-end bridge) without letting a rate price a whole quarter.
 * A posting further than this from the newest rate on file is refused, never approximated.
 */
export const MAX_RATE_AGE_DAYS = 7;

/** Whole days from `from` to `to`, both `YYYY-MM-DD`. Negative when `to` precedes `from`. */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00.000Z`);
  const b = Date.parse(`${to}T00:00:00.000Z`);
  return Math.round((b - a) / 86_400_000);
}

export interface GroupRateVersion {
  readonly baseCurrency: string;
  readonly quoteCurrency: string;
  readonly asOf: string;
  readonly period: string;
}

/**
 * The newest rate of the pair not after `date`, or null: a `month` rate prices its own calendar month only, a `day` rate
 * up to `maxAge` days (a company's own window prices its bookings, the group's comparison takes the seven). A newest rate out of its window answers null; no older rate is reached for. `rates` holds
 * one version per pair and day (the one in force).
 */
export function groupRateInForce<R extends GroupRateVersion>(rates: readonly R[], currency: string, base: string, date: string, maxAge: number = MAX_RATE_AGE_DAYS): R | null {
  let best: R | undefined;
  for (const r of rates) {
    if (r.baseCurrency !== currency || r.quoteCurrency !== base || r.asOf > date) continue;
    if (best === undefined || r.asOf > best.asOf) best = r;
  }
  if (best === undefined) return null;
  const inWindow = best.period === 'month' ? best.asOf.slice(0, 7) === date.slice(0, 7) : daysBetween(best.asOf, date) <= maxAge;
  return inWindow ? best : null;
}
