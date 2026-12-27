/**
 * D303 Insights: a chart's period, resolved against the book's own calendar day and fiscal year, and cut into
 * the buckets its categories follow. Pure date arithmetic on ISO days, in UTC, like `dashboards/compare.ts`.
 */

import type { InsightGrouping, InsightPeriod } from './spec.js';

export interface Window {
  from: string;
  to: string;
}

export interface Bucket extends Window {
  key: string;
  /** The bucket holds today: its figure is still moving. */
  partial: boolean;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function lastDayOf(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** `date` a whole number of months earlier or later, the day clipped to the month's end (31.03. less one month is 28.02.). */
export function shiftMonths(date: string, months: number): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7)) - 1 + months;
  const year = y + Math.floor(m / 12);
  const month = (((m % 12) + 12) % 12) + 1;
  const day = Math.min(Number(date.slice(8, 10)), lastDayOf(year, month));
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** The same window a year earlier (the previous-year comparison). */
export function previousYear(w: Window): Window {
  const to = shiftMonths(w.to, -12);
  // A month end stays a month end: 28.02.2025 is the month end matching 29.02.2024's year, and 29.02. back.
  const endOfMonth = Number(w.to.slice(8, 10)) === lastDayOf(Number(w.to.slice(0, 4)), Number(w.to.slice(5, 7)));
  return { from: shiftMonths(w.from, -12), to: endOfMonth ? `${to.slice(0, 8)}${pad(lastDayOf(Number(to.slice(0, 4)), Number(to.slice(5, 7))))}` : to };
}

/** The first day of the fiscal year `date` falls in, for a fiscal start `MM-DD`. */
export function fiscalYearStart(date: string, monthDay: string): string {
  const year = Number(date.slice(0, 4));
  return `${date.slice(5) >= monthDay ? year : year - 1}-${monthDay}`;
}

/** The first day of the fiscal quarter `date` falls in: the fiscal year's start plus whole quarters. */
export function fiscalQuarterStart(date: string, monthDay: string): string {
  let start = fiscalYearStart(date, monthDay);
  while (shiftMonths(start, 3) <= date) start = shiftMonths(start, 3);
  return start;
}

/** Resolve a named period against `today` and the fiscal start; a quarter is the fiscal year's quarter. */
export function resolvePeriod(period: InsightPeriod, today: string, fiscalStart: string, custom?: Window): Window {
  const fy = fiscalYearStart(today, fiscalStart);
  const fyEnd = addDays(shiftMonths(fy, 12), -1);
  const monthStart = `${today.slice(0, 7)}-01`;
  const quarterStart = fiscalQuarterStart(today, fiscalStart);
  switch (period) {
    case 'ytd':
      return { from: fy, to: today };
    case 'this_year':
      return { from: fy, to: fyEnd };
    case 'last_year':
      return { from: shiftMonths(fy, -12), to: addDays(fy, -1) };
    case 'last_12_months':
      return { from: shiftMonths(monthStart, -11), to: today };
    case 'this_quarter':
      return { from: quarterStart, to: addDays(shiftMonths(quarterStart, 3), -1) };
    case 'last_quarter':
      return { from: shiftMonths(quarterStart, -3), to: addDays(quarterStart, -1) };
    case 'this_month':
      return { from: monthStart, to: addDays(shiftMonths(monthStart, 1), -1) };
    case 'last_90_days':
      return { from: addDays(today, -89), to: today };
    case 'custom':
      return custom ?? { from: fy, to: today };
  }
}

/**
 * The months, quarters or years a window touches, each clipped to it. Years and quarters follow the book's fiscal
 * year (`fiscalStart`, `MM-DD`; the calendar year by default): a year is keyed by the year it starts in, the way
 * the ledger names a fiscal year (`fiscalYearOf`), a quarter by that year and its place in it (`2026-Q1` of a year
 * that starts on 01.07.2026 runs July to September).
 */
export function bucketsOf(w: Window, grouping: InsightGrouping, today: string, fiscalStart = '01-01'): Bucket[] {
  const out: Bucket[] = [];
  const step = grouping === 'quarter' ? 3 : grouping === 'year' ? 12 : 1;
  let start = grouping === 'quarter' ? fiscalQuarterStart(w.from, fiscalStart) : grouping === 'year' ? fiscalYearStart(w.from, fiscalStart) : `${w.from.slice(0, 7)}-01`;
  while (start <= w.to && out.length < 120) {
    const end = addDays(shiftMonths(start, step), -1);
    const fy = fiscalYearStart(start, fiscalStart);
    const quarter = Math.round(monthsFrom(fy, start) / 3) + 1;
    const key = grouping === 'quarter' ? `${fy.slice(0, 4)}-Q${quarter}` : grouping === 'year' ? fy.slice(0, 4) : start.slice(0, 7);
    const from = start < w.from ? w.from : start;
    const to = end > w.to ? w.to : end;
    // A bucket is still moving through its last day: bookings dated today can still come in.
    out.push({ key, from, to, partial: from <= today && today <= end });
    start = shiftMonths(start, step);
  }
  return out;
}

const MONTHS_DE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A bucket's key in words: a month by its name («Januar 2026»), a quarter or a year as its key. */
export function bucketLabel(key: string): { en: string; 'de-CH': string } {
  const month = /^(\d{4})-(\d{2})$/.exec(key);
  if (month === null) return { en: key, 'de-CH': key };
  const i = Number(month[2]) - 1;
  return { en: `${MONTHS_EN[i] ?? month[2]} ${month[1]}`, 'de-CH': `${MONTHS_DE[i] ?? month[2]} ${month[1]}` };
}

/** Whole months from `a` to `b` (both on the same day of month). */
function monthsFrom(a: string, b: string): number {
  return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
}

/** The last `n` whole calendar months ending with the month of `to` (the sparkline of a key figure). */
export function trailingMonths(to: string, n: number, today: string): Bucket[] {
  const first = shiftMonths(`${to.slice(0, 7)}-01`, -(n - 1));
  return bucketsOf({ from: first, to }, 'month', today);
}
