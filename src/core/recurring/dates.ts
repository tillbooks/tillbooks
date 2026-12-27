/**
 * A12's period arithmetic: the occurrence series, computed FROM THE ANCHOR, never from the previous
 * period.
 *
 * The month-end rule (US-A12.2 boundary): a schedule anchored on the 31st clamps to the last day of
 * shorter months and RETURNS to the 31st afterwards, because every occurrence is derived from the
 * anchor's own day-of-month rather than from the (already clamped) previous occurrence. Anchored
 * 2025-07-31, the series runs ...-08-31, -09-30, -10-31, ..., 2026-02-28, 2026-03-31 (critic probe
 * R3): no month billed twice, none skipped.
 *
 * All arithmetic is UTC and string-in/string-out on ISO `YYYY-MM-DD`. Nothing here reads a clock.
 */

import type { MonthlyRule, RecurringInterval } from './enums.js';

/**
 * D234 W2 (US-A12.17): the series shape beyond the interval. `count` multiplies the step (every 2 months, every 6
 * months, every 3 weeks); `rule` places a month-based occurrence in its month. Both absent is today's series.
 */
export interface SeriesShape {
  count?: number | null;
  rule?: MonthlyRule | null;
}

/** The weekday (0 Sunday to 6 Saturday) of an ISO day. */
function weekdayOf(year: number, month1: number, day: number): number {
  return new Date(Date.UTC(year, month1 - 1, day)).getUTCDay();
}

/** The day `rule` names in (year, month1), from the anchor's day and weekday. */
function dayByRule(rule: MonthlyRule, year: number, month1: number, anchorDay: number, anchorWeekday: number): number {
  const dim = daysInMonth(year, month1);
  if (rule === 'last_day') return dim;
  if (rule === 'first_workday') {
    // Monday to Friday only: no holiday calendar (the story's boundary).
    for (let d = 1; d <= 7; d += 1) {
      const w = weekdayOf(year, month1, d);
      if (w >= 1 && w <= 5) return d;
    }
    return 1;
  }
  if (rule === 'weekday') {
    // The anchor's ordinal weekday ("the 2nd Tuesday"); a 5th that a month lacks becomes its last.
    const ordinal = Math.ceil(anchorDay / 7);
    const first = weekdayOf(year, month1, 1);
    let d = 1 + ((anchorWeekday - first + 7) % 7) + (ordinal - 1) * 7;
    while (d > dim) d -= 7;
    return d;
  }
  return Math.min(anchorDay, dim);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** A strict ISO calendar date: the right shape AND a real day (2026-02-30 is refused). */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** An ISO instant (or date) truncated to its UTC calendar date. */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

/** `iso` plus `days` calendar days. */
export function addDays(iso: string, days: number): string {
  const t = Date.parse(`${iso}T00:00:00.000Z`);
  return new Date(t + days * DAY_MS).toISOString().slice(0, 10);
}

function daysInMonth(year: number, month1: number): number {
  // Day 0 of the NEXT month is the last day of this one.
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

const MONTH_STEP: Partial<Record<RecurringInterval, number>> = {
  monthly: 1,
  quarterly: 3,
  yearly: 12,
};

/**
 * Occurrence `n` (zero-based) of the series `(anchor, interval, customDays)`. Occurrence 0 IS the
 * anchor. For the month-based intervals the day-of-month is the ANCHOR's day, clamped per target
 * month; for `custom` it is a plain day stride.
 */
export function occurrenceAt(
  anchor: string,
  interval: RecurringInterval,
  customDays: number | null,
  n: number,
  shape: SeriesShape = {},
): string {
  if (interval === 'custom') {
    return addDays(anchor, n * (customDays ?? 1));
  }
  const count = typeof shape.count === 'number' && shape.count >= 1 ? shape.count : 1;
  if (interval === 'weekly') {
    return addDays(anchor, n * 7 * count);
  }
  const step = (MONTH_STEP[interval] ?? 1) * count;
  const year = Number(anchor.slice(0, 4));
  const month1 = Number(anchor.slice(5, 7));
  const day = Number(anchor.slice(8, 10));
  const totalMonths = month1 - 1 + n * step;
  const targetYear = year + Math.floor(totalMonths / 12);
  const targetMonth1 = (totalMonths % 12 + 12) % 12 + 1;
  const targetDay =
    shape.rule === undefined || shape.rule === null || shape.rule === 'day'
      ? Math.min(day, daysInMonth(targetYear, targetMonth1))
      : dayByRule(shape.rule, targetYear, targetMonth1, day, weekdayOf(year, month1, day));
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth1).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

/**
 * The iteration bound: ~274 years at a one-day cadence. DELIBERATELY a bounded linear walk that
 * REFUSES past the bound rather than a closed-form solve: `updateRecurringSchedule` surfaces the
 * `undefined` as `invalid_input { field: 'anchorDate' }` (the anchor is what is unreachable), the
 * behaviour critic probe R9 pinned. It refuses, it never spins, and it never throws.
 */
export const MAX_OCCURRENCE_STEPS = 100_000;

/**
 * The first occurrence of the series on or after `from`, or `undefined` past the bound.
 */
export function firstOccurrenceOnOrAfter(
  anchor: string,
  interval: RecurringInterval,
  customDays: number | null,
  from: string,
  shape: SeriesShape = {},
): string | undefined {
  for (let n = 0; n <= MAX_OCCURRENCE_STEPS; n += 1) {
    const at = occurrenceAt(anchor, interval, customDays, n, shape);
    if (at >= from) return at;
  }
  return undefined;
}

/**
 * The next occurrence strictly after `current`, or `undefined` past the bound. `current` is itself
 * an occurrence of the series in every caller (`next_run_date` is only ever written from this
 * module), but nothing here assumes it: the walk is from the anchor either way.
 */
export function nextOccurrenceAfter(
  anchor: string,
  interval: RecurringInterval,
  customDays: number | null,
  current: string,
  shape: SeriesShape = {},
): string | undefined {
  // A step of a fixed number of days leads straight to `current`; from there the walk is the same, up to the same bound.
  const days = interval === 'custom' ? (customDays ?? 1) : interval === 'weekly' ? 7 * (typeof shape.count === 'number' && shape.count >= 1 ? shape.count : 1) : 0;
  const since = days >= 1 ? Math.floor((Date.parse(current) - Date.parse(anchor)) / 86_400_000 / days) : 0;
  for (let n = since > 0 ? since : 0; n <= MAX_OCCURRENCE_STEPS; n += 1) {
    const at = occurrenceAt(anchor, interval, customDays, n, shape);
    if (at > current) return at;
  }
  return undefined;
}

/** `iso` plus `months` calendar months, the day clamped to the target month (2026-01-31 + 1 = 2026-02-28). */
export function addMonths(iso: string, months: number): string {
  const year = Number(iso.slice(0, 4));
  const month1 = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const total = month1 - 1 + months;
  const y = year + Math.floor(total / 12);
  const m = (total % 12 + 12) % 12 + 1;
  const d = Math.min(day, daysInMonth(y, m));
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** The last day of the month of `iso`. */
export function lastDayOfMonth(iso: string): string {
  const year = Number(iso.slice(0, 4));
  const month1 = Number(iso.slice(5, 7));
  return `${iso.slice(0, 8)}${String(daysInMonth(year, month1)).padStart(2, '0')}`;
}
