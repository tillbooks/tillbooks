/**
 * D239 (area 09, pj-te-timezone): THE WORK DAY OF A TIME ENTRY, the one place it is cut.
 *
 * `time_entry.started_at` is a UTC instant. The day and the month a piece of work belongs to are the
 * business's calendar day, not the UTC day: a timer started at 00:30 in Zurich on 1 December is December's
 * work, at December's rate, in December's VAT period. The zone is the setting `time.zone`
 * (`Europe/Zurich` by default; `UTC` keeps the old cut for a book that wants it, D172).
 *
 * Every reader that groups, filters, rates or bills by day or month goes through here: B01's period
 * submit, approve, lock and list, B02's eligibility cut, line days and supply dates, B03's as-of cuts.
 * SQL compares instants against the UTC bounds of a local day (`dayStartUtc`), so no stored column moves.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

export const TIME_ZONES = ['Europe/Zurich', 'UTC'] as const;
export type TimeZoneSetting = (typeof TIME_ZONES)[number];

const FORMATS = new Map<string, Intl.DateTimeFormat>();

function formatFor(zone: string): Intl.DateTimeFormat {
  let f = FORMATS.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    FORMATS.set(zone, f);
  }
  return f;
}

/** The zone the book cuts its work days in. */
export function workZone(ctx: WorkspaceContext): TimeZoneSetting {
  const value = getSetting<string>(ctx, 'time.zone');
  return value === 'UTC' ? 'UTC' : 'Europe/Zurich';
}

function partsIn(zone: string, ms: number): { date: string; time: string } {
  const parts = formatFor(zone).formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}:${get('second')}` };
}

/** The calendar day (`YYYY-MM-DD`) of an instant in a zone. A bare day passes through unchanged. */
export function dayInZone(zone: string, instant: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(instant)) return instant;
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return instant.slice(0, 10);
  if (zone === 'UTC') return new Date(ms).toISOString().slice(0, 10);
  return partsIn(zone, ms).date;
}

/** The work day of an instant in this book's zone. */
export function workDayOf(ctx: WorkspaceContext, instant: string): string {
  return dayInZone(workZone(ctx), instant);
}

/** The work month (`YYYY-MM`) of an instant in this book's zone. */
export function workMonthOf(ctx: WorkspaceContext, instant: string): string {
  return workDayOf(ctx, instant).slice(0, 7);
}

/** The UTC instant (ISO, `.000Z`) at which a local calendar day begins in a zone (DST-correct). */
export function dayStartInZone(zone: string, day: string): string {
  const naive = Date.parse(`${day}T00:00:00.000Z`);
  if (zone === 'UTC') return new Date(naive).toISOString();
  let guess = naive;
  for (let i = 0; i < 3; i += 1) {
    const seen = partsIn(zone, guess);
    const seenMs = Date.parse(`${seen.date}T${seen.time}.000Z`);
    const delta = naive - seenMs;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess).toISOString();
}

/** The UTC instant at which a local day begins in this book's zone. */
export function dayStartUtc(ctx: WorkspaceContext, day: string): string {
  return dayStartInZone(workZone(ctx), day);
}

/** The day after a calendar day. */
export function nextCalendarDay(day: string): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The first day of the month after `YYYY-MM`. */
export function nextMonthStart(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-01`;
}

/** The half-open UTC bounds `[from, to)` of a local day. */
export function dayBoundsUtc(ctx: WorkspaceContext, day: string): { from: string; to: string } {
  return { from: dayStartUtc(ctx, day), to: dayStartUtc(ctx, nextCalendarDay(day)) };
}

/** The half-open UTC bounds `[from, to)` of a local month `YYYY-MM`. */
export function monthBoundsUtc(ctx: WorkspaceContext, month: string): { from: string; to: string } {
  return { from: dayStartUtc(ctx, `${month}-01`), to: dayStartUtc(ctx, nextMonthStart(month)) };
}

/** The exclusive UTC upper bound for "through this local day, inclusive". */
export function throughDayUtc(ctx: WorkspaceContext, day: string): string {
  return dayStartUtc(ctx, nextCalendarDay(day));
}
