/**
 * A10 US-A10.15 (owner, 02.12.2026), CONTINUING NUMBER RANGES ("Nummernkreise fortsetzen"): the one module that
 * hands out a document number, and the start number a book may continue its series from.
 *
 * THE SERIES. One per document type and calendar year of the issue (D32): `R-2026-0001` (Rechnung), `O` (Offerte),
 * `A` (Auftrag), `G` (Gutschrift). Its counter is the `document_number_seq` row `(workspace, type, year)`, consumed
 * only inside the issue transaction, so a refused or rolled-back issue spends nothing (gap-free).
 *
 * THE START. `documents.number_start.<type>` (registry, default 1) is a FLOOR for the next number of that type:
 * `next = max(counter, start)`. So a company that already issued R-2026-0346 elsewhere sets the invoice start to
 * 347 and TILL's next invoice is R-2026-0347, then 0348, 0349, ... A start at or below the counter changes
 * nothing; a start past it jumps the series forward once (the jump is the audited settings change).
 *
 * THE YEAR BOUNDARY (coordinator decision 02.12.2026, the D32 reset kept): the counter is per calendar year of
 * the issue, as it was, and a start holds ONLY for the year it was set in. The year is STORED with the start when
 * it is set (critic r2 S1): `recordNumberStart`, the setting's `afterChange`, writes `document_number_start` (type,
 * year, start) with the document-zone year of that moment, so a later switch of `time.zone` never re-reads a start
 * into another year. Once that year is over the start LAPSES (`numberStartLapsed`, wired as the rule's `lapsed`
 * in `settings/settings.ts`): the settings layer reads the row as absent, so the default 1 is in force again and
 * a new year begins at 0001. A person who wants the new year to continue from a number sets it in that year,
 * the same value as last year included (against a lapsed row that is a real change, not a no-op).
 *
 * THE RULES a change of the start is judged by (`refuseNumberStartSetting`, wired in `settings/settings.ts`):
 *  - FORWARD ONLY. The start must be ABOVE the highest number already used in this year's series (TILL's counter,
 *    and any document of the type, a migrated one included, whose number reads in the series' own form). A lower
 *    one is refused `number_start_below_issued`. Setting the value already in force is never refused (no-op).
 *  - AN AUDITED REASON when the book follows a migration (a migration plan, or a migrated document) or when the
 *    new start skips numbers after ones already issued this year (a visible gap): refused `reason_required`
 *    without one. Every change is in the settings history either way (who, when, from, to, the reason).
 *
 * UNIQUE BY CONSTRUCTION. `nextDocumentNumber` never hands out a number a document of this workspace already
 * carries (a migrated open item can hold `R-2026-0350` verbatim): it steps past it. The numbers it steps past are
 * used ones, so the series as a whole (migrated and native together) stays without holes. And a number once
 * written is never changed or deleted: the triggers in `./schema.ts` (`document_number_immutable`) and the
 * forward-only counter (`document_number_seq_forward`) hold it at the storage layer.
 *
 * §H-TENANT: every statement is scoped by `ctx.workspaceId`; a start of one book never moves another's series.
 */

import { bookToday as readToday } from '../time/day.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { bookThisYear, bookYearOf, dayInZone, TIME_ZONES, workZone } from '../time/day.js';

/** The four document types A10 numbers (restated from `document.ts`'s `DOCUMENT_TYPES`; asserted equal in tests). */
export const NUMBERED_DOCUMENT_TYPES = ['invoice', 'quote', 'order', 'credit_note'] as const;
export type NumberedDocumentType = (typeof NUMBERED_DOCUMENT_TYPES)[number];

/** The number-mask prefix per type (D32): R Rechnung, O Offerte, A Auftrag, G Gutschrift. */
export const NUMBER_PREFIX: Readonly<Record<NumberedDocumentType, string>> = {
  invoice: 'R',
  quote: 'O',
  order: 'A',
  credit_note: 'G',
};

/** The settings key of a type's start number (`src/core/settings/registry.ts`, area A10). */
export const NUMBER_START_KEY: Readonly<Record<NumberedDocumentType, string>> = {
  invoice: 'documents.number_start.invoice',
  quote: 'documents.number_start.quote',
  order: 'documents.number_start.order',
  credit_note: 'documents.number_start.credit_note',
};

/** The highest start the registry allows (six digits, the spec's bound). */
export const NUMBER_START_MAX = 999999;

/** The counter's width in the formatted number; a larger counter grows past it (padStart never truncates). */
const COUNTER_WIDTH = 4;

export function formatDocumentNumber(type: NumberedDocumentType, year: string, value: number): string {
  return `${NUMBER_PREFIX[type]}-${year}-${String(value).padStart(COUNTER_WIDTH, '0')}`;
}

/** The type a start key names, or null for any other key. */
export function typeOfNumberStartKey(key: string): NumberedDocumentType | null {
  for (const type of NUMBERED_DOCUMENT_TYPES) if (NUMBER_START_KEY[type] === key) return type;
  return null;
}

function isNumberedType(type: string): type is NumberedDocumentType {
  return (NUMBERED_DOCUMENT_TYPES as readonly string[]).includes(type);
}

/**
 * The calendar day (`YYYY-MM-DD`) of an instant in the book's ONE zone, `time.zone` (`Europe/Zurich` by default,
 * D239; critic r2 S2: documents and time tracking read the same setting, so billable time and its invoice never
 * fall on different days). A document's issue date, the year its number counts in, and the year a start number is
 * set for are all this day, cut by the shared helper (`src/core/time/day.ts`). MWSTG Art. 26 Abs. 2.
 */
export function documentDayOf(ctx: WorkspaceContext, instant: string): string {
  return dayInZone(workZone(ctx), instant);
}

/**
 * A caller-given instant the sales verbs accept: date, time and an explicit offset (`Z` or `+hh:mm`). Without the
 * offset Date.parse reads it in the HOST's zone, neither UTC nor the book's, so a verb refuses it
 * (`instant_without_offset`, the rule A12 applies to `asOf`). A bare `YYYY-MM-DD` is a day, not an instant.
 */
export const INSTANT_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Today on the book's calendar: the chokepoint's `bookToday` (`src/core/time/day.ts`), re-exported for the sales
 * modules that import it from here. Since engine-book-day (12.12.2026) every act in the engine, orders, Lieferscheine,
 * stock and the year-end accrual included, dates on this one day.
 */
export { bookToday } from '../time/day.js';

/** One act has one day: today on the book's calendar, read when the act first needs it and never twice. */
export function dayOfAct(ctx: WorkspaceContext): () => string {
  let day: string | undefined;
  return () => (day ??= readToday(ctx));
}

/**
 * The year of `now` in the document zone: the year the next issue numbers in. Takes the act's instant (critic r2
 * R2-2): a helper that derives a year never reads the clock itself.
 */
function currentYear(ctx: WorkspaceContext, now: string): string {
  return bookThisYear(ctx, now);
}

function counterOf(ctx: WorkspaceContext, type: NumberedDocumentType, year: string): number | null {
  const row = ctx.store.db
    .prepare('SELECT next_value FROM document_number_seq WHERE workspace_id = ? AND type = ? AND year = ?')
    .get(ctx.workspaceId, type, year) as { next_value: number } | undefined;
  return row?.next_value ?? null;
}

/**
 * The highest counter value a document of this type carries in this year's series form (`R-2026-0347` gives
 * 347), any origin, or 0. A number in another form (a migrated `RE-00347`) is not in the series and cannot
 * collide with it, so it does not count. Read off the stored numbers, never trusted to the counter alone.
 */
function highestStoredInSeries(ctx: WorkspaceContext, type: NumberedDocumentType, year: string): { value: number; number: string | null } {
  const head = `${NUMBER_PREFIX[type]}-${year}-`;
  const rows = ctx.store.db
    .prepare('SELECT number FROM document WHERE workspace_id = ? AND type = ? AND number IS NOT NULL AND substr(number, 1, ?) = ?')
    .all(ctx.workspaceId, type, head.length, head) as { number: string }[];
  let best = { value: 0, number: null as string | null };
  for (const { number } of rows) {
    const tail = number.slice(head.length);
    if (!/^[0-9]+$/.test(tail)) continue;
    const value = Number(tail);
    if (Number.isSafeInteger(value) && value > best.value) best = { value, number };
  }
  return best;
}

/**
 * The highest number already USED in a type's series for a year: the larger of TILL's counter (next - 1) and
 * any stored document number in the series' form. 0 when the series has used nothing.
 */
export function highestUsedNumber(ctx: WorkspaceContext, type: NumberedDocumentType, year: string): { value: number; number: string | null } {
  const counter = counterOf(ctx, type, year);
  const fromCounter = counter === null ? 0 : counter - 1;
  const stored = highestStoredInSeries(ctx, type, year);
  if (stored.value >= fromCounter) return stored;
  return { value: fromCounter, number: formatDocumentNumber(type, year, fromCounter) };
}

/**
 * The numbers from `from` on that this book holds in a type's series for a year, apart by who gave them (G04 item 17):
 * TILL (a native document, and the last number its counter spent) or another system (a migrated open item, G21).
 */
export function numbersInSeries(ctx: WorkspaceContext, type: NumberedDocumentType, year: string, from: number): { given: Set<number>; imported: Set<number> } {
  const head = `${NUMBER_PREFIX[type]}-${year}-`;
  const rows = ctx.store.db
    .prepare('SELECT number, origin FROM document WHERE workspace_id = ? AND type = ? AND number IS NOT NULL AND substr(number, 1, ?) = ?')
    .all(ctx.workspaceId, type, head.length, head) as { number: string; origin: string }[];
  const given = new Set<number>();
  const imported = new Set<number>();
  for (const { number, origin } of rows) {
    const value = /^[0-9]+$/.test(number.slice(head.length)) ? Number(number.slice(head.length)) : NaN;
    if (Number.isSafeInteger(value) && value >= from) (origin === 'migrated' ? imported : given).add(value);
  }
  const spent = (counterOf(ctx, type, year) ?? 1) - 1;
  if (spent >= from && !imported.has(spent)) given.add(spent);
  return { given, imported };
}

/** Does a document of this type already carry `number` in this book? (Unique per type, coordinator 02.12.2026.) */
function numberTaken(ctx: WorkspaceContext, type: NumberedDocumentType, number: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT 1 AS x FROM document WHERE workspace_id = ? AND type = ? AND number = ? LIMIT 1')
      .get(ctx.workspaceId, type, number) !== undefined
  );
}

/**
 * Record the start now in force for the key's type, under the year it holds for: the document-zone year of THIS
 * moment, stored explicitly (critic r2 S1). Runs as the setting's `afterChange`, inside the change's own
 * transaction, once per accepted set or reset; a reset stores the default 1. A later zone switch never moves a
 * stored start into another year, because the year is no longer derived from the row's `updated_at`.
 */
export function recordNumberStart(ctx: WorkspaceContext, key: string, now: string): void {
  const type = typeOfNumberStartKey(key);
  if (type === null) return;
  const year = bookYearOf(ctx, now);
  const row = ctx.store.db
    .prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?')
    .get(ctx.workspaceId, key) as { value_json: string } | undefined;
  const start = row === undefined ? 1 : startFromJson(row.value_json);
  ctx.store.db
    .prepare(
      `INSERT INTO document_number_start (workspace_id, type, year, start, set_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, type, year) DO UPDATE SET start = excluded.start, set_at = excluded.set_at`,
    )
    .run(ctx.workspaceId, type, year, start, now);
}

/**
 * Has the stored start of `key` lapsed? True unless a start was recorded for the year the next issue numbers in:
 * a start holds for its own (stored) year only (coordinator decision 02.12.2026, critic r2 S1).
 */
export function numberStartLapsed(ctx: WorkspaceContext, key: string, now: string): boolean {
  const type = typeOfNumberStartKey(key);
  if (type === null) return false;
  return storedStart(ctx, type, currentYear(ctx, now)) === undefined;
}

/** A stored start value, or 1 when it does not fit the registry bounds (a read never throws). */
function startFromJson(json: string): number {
  let start: unknown;
  try {
    start = JSON.parse(json);
  } catch {
    return 1;
  }
  return typeof start === 'number' && Number.isSafeInteger(start) && start >= 1 && start <= NUMBER_START_MAX ? start : 1;
}

function storedStart(ctx: WorkspaceContext, type: NumberedDocumentType, year: string): number | undefined {
  const row = ctx.store.db
    .prepare('SELECT start FROM document_number_start WHERE workspace_id = ? AND type = ? AND year = ?')
    .get(ctx.workspaceId, type, year) as { start: number } | undefined;
  if (row === undefined) return undefined;
  return Number.isSafeInteger(row.start) && row.start >= 1 && row.start <= NUMBER_START_MAX ? row.start : 1;
}

/**
 * The start that holds for `year`'s series of a type: the start stored for that year, else the default 1.
 * CLOCK-FREE (critic r1 blocker): it decides against the year it is handed, never a fresh clock read, so the
 * issue path (which reads the clock once and numbers in that year) and this floor can never disagree about the
 * year, not even across midnight on 31 December. ZONE-FREE (critic r2 S1): the year was stored when the start
 * was set, so a zone switch afterwards cannot move it.
 */
export function numberStartOf(ctx: WorkspaceContext, type: NumberedDocumentType, year: string): number {
  return storedStart(ctx, type, year) ?? 1;
}

/**
 * The `time.zone` rule (critic r2 S1b, narrowed by critic r3): a switch of the book's zone never moves the document
 * day backwards past a day the book already issued on. It is refused `zone_change_backdates` only when BOTH hold:
 * the new zone's today (at this moment) is earlier than the current zone's today, AND it is earlier than the latest
 * issue day of a NATIVELY numbered document (31.12. 23:20Z: R-2027-0001 dated 2027-01-01 in Zurich, a UTC switch
 * would date R-2027-0002 on 2026-12-31). A switch that keeps today or moves it forward (UTC back to Zurich) is never
 * refused, and a migrated open item's source date (G21, possibly in the future) never holds a switch back: the series
 * the issue path dates is the native one. A switch to the zone in force is no switch.
 */
export function refuseZoneChangeBackdates(ctx: WorkspaceContext, key: string, value: unknown, now: string): Err | null {
  if (typeof value !== 'string' || !(TIME_ZONES as readonly string[]).includes(value)) return null;
  const current = workZone(ctx);
  if (value === current) return null;
  const today = dayInZone(value, now);
  if (today >= dayInZone(current, now)) return null; // today stays or moves forward: nothing can be backdated
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(issue_date) AS latest FROM document
        WHERE workspace_id = ? AND number IS NOT NULL AND issue_date IS NOT NULL AND origin = 'native'
          AND type IN ('invoice', 'quote', 'order', 'credit_note')`,
    )
    .get(ctx.workspaceId) as { latest: string | null } | undefined;
  const latest = row?.latest ?? null;
  if (latest === null || today >= latest) return null;
  return err('zone_change_backdates', {
    key,
    value,
    today,
    latestIssueDay: latest,
    reason: `in ${value} today is ${today}, before ${latest}, the latest issue day of a document in this book: the next document would be dated before it. Switch once ${value} has reached ${latest}.`,
  }) as Err;
}

/** The value the next issue of this type would take, WITHOUT consuming it (the read's preview and the writer's step). */
export function nextDocumentValue(ctx: WorkspaceContext, type: NumberedDocumentType, year: string): number {
  let value = Math.max(counterOf(ctx, type, year) ?? 1, numberStartOf(ctx, type, year));
  while (numberTaken(ctx, type, formatDocumentNumber(type, year, value))) value += 1;
  return value;
}

/**
 * Consume the next gap-free number for a type/year (D32, US-A10.15). Runs inside the issue transaction, so a
 * rolled-back issue leaves the counter untouched: the number is spent only on a committed issue. The counter
 * only ever moves forward (also a storage trigger).
 */
export function nextDocumentNumber(ctx: WorkspaceContext, type: string, year: string): string {
  if (!isNumberedType(type)) throw new Error(`documentNumbering: '${type}' is not a numbered document type`);
  const value = nextDocumentValue(ctx, type, year);
  const existing = counterOf(ctx, type, year);
  if (existing === null) {
    ctx.store.db
      .prepare('INSERT INTO document_number_seq (workspace_id, type, year, next_value) VALUES (?, ?, ?, ?)')
      .run(ctx.workspaceId, type, year, value + 1);
  } else {
    ctx.store.db
      .prepare('UPDATE document_number_seq SET next_value = ? WHERE workspace_id = ? AND type = ? AND year = ?')
      .run(value + 1, ctx.workspaceId, type, year);
  }
  return formatDocumentNumber(type, year, value);
}

/** True when this book follows a migration: it holds a migration plan or a migrated document. */
export function bookFollowsMigration(ctx: WorkspaceContext): boolean {
  const plan = ctx.store.db.prepare('SELECT 1 AS x FROM migration_plan WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId);
  if (plan !== undefined) return true;
  return ctx.store.db.prepare("SELECT 1 AS x FROM document WHERE workspace_id = ? AND origin = 'migrated' LIMIT 1").get(ctx.workspaceId) !== undefined;
}

/**
 * The settings rule of the four start keys (wired in `settings/settings.ts`). Judges the value a change would
 * leave in force, against this year's series, before anything is written.
 */
export function refuseNumberStartSetting(ctx: WorkspaceContext, key: string, value: unknown, reason: string, now: string): Err | null {
  const type = typeOfNumberStartKey(key);
  if (type === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null; // the schema already judged it
  const year = currentYear(ctx, now); // the act's instant: every judgement below is about this one year
  const inForce = numberStartOf(ctx, type, year);
  if (value === inForce) return null; // the value in force: a no-op, answered `changed: false`
  const used = highestUsedNumber(ctx, type, year);
  // Critic r1 minor: back to the default once the series has run past the start in force changes nothing (the
  // next number stays used + 1 either way), so that reset is not refused. A lower start that WOULD pull the next
  // number back (the start still ahead of the series) stays refused.
  const resetChangesNothing = value === 1 && inForce <= used.value + 1;
  if (value <= used.value && !resetChangesNothing) {
    return err('number_start_below_issued', {
      key,
      value,
      year,
      highestIssued: used.value,
      highestNumber: used.number,
      minimum: used.value + 1,
      reason: 'a start may only move forward past the highest number already used in this year\'s series',
    }) as Err;
  }
  const leavesGap = used.value > 0 && value > used.value + 1;
  const migrated = bookFollowsMigration(ctx);
  if ((leavesGap || migrated) && reason.trim().length === 0) {
    return err('reason_required', {
      key,
      value,
      why: migrated ? 'after_migration' : 'leaves_gap',
      reason: migrated
        ? 'this book follows a migration: say why the series continues from this number'
        : 'this start skips numbers after ones already issued this year: say why',
    }) as Err;
  }
  return null;
}

/** One series as `list_number_ranges` shows it. */
export type NumberRangeView = {
  type: NumberedDocumentType;
  prefix: string;
  year: string;
  settingKey: string;
  /** The start in force this year (`documents.number_start.<type>`; 1 once last year's start lapsed). */
  start: number;
  /** The highest number already used in this year's series, or null when none is. */
  highestIssued: number | null;
  highestNumber: string | null;
  /** What the next issue of this type would be numbered, today (nothing is consumed). */
  nextNumber: string;
  /** The smallest start a change may set now. */
  minimumStart: number;
  /**
   * The migration's hint, never applied by itself: the highest SOURCE number among this year's migrated
   * documents of the type (stored verbatim by G21), and the start that would continue after its trailing
   * digits. A lower bound only: a paid invoice is not migrated as an open item. Null when there is none.
   */
  migrated: { highestNumber: string; suggestedStart: number } | null;
};

/** What `list_number_ranges` answers (a type alias, so it stays assignable to the open `Ok`). */
export type NumberRangesOk = {
  year: string;
  followsMigration: boolean;
  ranges: NumberRangeView[];
};

function migratedHint(ctx: WorkspaceContext, type: NumberedDocumentType, year: string, minimum: number): NumberRangeView['migrated'] {
  const rows = ctx.store.db
    .prepare(
      `SELECT number FROM document
        WHERE workspace_id = ? AND type = ? AND origin = 'migrated' AND number IS NOT NULL AND substr(COALESCE(issue_date, ''), 1, 4) = ?`,
    )
    .all(ctx.workspaceId, type, year) as { number: string }[];
  let best: { highestNumber: string; value: number } | null = null;
  for (const { number } of rows) {
    const m = /(?<![0-9])([0-9]+)\s*$/.exec(number);
    if (m === null) continue;
    const value = Number(m[1]);
    if (!Number.isSafeInteger(value)) continue;
    if (best === null || value > best.value) best = { highestNumber: number, value };
  }
  if (best === null) return null;
  const suggested = Math.min(Math.max(best.value + 1, minimum), NUMBER_START_MAX);
  return { highestNumber: best.highestNumber, suggestedStart: suggested };
}

/** `list_number_ranges`: every series of this year, its start, what is used and what comes next. Writes nothing. */
export function listNumberRanges(ctx: WorkspaceContext): Result<NumberRangesOk> {
  const year = currentYear(ctx, ctx.clock.now()); // a read: its one clock read
  const ranges = NUMBERED_DOCUMENT_TYPES.map((type): NumberRangeView => {
    const used = highestUsedNumber(ctx, type, year);
    const minimum = used.value + 1;
    return {
      type,
      prefix: NUMBER_PREFIX[type],
      year,
      settingKey: NUMBER_START_KEY[type],
      start: numberStartOf(ctx, type, year),
      highestIssued: used.value === 0 ? null : used.value,
      highestNumber: used.value === 0 ? null : used.number,
      nextNumber: formatDocumentNumber(type, year, nextDocumentValue(ctx, type, year)),
      minimumStart: minimum,
      migrated: migratedHint(ctx, type, year, minimum),
    };
  });
  return ok<NumberRangesOk>({ year, followsMigration: bookFollowsMigration(ctx), ranges });
}
