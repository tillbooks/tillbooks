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

import type { Clock } from '../clock.js';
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
  // `year: 'numeric'` writes year 500 as `500`: pad it, or a day before year 1000 parses as NaN (critic EBD-6).
  return { date: `${get('year').padStart(4, '0')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}:${get('second')}` };
}

/**
 * The calendar day (`YYYY-MM-DD`) of an instant in a zone. A bare day passes through unchanged. Inside a book act, an
 * instant the act's clock answered is cut as the act's deciding instant (`inBookAct`).
 */
export function dayInZone(zone: string, given: string): string {
  const instant = actInstant(given);
  dayObserver?.(instant);
  if (/^\d{4}-\d{2}-\d{2}$/.test(instant)) return instant;
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return instant.slice(0, 10);
  if (zone === 'UTC') return new Date(ms).toISOString().slice(0, 10);
  return partsIn(zone, ms).date;
}

/** An instant as a person reads it, in the book's zone: «24.12.2026, 09:15». */
export function momentShown(ctx: WorkspaceContext, instant: string): string {
  return momentIn(workZone(ctx), instant);
}

/** The same in a named zone, for an instant of a company that is not in this ledger. */
export function momentIn(zone: string, instant: string): string {
  const { date, time } = partsIn(zone, Date.parse(instant));
  return `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}, ${time.slice(0, 5)}`;
}

/** An instant as the clock on the wall of the book reads it: `2026-03-16T07:00:30`. Two readings compare as text. */
export function wallReadingOf(ctx: WorkspaceContext, instant: string): string {
  const { date, time } = partsIn(workZone(ctx), Date.parse(instant));
  return `${date}T${time}`;
}

/** The day and the full hour of an instant in the book's zone, for what is due at a time of day. */
export function hourOf(ctx: WorkspaceContext, instant: string): { day: string; hour: number } {
  const { date, time } = partsIn(workZone(ctx), Date.parse(instant));
  return { day: date, hour: Number(time.slice(0, 2)) };
}

/** The instant a full hour of a day begins in the book's zone; of an hour that comes twice in autumn, the first. */
export function instantOfHour(ctx: WorkspaceContext, day: string, hour: number): number {
  return wallToUtcMs(workZone(ctx), Date.parse(`${day}T${String(hour).padStart(2, '0')}:00:00Z`));
}

/** The work day of an instant in this book's zone. */
export function workDayOf(ctx: WorkspaceContext, instant: string): string {
  return dayInZone(workZone(ctx), instant);
}

/** The work month (`YYYY-MM`) of an instant in this book's zone. */
export function workMonthOf(ctx: WorkspaceContext, instant: string): string {
  return workDayOf(ctx, instant).slice(0, 7);
}

// --- The book's day: THE chokepoint (engine-book-day, 12.12.2026) ----------------------------------------------
//
// Every calendar day, month or year the engine DERIVES from the clock or from a stored instant is the book's day in
// `time.zone` (Europe/Zurich by default, D239; `UTC` keeps develop's cut everywhere, D172). A day cut anywhere else in
// `src/core` (`ctx.clock.now().slice(0, 10)`, `instant.slice(0, 10)`, `substr(created_at, 1, 10)`) is a second calendar,
// and `test/time/book-day-guard.test.mjs` fails on it unless it is exempt with its reason (a given day, a wire stamp).
//
// ONE CLOCK READ PER ACT: an act that needs the instant AND the day reads the clock once and hands the instant to
// `bookToday(ctx, now)`, so the two can never straddle midnight. Under `UTC` every helper below is byte-identical to the
// old `slice(0, 10)` cut for the clock's own ISO form (`YYYY-MM-DDTHH:MM:SS.sssZ`), the form every stored instant has.

/** A written instant that names its own offset (`Z`, `+01:00`, `-0500`): a point in time, not a wall-clock reading. */
const ZONED_INSTANT = /^[^T]*T[^]*(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * The book's calendar day of an instant (`time.zone`). A bare `YYYY-MM-DD` passes through unchanged.
 *
 * Critic EBD-4: under `UTC` the answer is develop's `instant.slice(0, 10)`, exactly, for every input (for the clock's
 * own `...Z` form that IS the UTC day; for a caller's `+01:00` it is the written day, as develop answered). In another
 * zone an instant that names its offset is a point in time and gets the zone's day of that point; a value with no
 * offset (`2026-03-10T00:30`) is the written day, as on develop, and never `Date.parse`d, so the machine's own `TZ`
 * cannot move it.
 */
export function bookDayOf(ctx: WorkspaceContext, given: string): string {
  const instant = actInstant(given); // one act, one book day (`inBookAct`)
  const zone = workZone(ctx);
  if (zone === 'UTC' || !ZONED_INSTANT.test(instant)) {
    dayObserver?.(instant); // the other branch is observed in `dayInZone`
    return instant.slice(0, 10);
  }
  return dayInZone(zone, instant);
}

/**
 * The test seam of "one act, one clock read" (critic r2 R2-2): when set, every instant `bookDayOf` or `dayInZone`
 * cuts a day from (after an open act put its deciding instant in place of its own clock reads) is handed to it first, so it sees every helper built on them (`bookToday`, `workDayOf`,
 * `documentDayOf`, the dunning and liquidity cuts). It does not see a raw `slice(0, 10)` the static guard exempts. `test/sales/sales-book-day-class-guard.test.mjs` sets it around each driven act and
 * fails when two different clock reads of one act reach the chokepoint. Unset in production (one `undefined` check).
 */
let dayObserver: ((instant: string) => void) | undefined;
export function observeBookDays(observer: ((instant: string) => void) | undefined): void {
  dayObserver = observer;
}

// --- One act, one book day: THE act scope (engine-book-day r3, 12.12.2026) -----------------------------------------
//
// The class "an act reads the clock twice and cuts two days" was patched verb by verb three times (EBD-3, R2-2, r3:
// `resolveTax` read its own clock under `issue_invoice`, so a line could be taxed on 01.01 in an invoice dated 31.12).
// It is closed here, once, for every verb, driven by a test or not: the registry's one dispatch (`ctxAction` and
// `depsAction` in `src/api/registry.ts`) runs each act inside `inBookAct`, which hands the verb a clock that RECORDS
// every instant it answers. While the act runs, the FIRST of those instants any helper here cuts a day from becomes
// the act's deciding instant, and every later cut of an instant this act's clock answered is cut from it instead.
//
// What is pinned, and what is not:
// - Only instants the act's own clock answered. A day cut from a given instant (a caller's date, a document's date, a
//   row written by an earlier act) is cut as written; it was never one of this act's clock reads.
// - Only the DAY. The clock still answers a fresh instant on every read, so `created_at` and every stored stamp are
//   exactly what they were. The deciding instant is a point in time, so a nested verb in another book cuts that
//   book's own zone's day of the same moment.
// - A nested verb (an invoker, a batch item, a G01 firing, an approval replay) runs inside the open act and shares
//   its deciding instant, `at` included (its clock is recorded into the same act).
// - A dispatch through the registry that starts INSIDE an open act joins it BY DESIGN, whatever the clock says by then
//   (decided 13.12.2026, D269): every nested dispatch in the engine is a part of the outer person's one act (`call_tool`,
//   `batch_*` and `compose_entry` items, a G01 firing through the invoker, the agent gate's approve replay), and a batch
//   that posted its items on two days because the clock passed midnight between them would be the money-path defect
//   this scope exists to close. A SECOND REQUEST never runs inside an act in production: the act is one synchronous
//   turn, and the relay ports (`EmailRelayPort.send`, the transmitters) are synchronous and dispatch nothing, so a
//   request from another seat arrives in its own turn or on its own thread, where it opens its own act. A test that
//   models such a request DURING a relay call (a letter posted while its email is on the wire) must say so:
//   `asSeparateRequest` runs it outside the open act. Engine code never calls it (`test/time/book-act-nested.test.mjs`).
// - No act is open for a caller outside the dispatch (a scheduler between ticks, an MCP prompt, `wiredContext`, a
//   suite calling the engine directly): its helpers cut every read as before.
// - Under `time.zone = UTC` nothing changes unless one act's clock reads straddle UTC midnight; with one clock
//   instant per act (the differential's fixed clock) every answer is byte-identical.
//
// Why a module variable cannot leak: `inBookAct` is SYNCHRONOUS. It sets the scope, runs the verb, and clears it in
// `finally`, all in one turn of the event loop, and a verb's `run` returns a `Result`, not a promise. No other act's
// code (another request, another workspace, an awaiting door's continuation) can run until that turn ends, so it can
// never see this scope. An awaiting door (`runAsync`) either hands the call to the sync worker (its own thread, its
// own module instance, where the worker's `action.run` opens its own act) or calls `run` itself. A clock that escapes
// the act records into an act that is no longer open, which nothing reads.

interface BookAct {
  /** Every instant the act's clock answered. */
  readonly answered: Set<string>;
  /** The first of them a day was cut from: the act's day. */
  deciding: string | undefined;
}

let openAct: BookAct | undefined;
const RECORDING = new WeakMap<Clock, BookAct>();
let actObserver: (() => void) | undefined;

/** Test seam: called each time an outermost act opens (`test/time/book-act.test.mjs`). Unset in production. */
export function observeBookActs(observer: (() => void) | undefined): void {
  actObserver = observer;
}

function recordingClock(clock: Clock, act: BookAct): Clock {
  if (RECORDING.get(clock) === act) return clock;
  const recording: Clock = {
    now: () => {
      const instant = clock.now();
      act.answered.add(instant);
      return instant;
    },
  };
  RECORDING.set(recording, act);
  return recording;
}

/**
 * Run one act: `run` gets the clock it must hand the verb (the given one, recording into the act). Inside an open act
 * it joins that act (a nested verb shares the act's day); otherwise it opens one and closes it when `run` returns or
 * throws.
 */
export function inBookAct<T>(clock: Clock, run: (clock: Clock) => T): T {
  if (openAct !== undefined) return run(recordingClock(clock, openAct));
  const act: BookAct = { answered: new Set(), deciding: undefined };
  openAct = act;
  try {
    actObserver?.();
    return run(recordingClock(clock, act));
  } finally {
    openAct = undefined;
  }
}

/**
 * TEST SEAM: run `run` as a SEPARATE request would run, outside the open act (a dispatch inside it opens its own act
 * and cuts its own day), and restore the open act afterwards, on return and on throw. It models a second request that
 * arrives while an act waits on a synchronous port (see "A dispatch through the registry ..." above); no engine path
 * may call it, because a nested dispatch of the engine is part of the outer act.
 */
export function asSeparateRequest<T>(run: () => T): T {
  const outer = openAct;
  openAct = undefined;
  try {
    return run();
  } finally {
    openAct = outer;
  }
}

/** The instant a day is cut from: inside an act, a clock instant of the act is its deciding instant. */
function actInstant(instant: string): string {
  const act = openAct;
  if (act === undefined || !act.answered.has(instant)) return instant;
  if (act.deciding === undefined) act.deciding = instant;
  return act.deciding;
}

// --- A stored MOMENT that may be a bare day or an instant (critic r2 R2-1) -----------------------------------------
//
// Some columns hold whatever the person wrote: a bare day (`2027-01-01`, "on that day") or an instant
// (`2027-01-01T08:00:00Z`). Compared as text with a clock instant, a bare day loses to every instant of the same UTC day
// and wins over every instant of the day before: in a Zurich book at 23:30Z on 31.12 (00:30 on 01.01) the reminder
// "01.01" is not due yet. The rule: a bare day means the START of that book day, compared with the book's day of the
// clock; an instant is compared with the clock as a point in time. Under `time.zone = UTC` every helper below answers
// exactly what develop's text comparison (`stored <= asOf`) and its UTC-midnight epoch (`Date.parse(day + 'T00:00:00Z')`)
// answered, for every input.

const BARE_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A wall-clock reading without an offset (`2026-03-10T00:30`, seconds and a fraction optional). */
const WALL_CLOCK = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?$/;

/**
 * A written instant as the UTC instant it names in this book, for comparing points in time. Under `UTC` the value
 * passes through unchanged (develop compared the written text). In another zone an instant with its own offset is
 * re-written in `Z` form; a wall-clock reading without an offset is read in the BOOK's zone (the same reading
 * `bookDayOf` gives it: its written day), never in the machine's `TZ`. A bare day and an unreadable value pass through.
 */
export function bookInstantOf(ctx: WorkspaceContext, value: string): string {
  const zone = workZone(ctx);
  if (zone === 'UTC' || BARE_DAY.test(value)) return value;
  if (ZONED_INSTANT.test(value)) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? value : new Date(ms).toISOString();
  }
  const m = WALL_CLOCK.exec(value);
  if (m === null) return value;
  const [, day, hh, mm, ss, frac] = m as unknown as [string, string, string, string, string | undefined, string | undefined];
  if (!isCalendarDay(day) || day < '1000-01-01') return value;
  const fracMs = frac === undefined ? 0 : Number(frac.padEnd(3, '0'));
  const naive = Date.parse(`${day}T${hh}:${mm}:${ss ?? '00'}.000Z`);
  if (Number.isNaN(naive)) return value;
  return new Date(wallToUtcMs(zone, naive) + fracMs).toISOString();
}

/** The zone's offset (ms east of UTC) at an instant, to the second. */
function offsetAt(zone: string, ms: number): number {
  const seen = partsIn(zone, ms);
  return Date.parse(`${seen.date}T${seen.time}.000Z`) - ms;
}

/**
 * The UTC instant of a wall-clock reading in a zone (`naive`: the reading written as if it were UTC). The rule at a
 * daylight-saving change (Temporal's `compatible`, RFC 5545 3.3.5): a reading that does not exist (the spring gap,
 * 02:30 on 28.03.2027 in Zurich) is read with the offset BEFORE the change, so it lands as far past the gap as it was
 * into it (03:30 CEST); a reading that exists twice (the autumn fold, 02:30 on 31.10.2027) is the EARLIER one (CEST).
 */
function wallToUtcMs(zone: string, naive: number): number {
  const before = naive - offsetAt(zone, naive - 86_400_000);
  const after = naive - offsetAt(zone, naive + 86_400_000);
  const fits = (ms: number): boolean => ms + offsetAt(zone, ms) === naive;
  const a = fits(before);
  const b = fits(after);
  if (a && b) return Math.min(before, after); // the fold, or no change at all (both equal)
  if (a) return before;
  if (b) return after;
  return before; // the gap: the offset before the change
}

/**
 * Epoch ms of a stored moment: a bare day is the START of that book day (under `UTC` its UTC midnight, develop's
 * `Date.parse(day + 'T00:00:00Z')`), an instant the point it names (`bookInstantOf`).
 */
export function momentMs(ctx: WorkspaceContext, value: string): number {
  if (BARE_DAY.test(value)) return isCalendarDay(value) ? Date.parse(fromDayUtc(ctx, value)) : Date.parse(`${value}T00:00:00Z`);
  return Date.parse(bookInstantOf(ctx, value));
}

/** Epoch ms of the END of a stored moment: a bare day's last millisecond in the book, an instant itself. */
export function momentEndMs(ctx: WorkspaceContext, value: string): number {
  // The last day has no next day with a four-digit year: its naive UTC end, as for every zone before (an open end).
  if (BARE_DAY.test(value) && value >= '9999-12-31') return Date.parse(`${value}T23:59:59.999Z`);
  if (BARE_DAY.test(value) && isCalendarDay(value)) return momentMs(ctx, nextCalendarDay(value)) - 1;
  if (BARE_DAY.test(value)) return Date.parse(`${value}T00:00:00Z`) + 86_400_000 - 1; // not a calendar day: as before
  return momentMs(ctx, value);
}

/**
 * Has a stored moment (a bare day or an instant) been reached at `asOf`? A bare day is reached from the first instant
 * of that book day on, an instant from itself on. Under `UTC`: develop's `stored <= asOf`, exactly.
 */
export function momentReached(ctx: WorkspaceContext, stored: string, asOf: string): boolean {
  if (workZone(ctx) === 'UTC') return stored <= asOf;
  if (BARE_DAY.test(stored)) return stored <= bookDayOf(ctx, asOf);
  return momentMs(ctx, stored) <= momentMs(ctx, asOf);
}

/** Is stored moment `a` later than `b` (both a bare day or an instant)? Under `UTC`: develop's `a > b`, exactly. */
export function momentAfter(ctx: WorkspaceContext, a: string, b: string): boolean {
  if (workZone(ctx) === 'UTC') return a > b;
  return momentMs(ctx, a) > momentMs(ctx, b);
}

/** Today on the book's calendar: the day of `now` (the clock's instant unless the act already read it). */
export function bookToday(ctx: WorkspaceContext, now: string = ctx.clock.now()): string {
  return bookDayOf(ctx, now);
}

/** The book's month (`YYYY-MM`) of an instant. */
export function bookMonthOf(ctx: WorkspaceContext, instant: string): string {
  return bookDayOf(ctx, instant).slice(0, 7);
}

/** The book's year (`YYYY`) of an instant. */
export function bookYearOf(ctx: WorkspaceContext, instant: string): string {
  return bookDayOf(ctx, instant).slice(0, 4);
}

/** This month on the book's calendar (`YYYY-MM`). */
export function bookThisMonth(ctx: WorkspaceContext, now: string = ctx.clock.now()): string {
  return bookToday(ctx, now).slice(0, 7);
}

/** This year on the book's calendar (`YYYY`). */
export function bookThisYear(ctx: WorkspaceContext, now: string = ctx.clock.now()): string {
  return bookToday(ctx, now).slice(0, 4);
}

/**
 * The half-open UTC bounds `[from, to)` of a book year `YYYY`: what a SQL filter on a stored instant compares against,
 * so the instant column stays a plain string comparison (no stored column moves). Under `UTC` it is
 * `[YYYY-01-01T00:00:00.000Z, (YYYY+1)-01-01T00:00:00.000Z)`, the same rows `substr(x_at, 1, 4) = YYYY` selects.
 */
export function yearBoundsUtc(ctx: WorkspaceContext, year: string): { from: string; to: string } {
  const next = String(Number(year) + 1).padStart(4, '0');
  return { from: dayStartUtc(ctx, `${year}-01-01`), to: dayStartUtc(ctx, `${next}-01-01`) };
}

/**
 * The UTC instant from which a book day begins: `x_at >= fromDayUtc(ctx, day)` is "on or after that book day". An
 * open-ended sentinel below year 1000 (a report's `0000-01-01`) is its own naive UTC start, below every stored instant.
 */
export function fromDayUtc(ctx: WorkspaceContext, day: string): string {
  if (!isCalendarDay(day)) return legacyDayBound(day, 'from'); // not a day: the old `substr(x, 1, 10) >= ?`, exactly
  if (day < '1000-01-01') return `${day}T00:00:00.000Z`;
  return dayStartUtc(ctx, day);
}

/**
 * The bound that keeps develop's answer for a value that is not a calendar day (a caller's '2026-12', '2026-02-31' or
 * a full instant), so no reader changes for malformed input either. With `x` a stored Z instant and `c = x[0..10)`:
 * from side, `c >= v` is `x >= v` when `v` has at most ten characters, else `x >= v[0..10) + U+FFFF`; through side,
 * `c <= v` is `x < v` when `v` has fewer than ten characters, else `x < v[0..10) + U+FFFF` (stored instants carry
 * only ASCII after the day, below U+FFFF).
 */
function legacyDayBound(value: string, side: 'from' | 'through'): string {
  const keep = side === 'from' ? value.length <= 10 : value.length < 10;
  return keep ? value : `${value.slice(0, 10)}\uffff`;
}

/** A real `YYYY-MM-DD` calendar day (no 31 February). */
export function isCalendarDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day);
}

/** The UTC instant (ISO, `.000Z`) at which a local calendar day begins in a zone (DST-correct). */
export function dayStartInZone(zone: string, day: string): string {
  const naive = Date.parse(`${day}T00:00:00.000Z`);
  // Before year 1000 (an open-ended report sentinel, a typo) a day starts at its naive UTC midnight, as develop's
  // `substr(x, 1, 10)` compared it; no stored instant is that old (critic EBD-6).
  if (zone === 'UTC' || day < '1000-01-01') return new Date(naive).toISOString();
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

/**
 * The exclusive UTC upper bound for "through this local day, inclusive". The open-ended sentinel `9999-12-31` (and
 * anything past it) answers a string above every stored instant, since its next day has no four-digit year.
 */
export function throughDayUtc(ctx: WorkspaceContext, day: string): string {
  if (!isCalendarDay(day)) return legacyDayBound(day, 'through'); // not a day: the old `substr(x, 1, 10) <= ?`, exactly
  if (day >= '9999-12-31') return '9999-12-32';
  return dayStartUtc(ctx, nextCalendarDay(day));
}
