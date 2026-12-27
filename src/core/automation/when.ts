/**
 * G01 US-G01.6: WHEN a rule runs, beside WHAT starts it.
 *
 * Two additions to a trigger, both stored as one small JSON on the rule (`automation_rule.trigger_at`):
 *
 *  - a cadence may name its days and its hour: `schedule.weekly` on Mondays at 07:00, `schedule.monthly` on the 31st
 *    (in a shorter month its last day), `schedule.daily` at 18:30. The hour is the clock of the book (`time.zone`),
 *    daylight saving included (`bookInstantOf`).
 *  - any other event may wait: `afterDays` 3 runs the action three calendar days of the book after the event, at the
 *    hour of the event or at the `time` named.
 *
 * A rule without it behaves exactly as before this file existed. Nothing here reads or writes a row.
 */

import type { WorkspaceContext } from '../context.js';
import { bookDayOf, bookInstantOf, isCalendarDay, wallReadingOf } from '../time/day.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isScheduleEvent } from './events.js';
import { isRuleTime } from './newRuleTime.js';

export interface RuleWhen {
  /** ISO weekdays, Monday 1 to Sunday 7: `schedule.weekly` only. */
  readonly weekdays?: readonly number[];
  /** 1 to 31, for `schedule.monthly` only. A shorter month takes its last day. */
  readonly monthDay?: number;
  /** `HH:MM` on the book's clock. */
  readonly time?: string;
  /** Whole days between the event and the action, for an event that is no cadence. */
  readonly afterDays?: number;
}

export const WHEN_KEYS = ['weekdays', 'monthDay', 'time', 'afterDays'] as const;
/** A year: whoever wants to wait longer wants a task or a date, not a rule. */
export const MAX_AFTER_DAYS = 366;

/** As far ahead as a cadence can name its next day (the 31st, over a February), and a margin. */
const LOOK_AHEAD_DAYS = 62;
const DAY_MS = 86_400_000;
/** The longest gap between two days a cadence can name (the 31st in a month before a month), and a margin. */
const LOOK_BACK_DAYS = 62;

/** Does this trigger say anything about when? An absent key says nothing, so a caller that knows none of them keeps what is stored. */
export const namesWhen = (trigger: Record<string, unknown>): boolean => WHEN_KEYS.some((k) => trigger[k] !== undefined);

const isInt = (v: unknown, from: number, to: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= from && v <= to;

/** An empty value (null, no weekday, no days) clears its key. */
const given = (v: unknown): boolean => v !== undefined && v !== null && v !== 0 && !(Array.isArray(v) && v.length === 0);

/** The stored form of what a trigger names, null for «nothing named», or the refusal. */
export function readWhen(event: string, trigger: Record<string, unknown>): { json: string | null } | { refusal: Err } {
  const { weekdays, monthDay, time, afterDays } = trigger;
  const bad = (field: string, reason: string): { refusal: Err } => ({ refusal: err('invalid_rule_time', { event, field, reason }) });
  if (given(weekdays)) {
    if (event !== 'schedule.weekly') return bad('weekdays', 'only_schedule.weekly');
    if (!Array.isArray(weekdays) || !weekdays.every((d) => isInt(d, 1, 7))) return bad('weekdays', '1_to_7');
  }
  if (given(monthDay)) {
    if (event !== 'schedule.monthly') return bad('monthDay', 'only_schedule.monthly');
    if (!isInt(monthDay, 1, 31)) return bad('monthDay', '1_to_31');
  }
  if (given(afterDays)) {
    if (isScheduleEvent(event)) return bad('afterDays', 'not_for_a_schedule');
    if (!isInt(afterDays, 1, MAX_AFTER_DAYS)) return bad('afterDays', `1_to_${MAX_AFTER_DAYS}`);
  }
  if (given(time)) {
    if (typeof time !== 'string' || !isRuleTime(time)) return bad('time', 'HH:MM');
    // An hour alone does not say on which day: a weekly rule names its weekday, a waiting one its days.
    if (event === 'schedule.weekly' && !given(weekdays)) return bad('weekdays', 'needed_with_time');
    if (event === 'schedule.monthly' && !given(monthDay)) return bad('monthDay', 'needed_with_time');
    if (!isScheduleEvent(event) && !given(afterDays)) return bad('afterDays', 'needed_with_time');
  }
  const when: RuleWhen = {
    ...(given(weekdays) ? { weekdays: [...new Set(weekdays as number[])].sort((a, b) => a - b) } : {}),
    ...(given(monthDay) ? { monthDay: monthDay as number } : {}),
    ...(given(time) ? { time: time as string } : {}),
    ...(given(afterDays) ? { afterDays: afterDays as number } : {}),
  };
  return { json: Object.keys(when).length === 0 ? null : JSON.stringify(when) };
}

/**
 * What a rule's row says; null for a rule that names nothing. `unreadable` for a text nobody can read (a hand-edited
 * file): such a rule never falls back to another time than the one chosen, its run fails and says so.
 */
export function storedWhen(json: string | null | undefined): RuleWhen | null | 'unreadable' {
  if (json === null || json === undefined) return null;
  try {
    const raw = JSON.parse(json) as unknown;
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : 'unreadable';
  } catch {
    return 'unreadable';
  }
}

/** The instant of a wall-clock reading in the book. `bookInstantOf` hands a reading of a UTC book back as it is. */
function instantOf(ctx: WorkspaceContext, day: string, time: string): number {
  const at = bookInstantOf(ctx, `${day}T${time}:00`);
  return Date.parse(at.endsWith('Z') ? at : `${at}.000Z`);
}

const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);

function names(when: RuleWhen, day: string): boolean {
  const d = new Date(`${day}T00:00:00.000Z`);
  if (when.weekdays !== undefined) return when.weekdays.includes(d.getUTCDay() === 0 ? 7 : d.getUTCDay());
  if (when.monthDay !== undefined) {
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return d.getUTCDate() === Math.min(when.monthDay, last);
  }
  return true;
}

/**
 * The latest moment at or before `asOfMs` that a cadence with days or an hour names. `reading` is that moment on the
 * wall of the book (`2026-03-16T07:00`): it stays the same when the company changes its time zone, `at` does not.
 */
export function latestNamed(ctx: WorkspaceContext, when: RuleWhen, asOfMs: number): { at: number; reading: string } | null {
  const today = bookDayOf(ctx, new Date(asOfMs).toISOString());
  if (!isCalendarDay(today)) return null;
  for (let back = 0; back <= LOOK_BACK_DAYS; back += 1) {
    const day = addDays(today, -back);
    if (!names(when, day)) continue;
    const time = when.time ?? '00:00';
    const at = instantOf(ctx, day, time);
    if (at <= asOfMs) return { at, reading: `${day}T${time}` };
  }
  return null;
}

/**
 * The first moment after `asOfMs` that a cadence with days or an hour names, as an instant. For the screen only (T5 of
 * `docs/ux/automatisierung-zeit-frame.md`): what is due is decided by `latestNamed` and the tick, never by this.
 */
export function nextNamed(ctx: WorkspaceContext, when: RuleWhen, asOfMs: number): string | null {
  const today = bookDayOf(ctx, new Date(asOfMs).toISOString());
  if (!isCalendarDay(today)) return null;
  for (let ahead = 0; ahead <= LOOK_AHEAD_DAYS; ahead += 1) {
    const day = addDays(today, ahead);
    if (!names(when, day)) continue;
    const at = instantOf(ctx, day, when.time ?? '00:00');
    if (at > asOfMs) return new Date(at).toISOString();
  }
  return null;
}

/** When the action of an event at `now` is due, or null for «at once». */
export function dueAfter(ctx: WorkspaceContext, when: RuleWhen | null, now: string): string | null {
  if (when?.afterDays === undefined) return null;
  const day = addDays(bookDayOf(ctx, now), when.afterDays);
  if (when.time !== undefined) return new Date(instantOf(ctx, day, when.time)).toISOString();
  // The hour of the event on the book's clock, so three days over a change of the clocks are three days.
  return new Date(instantOf(ctx, day, wallReadingOf(ctx, now).slice(11, 16))).toISOString();
}
