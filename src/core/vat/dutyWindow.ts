/**
 * THE DUTY WINDOW (A05 §2b.4, build 1): which days a return covers, and which bookings of OTHER days it takes.
 *
 * Every place that would judge a line by the date of its entry asks here instead: the return (its rows, the ledger side of the
 * comparison, the reductions), the regime of a line (`vatDays`), the period of a statement, the period list and the mark.
 *
 * TODAY THE WINDOW IS THE CALENDAR AND NOTHING ELSE: a booking counts on its own day, no period takes a booking of another day, a
 * listed period has the days of its label, and a span without a method has no return. US-A05.14 (start and end of the duty) and
 * US-A07.27 (a booking outside the duty) put their rule into `DUTY_RULES`; nobody opens the callers for it.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { filingPeriodsOfYear, monthsOfVatPeriod, periodOf } from './filingCalendar.js';

type FilingYear = ReturnType<typeof filingPeriodsOfYear>;

/** What a span takes and gives away beside the bookings dated in it, by entry. */
export interface CountedElsewhere {
  /** Posted entries dated outside the span that count in it. */
  readonly takes: readonly string[];
  /** Posted entries dated inside the span that count in another one. */
  readonly leaves: readonly string[];
}

/** The days and the months of a listed period, and the keys the list adds to it. */
export interface ListedPeriod {
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly months: readonly string[];
  /** Keys beside the period, e.g. «lateLines» and «lastDutyPeriod» once US-A07.27 lands. */
  readonly keys: Readonly<Record<string, unknown>>;
}

/**
 * What a rule about the duty may answer; undefined says nothing. The rules add up: a period in which the duty begins and ends takes the
 * bookings of both, and `listed` and `year` hand each rule what the one before left. A booking has one counting day, a span one answer
 * outside the duty: there the first rule that speaks counts. So a rule names a booking in `countedElsewhere` only where no rule before it
 * gives that booking a day; within one span a take wins over a leave.
 */
export interface DutyRule {
  readonly id: string;
  /** The last or first day of the duty for a booking dated outside it. */
  countingDay?(ctx: WorkspaceContext, entry: { readonly entry_id: string; readonly date: string }): string | undefined;
  countedElsewhere?(ctx: WorkspaceContext, periodStart: string, periodEnd: string): CountedElsewhere | undefined;
  /** The answer of a span whose days have no VAT method, instead of `needs_vat_config`. */
  outsideDuty?(ctx: WorkspaceContext, periodStart: string, periodEnd: string): Result | undefined;
  /** The days the duty leaves of a period. */
  listed?(ctx: WorkspaceContext, label: string, period: ListedPeriod): ListedPeriod | undefined;
  /** The periods of a year that is liable for a part only. */
  year?(ctx: WorkspaceContext, year: string, filing: FilingYear): FilingYear | undefined;
}

export const DUTY_RULES: DutyRule[] = [];

function ruled<T>(ask: (rule: DutyRule) => T | undefined): T | undefined {
  for (const rule of DUTY_RULES) {
    const answer = ask(rule);
    if (answer !== undefined) return answer;
  }
  return undefined;
}

/** The day a booking counts on: its own, or the day a rule says when it is dated outside the duty. */
export function countingDayOf(ctx: WorkspaceContext, entry: { readonly entry_id: string; readonly date: string }): string {
  return ruled((rule) => rule.countingDay?.(ctx, entry)) ?? entry.date;
}

export function countedElsewhere(ctx: WorkspaceContext, periodStart: string, periodEnd: string): CountedElsewhere {
  const found = DUTY_RULES.flatMap((rule) => rule.countedElsewhere?.(ctx, periodStart, periodEnd) ?? []);
  return { takes: [...new Set(found.flatMap((f) => f.takes))], leaves: [...new Set(found.flatMap((f) => f.leaves))] };
}

/**
 * The bookings a span COUNTS, as one SQL condition over the `journal_entry` alias, with its parameters. Every read of a return uses
 * it, so the form, the ledger side and the reductions cannot select different bookings. The caller scopes the workspace beside it.
 */
export function countedIn(ctx: WorkspaceContext, alias: string, periodStart: string, periodEnd: string): { sql: string; params: string[] } {
  const { takes, leaves } = countedElsewhere(ctx, periodStart, periodEnd);
  let sql = `${alias}.date >= ? AND ${alias}.date <= ?`;
  const params = [periodStart, periodEnd];
  if (leaves.length > 0) {
    sql += ` AND ${alias}.id NOT IN (SELECT value FROM json_each(?))`;
    params.push(JSON.stringify(leaves));
  }
  if (takes.length > 0) {
    sql = `(${sql}) OR ${alias}.id IN (SELECT value FROM json_each(?))`;
    params.push(JSON.stringify(takes));
  }
  return { sql: `(${sql})`, params };
}

/** What a span whose days have no VAT method answers instead of `needs_vat_config`, or undefined. */
export function returnOutsideDuty(ctx: WorkspaceContext, periodStart: string, periodEnd: string): Result | undefined {
  return ruled((rule) => rule.outsideDuty?.(ctx, periodStart, periodEnd));
}

/** The period a label names, with the days the duty leaves of it. Null for a label that is none. */
export function listedPeriod(ctx: WorkspaceContext, label: string): ListedPeriod | null {
  if (monthsOfVatPeriod(label) === null) return null;
  const { periodStart, periodEnd, months } = periodOf(label)!;
  const calendar: ListedPeriod = { periodStart, periodEnd, months, keys: {} };
  return DUTY_RULES.reduce<ListedPeriod>((period, rule) => rule.listed?.(ctx, label, period) ?? period, calendar);
}

/** The filing periods of a year as `vat_periods` lists them and `vat_mark_filed` accepts them. */
export function listedYear(ctx: WorkspaceContext, year: string): FilingYear {
  return DUTY_RULES.reduce<FilingYear>((filing, rule) => rule.year?.(ctx, year, filing) ?? filing, filingPeriodsOfYear(ctx, year));
}
