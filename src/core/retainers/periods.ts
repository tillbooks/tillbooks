/**
 * B04 period math: the ONE place a `period_key` is formed, bounded and stepped, so create,
 * generate, run-due, burn-down and the rollover carryover all agree on what "the 2026-06 period" or
 * "Q2 2026" means and when it has ended. Pure functions over ISO calendar days; no clock, no store.
 *
 * A `period_key` is `YYYY-MM` for a monthly retainer, `YYYY-Qn` (n in 1..4) for a quarterly one and (D234
 * W1, US-B04.17) `YYYY-Hn` (n in 1..2) for a half-yearly one and `YYYY` for a yearly one. Keys of one
 * period type sort as strings. A period is CLOSED (generatable) relative to a reference day `asOf` when
 * the whole period lies in the past, i.e. `asOf >= periodEndExclusive(key)`. That is the US-B04.2
 * `period_not_closed` gate and the US-B04.5 rollover boundary, both measured from the same function.
 */

import type { RetainerPeriod } from './enums.js';

const MONTHLY_KEY = /^(\d{4})-(\d{2})$/;
const QUARTERLY_KEY = /^(\d{4})-Q([1-4])$/;
const HALF_YEARLY_KEY = /^(\d{4})-H([12])$/;
const YEARLY_KEY = /^(\d{4})$/;

/** Months per period. */
function monthsOf(period: RetainerPeriod): number {
  switch (period) {
    case 'monthly':
      return 1;
    case 'quarterly':
      return 3;
    case 'half_yearly':
      return 6;
    case 'yearly':
      return 12;
  }
}

/** A well-formed, in-range `period_key` for this retainer's period type. */
export function isPeriodKey(period: RetainerPeriod, key: unknown): key is string {
  if (typeof key !== 'string') return false;
  if (period === 'monthly') {
    const m = MONTHLY_KEY.exec(key);
    if (m === null) return false;
    const month = Number(m[2]);
    return month >= 1 && month <= 12;
  }
  if (period === 'quarterly') return QUARTERLY_KEY.test(key);
  if (period === 'half_yearly') return HALF_YEARLY_KEY.test(key);
  return YEARLY_KEY.test(key);
}

/** The `period_key` that CONTAINS an ISO day, for this retainer's period type. */
export function periodKeyOf(period: RetainerPeriod, isoDay: string): string {
  const year = isoDay.slice(0, 4);
  const month = Number(isoDay.slice(5, 7));
  if (period === 'monthly') return `${year}-${isoDay.slice(5, 7)}`;
  if (period === 'quarterly') return `${year}-Q${Math.floor((month - 1) / 3) + 1}`;
  if (period === 'half_yearly') return `${year}-H${month <= 6 ? 1 : 2}`;
  return year;
}

/** The year and first month (1..12) of a period. */
function firstMonth(period: RetainerPeriod, key: string): { year: number; month: number } {
  const year = Number(key.slice(0, 4));
  if (period === 'monthly') return { year, month: Number((MONTHLY_KEY.exec(key) as RegExpExecArray)[2]) };
  if (period === 'quarterly') return { year, month: (Number((QUARTERLY_KEY.exec(key) as RegExpExecArray)[2]) - 1) * 3 + 1 };
  if (period === 'half_yearly') return { year, month: Number((HALF_YEARLY_KEY.exec(key) as RegExpExecArray)[2]) === 1 ? 1 : 7 };
  return { year, month: 1 };
}

function isoMonthStart(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

/** The first ISO day of a period. */
export function periodStart(period: RetainerPeriod, key: string): string {
  const f = firstMonth(period, key);
  return isoMonthStart(f.year, f.month);
}

/** The first ISO day AFTER a period (its exclusive end). A period has ended at `asOf` when
 *  `asOf >= periodEndExclusive(key)`. */
export function periodEndExclusive(period: RetainerPeriod, key: string): string {
  const f = firstMonth(period, key);
  const next = f.month - 1 + monthsOf(period);
  return isoMonthStart(f.year + Math.floor(next / 12), (next % 12) + 1);
}

/** The `period_key` immediately following this one (for the rollover `carryover_in` row). */
export function nextPeriodKey(period: RetainerPeriod, key: string): string {
  return periodKeyOf(period, periodEndExclusive(period, key));
}

/** Is a period CLOSED (fully in the past) at reference day `asOf`? */
export function periodHasEnded(period: RetainerPeriod, key: string, asOf: string): boolean {
  return asOf >= periodEndExclusive(period, key);
}

/** The LAST ISO day of a period (US-B04.8, D234): the Leistungsdatum of a Mandat's fee line. */
export function periodLastDay(period: RetainerPeriod, key: string): string {
  const end = new Date(`${periodEndExclusive(period, key)}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() - 1);
  return end.toISOString().slice(0, 10);
}
