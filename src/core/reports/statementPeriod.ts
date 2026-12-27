/**
 * The period of a statement, as plain calendar arithmetic (A08 §11, F01 §0b). Pure: no database, no clock. The
 * engine resolves a saved statement with it and the Studio's period menu imports the same functions, so «letztes
 * Quartal» means the same two dates in the file, on the screen and for an agent.
 *
 * A year is the workspace's FISCAL year and a quarter is three months of it; a month is a calendar month. A period
 * that has not ended yet ends today, exactly as the page's own default does (fiscal year to date).
 */

export type PeriodSpan = 'year' | 'quarter' | 'month';
export type PeriodWhich = 'current' | 'last';

export const PERIOD_SPANS: readonly PeriodSpan[] = ['year', 'quarter', 'month'];
export const PERIOD_WHICH: readonly PeriodWhich[] = ['current', 'last'];

/** What a saved statement stores about its period: a rule that moves with today, or two dates that stay. */
export type SavedPeriod =
  | { mode: 'moving'; span: PeriodSpan; which: PeriodWhich }
  | { mode: 'fixed'; from: string; to: string };

/** The comparison choices of the page. `archive` draws the column from the prior system's archive (G13). */
export type ComparePreset = 'none' | 'period' | 'year' | 'archive';
export const COMPARE_PRESETS: readonly ComparePreset[] = ['none', 'period', 'year', 'archive'];

export interface DateRange {
  from: string;
  to: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a string is a real calendar day. */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function shiftDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function dayBefore(isoDate: string): string {
  return shiftDays(isoDate, -1);
}

/** The same calendar day one year earlier. 29 February lands on 28 February. */
export function yearBefore(isoDate: string): string {
  const [year, month, day] = isoDate.split('-');
  const earlier = `${String(Number(year) - 1).padStart(4, '0')}-${month}-${day}`;
  return isIsoDate(earlier) ? earlier : shiftDays(isoDate, -366);
}

/** `yearBefore` for the END of a window: the last day of February answers the last day of February, 29th or not. */
export function yearBeforeEnd(isoDate: string): string {
  const earlier = yearBefore(isoDate);
  return shiftDays(isoDate, 1).endsWith('-03-01') ? dayBefore(`${earlier.slice(0, 4)}-03-01`) : earlier;
}

/** The same day `months` months away, held to the last day of a shorter month. */
function shiftMonths(isoDate: string, months: number): string {
  const [year, month, day] = isoDate.split('-').map(Number) as [number, number, number];
  const last = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, last))).toISOString().slice(0, 10);
}

/**
 * The day a fiscal year begins in `year`. 29 February exists in one year of four: in the others that year begins on
 * 1 March, which is where the Bilanz splits its result too (it compares the dates as text).
 */
const startIn = (year: number, fiscalYearStart: string): string => {
  const label = String(year).padStart(4, '0');
  const day = `${label}-${/^\d{2}-\d{2}$/.test(fiscalYearStart) ? fiscalYearStart : '01-01'}`;
  return day.endsWith('-02-29') && !isIsoDate(day) ? `${label}-03-01` : day;
};

/** The first day of the fiscal year `date` falls in. */
export function fiscalYearStartFor(date: string, fiscalYearStart: string): string {
  const year = Number(date.slice(0, 4));
  const thisYear = startIn(year, fiscalYearStart);
  return date >= thisYear ? thisYear : startIn(year - 1, fiscalYearStart);
}

/** A fiscal year in full, by the calendar year it begins in. The last year a date can name ends with it. */
export function yearRange(year: number, fiscalYearStart: string): DateRange {
  return { from: startIn(year, fiscalYearStart), to: year >= 9999 ? '9999-12-31' : dayBefore(startIn(year + 1, fiscalYearStart)) };
}

/** Quarter 1 to 4 of the fiscal year that begins in `year`, in full. */
export function quarterRange(year: number, quarter: number, fiscalYearStart: string): DateRange {
  const start = startIn(year, fiscalYearStart);
  // The last quarter ends with the year, whatever the length of February does to the months between.
  return { from: shiftMonths(start, (quarter - 1) * 3), to: quarter === 4 ? yearRange(year, fiscalYearStart).to : dayBefore(shiftMonths(start, quarter * 3)) };
}

/** A calendar month in full (`month` 1 to 12). */
export function monthRange(year: number, month: number): DateRange {
  const from = new Date(Date.UTC(year, month - 1, 1)).toISOString().slice(0, 10);
  return { from, to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
}

/** A range as the page shows it: a period still running ends today. A range wholly ahead of today is left alone. */
export function untilToday(range: DateRange, today: string): DateRange {
  return range.to > today && range.from <= today ? { from: range.from, to: today } : range;
}

/** The two dates a moving rule means today. */
export function movingRange(span: PeriodSpan, which: PeriodWhich, fiscalYearStart: string, today: string): DateRange {
  const rangeAt = (date: string): DateRange => {
    if (span === 'month') return monthRange(Number(date.slice(0, 4)), Number(date.slice(5, 7)));
    const start = fiscalYearStartFor(date, fiscalYearStart);
    const year = Number(start.slice(0, 4));
    if (span === 'year') return yearRange(year, fiscalYearStart);
    for (let quarter = 1; quarter <= 4; quarter += 1) {
      const range = quarterRange(year, quarter, fiscalYearStart);
      if (date >= range.from && date <= range.to) return range;
    }
    return quarterRange(year, 4, fiscalYearStart);
  };
  const current = rangeAt(today);
  return which === 'current' ? untilToday(current, today) : rangeAt(dayBefore(current.from));
}

export function resolvePeriod(period: SavedPeriod, fiscalYearStart: string, today: string): DateRange {
  return period.mode === 'fixed' ? { from: period.from, to: period.to } : movingRange(period.span, period.which, fiscalYearStart, today);
}

/**
 * The moving rule that means exactly these dates today, or null when none does (then a period can only stay fixed). In
 * the first month of a year «laufender Monat», «laufendes Quartal» and «laufendes Jahr» are the same dates: `meant` is
 * the span the person chose or the open report holds, and it wins where it fits.
 */
export function movingRuleFor(range: DateRange, fiscalYearStart: string, today: string, meant?: PeriodSpan): { span: PeriodSpan; which: PeriodWhich } | null {
  for (const span of meant === undefined ? PERIOD_SPANS : [meant, ...PERIOD_SPANS]) {
    for (const which of PERIOD_WHICH) {
      const hit = movingRange(span, which, fiscalYearStart, today);
      if (hit.from === range.from && hit.to === range.to) return { span, which };
    }
  }
  return null;
}

/** How many whole months a range is (1 to 24), or 0 when it does not end the day before a month of its own begins. */
function wholeMonths(from: string, to: string): number {
  const next = shiftDays(to, 1);
  for (let months = 1; months <= 24; months += 1) if (shiftMonths(from, months) === next) return months;
  return 0;
}

/**
 * The comparison window a preset produces for a PERIOD statement. «Vorperiode» of a whole month, quarter or year is the
 * month, quarter or year before it; of any other range (one still running, two free dates) it is the window of equal
 * length immediately before. «Vorjahr» is the same window one year earlier, and `archive` that same window drawn from
 * the prior system's archive.
 */
export function comparePeriodFor(preset: ComparePreset, from: string, to: string): { periodStart: string; periodEnd: string } | null {
  if (preset === 'none') return null;
  if (preset === 'year' || preset === 'archive') return { periodStart: yearBefore(from), periodEnd: yearBeforeEnd(to) };
  const periodEnd = dayBefore(from);
  const months = wholeMonths(from, to);
  if (months > 0) return { periodStart: shiftMonths(from, -months), periodEnd };
  const lengthDays = Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86400000);
  return { periodStart: shiftDays(periodEnd, -lengthDays), periodEnd };
}

/** The comparison DATE for the Bilanz, whose `compareTo` is one `asOf`. */
export function compareAsOfFor(preset: ComparePreset, from: string, asOf: string): string | null {
  if (preset === 'none') return null;
  return preset === 'year' || preset === 'archive' ? yearBeforeEnd(asOf) : dayBefore(from);
}

/** The four statements, as F01 names their sources: the A08 verb that computes each. */
export type StatementVerb = 'trial_balance' | 'balance_sheet' | 'income_statement' | 'general_ledger';

/** The exact input of the statement's verb for a range and a comparison: what the page sends and an export repeats. */
export function statementInput(verb: StatementVerb, range: DateRange, compare: ComparePreset, accountId?: string): Record<string, unknown> {
  const source = compare === 'archive' ? { source: 'archive' } : {};
  if (verb === 'balance_sheet') {
    const asOf = compareAsOfFor(compare, range.from, range.to);
    return { asOf: range.to, ...(asOf === null ? {} : { compareTo: { asOf, ...source } }) };
  }
  if (verb === 'general_ledger') return { accountId, periodStart: range.from, periodEnd: range.to };
  const window = comparePeriodFor(compare, range.from, range.to);
  return { periodStart: range.from, periodEnd: range.to, ...(window === null ? {} : { compareTo: { ...window, ...source } }) };
}
