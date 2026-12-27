/**
 * D296 (A24 US-A24.9, US-A24.21): WAGE DETAIL NEVER ENTERS THE GENERAL LEDGER under `payroll.gl_detail = summary`.
 *
 * The setting is read here, once, by every payroll posting. Under `per_person` (the default, today) nothing in this
 * module is used and every posting is as before. Under `summary`:
 *  - a wage journal posts ONE line per account (and per cost centre where the lines carry one), the net of the
 *    provider's lines on it (`summaryLines`), so a file with one line per person posts one amount per account;
 *  - the entry text comes from the CLOSED marker set below, built from a month only, never from a caller string
 *    or an employee field: a caller's description, reference or reason stays on the payroll record.
 *
 * A leaf module: it imports only the settings reader and the context type.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

export type PayrollGlDetail = 'per_person' | 'summary';

/** The workspace's choice (`payroll.gl_detail`, default `per_person`). */
export function payrollGlDetail(ctx: WorkspaceContext): PayrollGlDetail {
  return getSetting<PayrollGlDetail>(ctx, 'payroll.gl_detail') === 'summary' ? 'summary' : 'per_person';
}

/** `2026-12` (or a date `2026-12-25`) as the marker's `12/2026`. */
function monthLabel(isoMonthOrDate: string): string {
  const y = isoMonthOrDate.slice(0, 4);
  const m = isoMonthOrDate.slice(5, 7);
  return `${m}/${y}`;
}

/**
 * A calendar period, the only shape a settlement's `period` may take under `summary` (SR-C, A24 US-A24.87): a year
 * (`2026`), a month (`2026-11`), a quarter (`2026-Q4`) or a half year (`2026-H2`). Anything else is free text, which
 * may name a person.
 */
export const CALENDAR_PERIOD = /^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]|H[12]))?$/;

/** Whether `period` is a calendar period (`CALENDAR_PERIOD`). */
export function isCalendarPeriod(period: unknown): period is string {
  return typeof period === 'string' && CALENDAR_PERIOD.test(period);
}

/**
 * THE CLOSED MARKER SET of a summary posting. Each takes a month (`YYYY-MM` or a date) and nothing else, so no
 * template slot can carry a caller string or a person.
 */
export const SUMMARY_MARKER = Object.freeze({
  wageJournal: (month: string): string => `Lohn ${monthLabel(month)}`,
  wageJournalReversal: (month: string): string => `Storno Lohn ${monthLabel(month)}`,
  advance: (): string => 'Lohnvorschuss',
  // `head` is the module's own kind and insurer label; a period joins only in a calendar shape (`2026`, `2026-11`,
  // `2026-Q4`), since the field is free text.
  settlement: (head: string, period: string | undefined): string => (isCalendarPeriod(period) ? `${head} ${period}` : head),
  // Lohn US-Q02.9 (slice L1): the claim of a negative net and its settlement. A month slot only, in every
  // `payroll.gl_detail` value (a new posting has no today to keep); the person stays on the claim row.
  netClaim: (month: string): string => `Lohnforderung ${monthLabel(month)}`,
  claimPaid: (month: string): string => `Lohnforderung beglichen ${monthLabel(month)}`,
  claimWrittenOff: (month: string): string => `Lohnforderung abgeschrieben ${monthLabel(month)}`,
});

/** Whether an entry text is a wage-journal summary marker (a reversal of a summary entry stays a summary). */
export function isWageJournalSummaryText(description: string | null): boolean {
  return description !== null && /^Lohn \d{2}\/\d{4}$/.test(description);
}

export interface SummaryLineInput {
  accountId: string;
  accountNumber: string;
  debitMinor: number;
  creditMinor: number;
  costCenterId: string | null;
  costCenter: string | null;
}

export interface SummaryLine {
  accountId: string;
  accountNumber: string;
  debitMinor: number;
  creditMinor: number;
  costCenterId: string | null;
  costCenter: string | null;
}

/**
 * The run's lines netted per account and cost centre, in the order each account first appears. A pair that nets to
 * zero posts no line. The total debit minus credit is unchanged, so a balanced run stays balanced to the Rappen.
 */
export function summaryLines(lines: readonly SummaryLineInput[]): SummaryLine[] {
  const order: string[] = [];
  const byKey = new Map<string, SummaryLine & { net: number }>();
  for (const l of lines) {
    const key = `${l.accountId}\u0000${l.costCenterId ?? ''}`;
    let acc = byKey.get(key);
    if (acc === undefined) {
      acc = { accountId: l.accountId, accountNumber: l.accountNumber, costCenterId: l.costCenterId, costCenter: l.costCenter, debitMinor: 0, creditMinor: 0, net: 0 };
      byKey.set(key, acc);
      order.push(key);
    }
    acc.net += l.debitMinor - l.creditMinor;
  }
  const out: SummaryLine[] = [];
  for (const key of order) {
    const a = byKey.get(key) as SummaryLine & { net: number };
    if (a.net === 0) continue;
    out.push({
      accountId: a.accountId,
      accountNumber: a.accountNumber,
      costCenterId: a.costCenterId,
      costCenter: a.costCenter,
      debitMinor: a.net > 0 ? a.net : 0,
      creditMinor: a.net < 0 ? -a.net : 0,
    });
  }
  return out;
}
