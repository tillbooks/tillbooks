/**
 * THE ONE SOURCE OF THE MWST DUE DATE (r-due-calendar, 12.12.2026; the rule became a setting after the critic
 * of the same day). Every reader of "when is this MWST period's return and payment due" calls
 * `vatStatutoryDueDate` with the workspace's rule (`vat.due_rule`, read at ONE place: `vatDueRuleOf` in
 * `./dueRule.ts`): the G22 checklist deadlines (`checklists/deadlines.ts`, rules `vat_filing_60` and
 * `vat_payment_60`), the A07 period list (`vat_periods`), the extension verb, the Übersicht attention row and
 * the A40 liquidity forecast (`liquidity/vat.ts`). No other module computes it.
 *
 * THE TWO READINGS, AND WHY THEY ARE A SETTING. MWSTG Art. 71 Abs. 1 and Art. 86 Abs. 1 say "innert 60 Tagen
 * nach Ablauf der Abrechnungsperiode". The ESTV's pages, read 12.12.2026, do not settle how that falls on the
 * calendar:
 *  - https://www.estv.admin.ch/de/mwst-bezahlen gives the example "1. Quartal (fällig am 31. Mai)", a month
 *    end (period end + 60 days is 30.05.); the same page's FAQ counts Verfall for default interest as the
 *    period end + 60 days.
 *  - https://www.estv.admin.ch/de/mwst-jahresabstimmung: "in der Regel 60 Tage nach Ablauf der Steuerperiode
 *    bzw. der 28. Februar des Folgejahres"; https://www.estv.admin.ch/de/mwst-jaehrliche-abrechnung-2025:
 *    "bis Ende Februar".
 * The month-end reading (`estv_calendar`) gives 31.05., 31.08., 30.11., 28./29.02.; the literal 60 days
 * (`days_60`, this engine until 12.12.2026) gives 30.05., 29.08., 29.11. and 01.03. in a common year. They
 * disagree for Q1 to Q3 (month end 1 to 2 days LATER) and for Q4 of a common year (60 days 1 day LATER).
 *
 * THE DEFAULT IS `earliest`: the earlier of the two, so the date shown is never later than either reading.
 * A later date is the direction that costs default interest (Art. 87); an earlier one costs a day of notice.
 *
 * WEEKENDS AND HOLIDAYS ARE NOT SHIFTED. A due date on a Saturday stays on Saturday, again the earlier, safe
 * direction (Art. 20 Abs. 3 VwVG may let a filing move to the next working day; TILL does not count on it).
 *
 * Interest (Art. 87 Abs. 1 MWSTG): default interest runs from this statutory date. An ESTV extension of the
 * FILING date does not move it, and does not move the payment date, which is why `vat_periods` keeps both.
 *
 * A leaf module: no imports, pure, ISO days in UTC so no DST boundary moves a day.
 */

/** `vat.due_rule`: how the "60 days" of Art. 71 and 86 fall on the calendar (see the module comment). */
export type VatDueRule = 'earliest' | 'estv_calendar' | 'days_60';
export const VAT_DUE_RULES: readonly VatDueRule[] = ['earliest', 'estv_calendar', 'days_60'];
export const VAT_DUE_RULE_DEFAULT: VatDueRule = 'earliest';

/** The last day of `year`-`month` (month 1..12), as an ISO day. */
function lastDayOf(year: number, month: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/** `periodEnd` + 60 days (ISO days, UTC). */
function plus60(periodEnd: string): string {
  const [y, m, d] = periodEnd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + 60 * 86_400_000).toISOString().slice(0, 10);
}

/** The last day of the second calendar month after `periodEnd`'s month. */
function monthEndPlus2(periodEnd: string): string {
  const [y, m] = periodEnd.split('-').map(Number) as [number, number];
  const total = y * 12 + (m - 1) + 2;
  return lastDayOf(Math.floor(total / 12), (total % 12) + 1);
}

/**
 * The statutory due date of the MWST return and payment of a period ending on `periodEnd` (an ISO day), by
 * `rule` (the workspace's `vat.due_rule`; `earliest` when not given). Never shifted off a weekend.
 */
export function vatStatutoryDueDate(periodEnd: string, rule: VatDueRule = VAT_DUE_RULE_DEFAULT): string {
  const calendar = monthEndPlus2(periodEnd);
  if (rule === 'estv_calendar') return calendar;
  const literal = plus60(periodEnd);
  if (rule === 'days_60') return literal;
  return literal < calendar ? literal : calendar;
}

/**
 * The FILING date in force: a recorded ESTV extension when it lies after the statutory date, else the statutory
 * date. Computed at read time from the current rule, never stored (critic of 12.12.2026, round 2): an extension
 * recorded under one rule that is no longer later under another falls back to the statutory date.
 */
export function vatFilingDueDate(statutoryDueDate: string, extendedUntil: string | null): string {
  return extendedUntil !== null && extendedUntil > statutoryDueDate ? extendedUntil : statutoryDueDate;
}

/** A strict ISO calendar day: the shape AND a real date (2026-02-30 is refused). */
export function isRealIsoDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The due-date state a period list shows: overdue, due soon, extended, or nothing to say. */
export type VatDueState = 'overdue' | 'due_soon' | 'extended' | null;

/** Whole days from `from` to `to` (ISO days; negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  const at = (d: string): number => {
    const [y, m, dd] = d.split('-').map(Number) as [number, number, number];
    return Date.UTC(y, m - 1, dd);
  };
  return Math.round((at(to) - at(from)) / 86_400_000);
}

/**
 * The state of one period's due date on `asOf` (an ISO day). A filed period has none (it is done).
 *
 * The STATUTORY date leads (critic of 12.12.2026, class 1): an ESTV extension covers the filing only; the
 * payment stays due on the statutory date and default interest runs from it. So:
 *  - after the statutory date: `extended` while a recorded extension still runs (its hover says from when
 *    default interest runs), `overdue` after the extension or without one;
 *  - on or before it: `due_soon` inside `windowDays` of the STATUTORY date (the payment is due then, extension
 *    or not), else `extended` when one is recorded, else null.
 */
export function vatDueState(input: {
  statutoryDueDate: string;
  extendedUntil: string | null;
  filed: boolean;
  asOf: string;
  windowDays: number;
}): VatDueState {
  if (input.filed) return null;
  if (input.asOf > input.statutoryDueDate) {
    return input.extendedUntil !== null && input.asOf <= input.extendedUntil ? 'extended' : 'overdue';
  }
  if (daysBetween(input.asOf, input.statutoryDueDate) <= input.windowDays) return 'due_soon';
  if (input.extendedUntil !== null) return 'extended';
  return null;
}
