/**
 * D241 (area 11 Anlagen, slice AN0 and AN2): the months a depreciation run charges for one asset.
 *
 * Until D241 a run charged exactly the one month it named, and only when the asset's last charged
 * month lay before it. Three defects followed from that (anlagen-reference.md §4, night-status rows 3
 * and 9):
 *
 *  - an-use-before-acquisition: nothing compared the month with the purchase, so a March run charged
 *    an asset bought in May.
 *  - an-ch-nachholung: a skipped month was lost for good. Once April posted, `last_depreciation_period`
 *    stood on April and March could never be charged again; the year-close probe then called March
 *    "nothing eligible".
 *  - an-run-yearly: a book that closes once a year needed twelve monthly runs.
 *
 * The rule now: a run names a PERIOD (`YYYY-MM`, `YYYY-Qn`, or the business year `YYYY` or `YYYY/YY`), and for every asset it charges
 * each month from the asset's NEXT DUE month to the period's last month, month by month through the
 * same H03 engine, summed into one line. The next due month is the month after the last charged one,
 * or, for an asset never charged, its depreciation start month (an-stamm-in-service; the purchase date
 * when none is set; the month after an opening balance's cutover). A month before that start is never
 * charged. Months between the next due month and the period's first month are the GAP: under
 * `assets.period_gap = warn` (default) the run catches them up and names them before anything posts;
 * under `reject` it refuses until the earlier period is run. Either way nothing is lost.
 *
 * The amounts stay H03's. This module adds no arithmetic beyond summing and the two inputs the engine
 * already understands (the first month's days in service, and for a degressive asset the book value at
 * the start of the business year, so the Merkblatt A 1995 rate is taken on the year's opening value).
 * Reads only; it never writes.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { businessYearOf, calculateDepreciation, nextPeriod, daysInPeriod, isPeriod } from './depreciation/engine.js';
import type { AssetSnapshot, CalcContext, DepreciationResult } from './depreciation/types.js';
import { fiscalYearStartOf } from '../ledger/periods.js';
import { getSetting } from '../settings/settings.js';
import type { AtSplit } from './splitHistory.js';
import { NOW, monthsShift, openingOf, postedLines, shareOf, splitOrigin, splitsOf } from './splitHistory.js';

export interface PeriodRange {
  /** The period as the caller named it: `2026-03`, `2026-Q1`, `2026`, or `2026/27` where the business year is not the calendar's. */
  label: string;
  kind: 'month' | 'quarter' | 'year';
  /** First and last month the period covers, `YYYY-MM`. */
  start: string;
  end: string;
}

const QUARTER_RE = /^(\d{4})-Q([1-4])$/;
const YEAR_RE = /^(\d{4})$/;
const PAIR_RE = /^(\d{4})\/(\d{2})$/;

/** A month or a quarter, which mean the same in every company. A year does not: `askedRunPeriod` and `storedRunPeriod`. */
export function parseMonthOrQuarter(p: unknown): PeriodRange | undefined {
  if (typeof p !== 'string') return undefined;
  if (isPeriod(p)) return { label: p, kind: 'month', start: p, end: p };
  const q = QUARTER_RE.exec(p);
  if (q === null) return undefined;
  const y = q[1] as string;
  const n = Number(q[2]);
  return { label: p, kind: 'quarter', start: `${y}-${String(n * 3 - 2).padStart(2, '0')}`, end: `${y}-${String(n * 3).padStart(2, '0')}` };
}

const calendarYear = (year: number): PeriodRange => ({ label: String(year), kind: 'year', start: `${year}-01`, end: `${year}-12` });

/** What a run row says it covers: the months it was made for, whatever the company's business year is. */
export interface StoredRunPeriod {
  period: string;
  period_start: string | null;
  period_end: string | null;
}

/** The months of a run that exists, read off its row and never off its name: «2026» of an earlier version is January to
 * December in every company. Only runs of one month were made before the months were stored. */
export function storedRunPeriod(row: StoredRunPeriod): PeriodRange {
  const kind = isPeriod(row.period) ? 'month' : QUARTER_RE.test(row.period) ? 'quarter' : 'year';
  return { label: row.period, kind, start: row.period_start ?? row.period, end: row.period_end ?? row.period };
}

/** The business year that starts in `year`, as whole months; `undefined` where it does not start on the first of a month. */
function businessYearRange(start: string, year: number): PeriodRange | undefined {
  if (!start.endsWith('-01')) return undefined;
  if (start === '01-01') return calendarYear(year);
  const first = `${year}-${start.slice(0, 2)}`;
  return { label: `${year}/${String((year + 1) % 100).padStart(2, '0')}`, kind: 'year', start: first, end: previousPeriod(`${year + 1}-${start.slice(0, 2)}`) };
}

/** Does the business year end within this quarter, before its last month? */
const crossesYearEnd = (start: string, quarter: PeriodRange): boolean => {
  const firstMonth = start.slice(0, 2);
  return firstMonth > quarter.start.slice(5) && firstMonth <= quarter.end.slice(5);
};

const PERIOD_FORMS = ['YYYY-MM', 'YYYY-Qn', 'YYYY', 'YYYY/YY'];

/**
 * THE period a caller names for a run, a preview or the private share. A year is the company's business year: `2026` where
 * that is the calendar's, `2026/27` where it is not. Each is refused in the other company with the names that could be
 * meant and their months, because a name that changes its meaning silently would book half a year on the wrong side.
 * A quarter the closing date falls into is refused: its run would post in the next business year.
 */
export function askedRunPeriod(ctx: WorkspaceContext, p: unknown): PeriodRange | Err {
  const refused = (more: Record<string, unknown> = {}): Err => err('invalid_period', { period: p, allowed: PERIOD_FORMS, ...more });
  const start = fiscalYearStartOf(ctx);
  const plain = parseMonthOrQuarter(p);
  if (plain !== undefined) {
    if (plain.kind === 'month') return plain;
    if (!start.endsWith('-01')) return refused({ reason: 'months_only', fiscalYearStart: start });
    return crossesYearEnd(start, plain) ? refused({ reason: 'crosses_closing_date', fiscalYearStart: start }) : plain;
  }
  if (typeof p !== 'string') return refused();
  const year = YEAR_RE.exec(p);
  const pair = PAIR_RE.exec(p);
  if (pair !== null && (Number(pair[1]) + 1) % 100 !== Number(pair[2])) return refused();
  const first = year === null ? (pair === null ? undefined : Number(pair[1])) : Number(year[1]);
  if (first === undefined) return refused();
  const own = businessYearRange(start, first);
  if (own === undefined) return refused({ reason: 'months_only', fiscalYearStart: start });
  if (own.label === p) return own;
  const meant = (year === null ? [first, first + 1] : [first - 1, first]).flatMap((y) => businessYearRange(start, y) ?? []);
  return refused({ reason: 'name_of_the_business_year', fiscalYearStart: start, meant: meant.map((r) => ({ period: r.label, start: r.start, end: r.end })) });
}

/** The months from `from` to `to`, both inclusive, `YYYY-MM`. Empty when from > to. */
export function monthsFrom(from: string, to: string): string[] {
  const out: string[] = [];
  let m = from;
  for (let i = 0; i < 1200 && m <= to; i += 1) {
    out.push(m);
    m = nextPeriod(m);
  }
  return out;
}

/** The terms of an asset whose life, method or total was corrected in use. Required, so a row type that leaves one out
 * does not compile: without them a projection silently reads as if nothing had been corrected. */
export interface AssetTerms {
  units_made_before: number | null;
  life_started_on: string | null;
  units_corrected: number | null;
  life_from: string | null;
  charge_from: string | null;
  depreciation_start_date: string | null;
  year_shift_year: string | null;
  year_shift_rappen: number | null;
  /** A refund being planned, not written yet, at each split behind the asset (`monthsShift`). */
  planned_refund?: AtSplit[];
}

export interface SpanAssetRow extends AssetTerms {
  id: string;
  workspace_id: string;
  status: string;
  acquisition_date: string;
  acquisition_cost_rappen: number;
  residual_value_rappen: number;
  useful_life_months: number | null;
  depreciation_method: string;
  accumulated_depr_rappen: number;
  net_book_value_rappen: number;
  last_depreciation_period: string | null;
  declining_rate_bp: number | null;
  total_estimated_units: number | null;
}

export type ProRataSetting = 'full_period' | 'actual_days' | 'next_month';

export interface SpanOptions {
  proRata: ProRataSetting;
  decliningBase: 'year_opening' | 'book_value';
  immediatePctBp: number;
  immediateYears: number;
}

/** The workspace's span options, read once per run. */
export function spanOptions(ctx: WorkspaceContext): SpanOptions {
  const pr = getSetting<string>(ctx, 'assets.pro_rata');
  const base = getSetting<string>(ctx, 'assets.declining_base');
  const pct = getSetting<number>(ctx, 'assets.immediate_pct_bp');
  const yrs = getSetting<number>(ctx, 'assets.immediate_years');
  return {
    immediateYears: yrs === 2 ? 2 : 1,
    proRata: pr === 'actual_days' || pr === 'next_month' ? pr : 'full_period',
    decliningBase: base === 'book_value' ? 'book_value' : 'year_opening',
    immediatePctBp: typeof pct === 'number' && pct > 0 && pct <= 10000 ? pct : 10000,
  };
}

/** The date depreciation starts: the asset's own start (an-stamm-in-service) or its purchase date. */
export function depreciationStartDate(a: SpanAssetRow): string {
  return typeof a.depreciation_start_date === 'string' && a.depreciation_start_date.length > 0
    ? a.depreciation_start_date
    : a.acquisition_date;
}

/** The first month an asset may be charged, under the pro-rata setting (an-meth-prorata): the start
 * month (full or by days), or the month after it. */
export function startMonth(a: SpanAssetRow, proRata: ProRataSetting): string {
  const m = depreciationStartDate(a).slice(0, 7);
  return proRata === 'next_month' ? nextPeriod(m) : m;
}

/** An opening balance carries the accumulated depreciation up to its cutover date, so an opened asset never charged
 * since (and a part of it) resumes in the month after the cutover's last day: a cutover on 31.12.2025 resumes in
 * 2026-01, one on 01.01.2026 in 2026-01. Null when the asset has no opening. */
export function openingResumeMonth(ctx: WorkspaceContext, assetId: string): string | null {
  const row = openingOf(ctx, assetId);
  if (row === null) return null;
  const month = row.date.slice(0, 7);
  const lastDay = `${month}-${String(daysInPeriod(month)).padStart(2, '0')}`;
  return row.date >= lastDay ? nextPeriod(month) : month;
}

/** The asset's next due month: the month after its last charged one, else its start month (or the
 * opening cutover's resume month, whichever is later). A change that left out months without a charge starts later still
 * (`charge_from`). */
export function nextDueMonth(ctx: WorkspaceContext, a: SpanAssetRow, proRata: ProRataSetting): string {
  const from = typeof a.charge_from === 'string' ? a.charge_from : '';
  const later = (m: string): string => (from > m ? from : m);
  if (a.last_depreciation_period !== null) return later(nextPeriod(a.last_depreciation_period));
  const start = startMonth(a, proRata);
  const resume = openingResumeMonth(ctx, a.id);
  return later(resume !== null && resume > start ? resume : start);
}

/** A posted run line as the month attribution reads it (an-ch-nachholung, critic 25.11 P1). */
export interface LineMonthsRow {
  amount_rappen: number;
  /** The first month the line charges; NULL on a pre-D241 line (one month, the run's period). */
  from_period: string | null;
  months: number | null;
  /** The per-month split written at draft time, JSON `{"YYYY-MM": rappen}`; NULL on an older line. */
  month_amounts: string | null;
  period: string;
  period_end: string | null;
}

/**
 * The months a line charged and what it charged in each, in month order. A catch-up line covering
 * November to February charges each month at its own figure, so a reader that asks "what fell in 2026"
 * takes January and February and leaves November and December in 2025, where they belong. A line
 * written before the split was stored spreads its amount evenly over its months (the remainder on the
 * last), and a pre-D241 line is its one month.
 */
export function lineMonthAmounts(row: LineMonthsRow): Array<[string, number]> {
  const amount = Number(row.amount_rappen);
  if (typeof row.month_amounts === 'string' && row.month_amounts.length > 0) {
    try {
      const parsed = JSON.parse(row.month_amounts) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const pairs = Object.entries(parsed as Record<string, unknown>)
          .filter((e): e is [string, number] => isPeriod(e[0]) && typeof e[1] === 'number' && Number.isInteger(e[1]))
          .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
        if (pairs.length > 0 && pairs.reduce((t, e) => t + e[1], 0) === amount) return pairs;
      }
    } catch {
      // fall through to the even spread: a split that does not parse or does not add up is not trusted
    }
  }
  const end = row.period_end ?? row.period;
  const from = typeof row.from_period === 'string' && isPeriod(row.from_period) ? row.from_period : end;
  const n = typeof row.months === 'number' && row.months > 1 ? row.months : 1;
  const months = monthsFrom(from, end).slice(0, n);
  if (months.length <= 1) return [[months[0] ?? from, amount]];
  const each = Math.trunc(amount / months.length);
  return months.map((m, i) => [m, i === months.length - 1 ? amount - each * (months.length - 1) : each]);
}

export function previousPeriod(month: string): string {
  const [year, n] = [Number(month.slice(0, 4)), Number(month.slice(5, 7))];
  return n === 1 ? `${year - 1}-12` : `${month.slice(0, 5)}${String(n - 1).padStart(2, '0')}`;
}

/** The run period a month belongs to under `assets.run_frequency`: the month itself, its quarter or its business
 * year. A month of that period is not skipped yet, because its own run still charges it. Where no quarter or year can be
 * run (`askedRunPeriod`), its months are. */
export function runPeriodOf(ctx: WorkspaceContext, month: string): PeriodRange {
  const alone: PeriodRange = { label: month, kind: 'month', start: month, end: month };
  const frequency = getSetting<string>(ctx, 'assets.run_frequency');
  const start = fiscalYearStartOf(ctx);
  if (frequency === 'yearly') return businessYearRange(start, Number(businessYearOf(month, start))) ?? alone;
  if (frequency !== 'quarterly') return alone;
  const quarter = askedRunPeriod(ctx, `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`);
  return 'ok' in quarter ? alone : quarter;
}

/** What posted (not reversed) run lines charged this asset in the months `from` to `to`, inclusive,
 * attributed month by month (`lineMonthAmounts`); `since` and `until` keep to the runs posted between two places in
 * the asset's history. §H-TENANT: one workspace-scoped read. */
export function chargedInMonths(ctx: WorkspaceContext, assetId: string, from: string, to: string, since?: number, until?: number): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.amount_rappen, l.from_period, l.months, l.month_amounts, r.period, r.period_end
         FROM asset_depreciation_line l
         JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.asset_id = ? AND r.status = 'posted'
          AND COALESCE(l.from_period, r.period_end, r.period) <= ? AND COALESCE(r.period_end, r.period) >= ?${
            until === undefined
              ? ''
              : ` AND EXISTS (SELECT 1 FROM asset_transaction d WHERE d.workspace_id = l.workspace_id AND d.asset_id = l.asset_id
                                AND d.journal_entry_id = r.journal_entry_id AND d.rowid > ? AND d.rowid < ?)`
          }`,
    )
    .all(ctx.workspaceId, assetId, to, from, ...(until === undefined ? [] : [since ?? 0, until])) as LineMonthsRow[];
  let total = 0;
  for (const row of rows) {
    for (const [m, amount] of lineMonthAmounts(row)) if (m >= from && m <= to) total += amount;
  }
  return total;
}

/** What posted runs already charged this asset in the MONTHS of business year `year` (the base for a
 * degressive year-opening value). A line is split by its months, never booked whole into the year its
 * run ends in: a catch-up of November and December run in February leaves those two months in the
 * earlier year (critic 25.11 P1). Reversed runs do not count. */
export function chargedInYear(ctx: WorkspaceContext, assetId: string, year: string, yearStart: string, until: number = NOW): number {
  const first = `${year}-${yearStart.slice(0, 2)}`;
  return chargedShare(ctx, assetId, first, monthsFrom(first, `${Number(year) + 1}-12`)[11]!, until);
}

/** What the months `from` to `to` charged for the cost the asset holds, reading its history up to `until`: a split
 * takes its share of the charges before it along, as it takes its share of the accumulated depreciation. */
function chargedShare(ctx: WorkspaceContext, assetId: string, from: string, to: string, until: number): number {
  const splits = splitsOf(ctx, assetId, until);
  const origin = splitOrigin(ctx, assetId);
  if (origin === null && splits.length === 0 && until === NOW) return chargedInMonths(ctx, assetId, from, to);
  let total = origin === null ? 0 : shareOf(chargedShare(ctx, origin.assetId, from, to, origin.at), origin.part, origin.whole);
  let since = 0;
  for (const s of [...splits, { at: until, part: 0, whole: 1 }]) {
    total += chargedInMonths(ctx, assetId, from, to, since, s.at);
    total -= shareOf(total, s.part, s.whole);
    since = s.at;
  }
  return total;
}

export interface SpanPlan {
  amountRappen: number;
  /** The first month the line charges, or null when nothing is charged. */
  fromPeriod: string | null;
  months: number;
  nbvAfterRappen: number;
  isFinal: boolean;
  /** Months before the run's own period that this line catches up (an-ch-nachholung). */
  gapMonths: string[];
  /** The engine's reason when the amount is 0. */
  reason?: string;
  /** What each charged month carries, `YYYY-MM` to Rappen; sums to `amountRappen`. Stored on the line
   * so a reader can attribute a multi-month line to its months (`lineMonthAmounts`). */
  monthAmounts: Record<string, number>;
  /** How the months were charged, for `asset_charge_terms`: the first month after a Sofortabschreibung's share, and the
   * opening value of the year each degressive month ran on (null: the running book value). */
  valueFrom: string | null;
  openingBase: Record<string, number> | null;
  /** The engine's own answer for the last month it charged (for the last one asked when it charged none), for the
   * figures and the words beside the amount. */
  last?: DepreciationResult;
}

/**
 * What the engine is told about a month beside the asset, by the settings of a run: the days of the start month, the
 * share of the Sofortabschreibung, the year-opening base of a degressive charge. The ONE place these are read, so the
 * run, the preview, the schedule and the forecast cannot name two figures for one month. Ask the months in order: the
 * year base is taken from `nbv`, the book value before the month.
 */
export function monthContext(ctx: WorkspaceContext, a: SpanAssetRow, opts: SpanOptions): (month: string, nbv: number) => CalcContext {
  const start = startMonth(a, opts.proRata);
  const startDate = depreciationStartDate(a);
  const businessYearStart = fiscalYearStartOf(ctx);
  const yearOf = (m: string): string => businessYearOf(m, businessYearStart);
  const charged = new Set(a.depreciation_method === 'immediate' ? monthsWrittenOff(ctx, a).map(yearOf) : []);
  let asked: { month: string; nbv: number } | null = null;
  let yearBase: { year: string; base: number } | null = null;
  return (m, nbv) => {
    // The month asked for before this one charged something: its year is one too.
    if (asked !== null && nbv < asked.nbv) charged.add(yearOf(asked.month));
    asked = { month: m, nbv };
    const chargedYears = { first: [...charged].sort()[0] ?? null, thisOne: charged.has(yearOf(m)) };
    const calc: CalcContext = { period: m, immediatePctBp: opts.immediatePctBp, immediateYears: opts.immediateYears, chargedYears, businessYearStart };
    if (opts.proRata === 'actual_days' && m === start && startDate.slice(0, 7) === m) {
      calc.proRata = 'actual_days';
      calc.daysInService = daysInPeriod(m) - Number(startDate.slice(8, 10)) + 1;
    }
    if ((a.depreciation_method === 'declining_balance' || a.depreciation_method === 'immediate') && opts.decliningBase === 'year_opening') {
      const year = businessYearOf(m, businessYearStart);
      if (yearBase === null || yearBase.year !== year) {
        // The year's opening value: today's book value plus what this year already charged (posted
        // runs before this line, and this line's own earlier months of the same year).
        const before: number = yearBase === null ? chargedInYear(ctx, a.id, year, businessYearStart) : 0;
        // A refund that took charges of this year back (US-H02.14) took them out of the book value already.
        const back = yearBase === null && a.year_shift_year === year ? (a.year_shift_rappen ?? 0) : 0;
        yearBase = { year, base: nbv + before - back };
      }
      calc.decliningBaseRappen = yearBase.base;
    }
    return calc;
  };
}

/**
 * The months in which an asset was depreciated, from what the book holds: the posted run lines, the asset's it was split
 * from too, and what it was taken over with, from the month its life started to the one before it resumes. The book does
 * not say by which method that was, so each of them counts (`year-end-paper-immediate-share.md`).
 * `until`: only what was booked before that place in the asset's history.
 */
export function monthsWrittenOff(ctx: WorkspaceContext, a: SpanAssetRow, until: number = NOW): string[] {
  const months = postedLines(ctx, a.id, until).flatMap((line) => lineMonthAmounts(line).flatMap(([month, amount]) => (amount > 0 ? [month] : [])));
  const opening = openingOf(ctx, a.id);
  if (opening === null || opening.accumulatedRappen <= 0) return months;
  const last = previousPeriod(openingResumeMonth(ctx, a.id)!);
  const start = (a.depreciation_start_date || a.life_started_on || last).slice(0, 7);
  return [...months, ...(start < last ? monthsFrom(start, last) : [last])];
}

/** What this asset's own posted run lines carry: the units made and what they charged. A reversed run does not count.
 * §H-TENANT: one workspace-scoped read. */
export function unitsOnLines(ctx: WorkspaceContext, assetId: string): { units: number; amountRappen: number } {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.units_produced), 0) AS units, COALESCE(SUM(l.amount_rappen), 0) AS amount
         FROM asset_depreciation_line l
         JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.asset_id = ? AND r.status = 'posted' AND l.units_produced IS NOT NULL`,
    )
    .get(ctx.workspaceId, assetId) as { units: number; amount: number };
  return { units: row.units, amountRappen: row.amount };
}

/** The units an asset has really made (`termsBasis.ts`), or null while its total was never corrected in use. */
export function unitsMadeOf(ctx: WorkspaceContext, a: SpanAssetRow): number | null {
  if (a.depreciation_method !== 'units_of_production' || a.units_corrected !== 1 || typeof a.units_made_before !== 'number') return null;
  return a.units_made_before + unitsOnLines(ctx, a.id).units;
}

/** The asset row as the engine reads it. */
export function snapshotOf(ctx: WorkspaceContext, a: SpanAssetRow): AssetSnapshot {
  return {
    id: a.id,
    workspaceId: a.workspace_id,
    status: a.status,
    acquisitionDate: a.acquisition_date,
    acquisitionCostRappen: a.acquisition_cost_rappen,
    residualValueRappen: a.residual_value_rappen,
    usefulLifeMonths: a.useful_life_months,
    depreciationMethod: a.depreciation_method,
    decliningRateBp: typeof a.declining_rate_bp === 'number' ? a.declining_rate_bp : null,
    totalEstimatedUnits: typeof a.total_estimated_units === 'number' ? a.total_estimated_units : null,
    unitsMade: unitsMadeOf(ctx, a),
    lifeFrom: a.life_from ?? null,
    monthsShiftRappen:
      a.depreciation_method === 'straight_line' && typeof a.life_from !== 'string' && typeof a.useful_life_months === 'number' ? monthsShift(ctx, a.id, a.useful_life_months, NOW, a.planned_refund === undefined ? [] : [a.planned_refund]) : 0,
    accumulatedDeprRappen: a.accumulated_depr_rappen,
    netBookValueRappen: a.net_book_value_rappen,
    lastDepreciationPeriod: a.last_depreciation_period,
  };
}

/**
 * Plan one asset's line for a run. `unitsProduced` applies to units-of-production assets, which have no
 * time basis: they are charged once, in the period's last month, so they have no gap. `daysInService` is
 * the days of the period's last month when a person states them; it charges that month by days.
 */
export function planSpan(
  ctx: WorkspaceContext,
  a: SpanAssetRow,
  range: PeriodRange,
  opts: SpanOptions,
  unitsProduced: number | undefined,
  daysInService?: number,
): SpanPlan {
  const due = nextDueMonth(ctx, a, opts.proRata);
  const isUnits = a.depreciation_method === 'units_of_production';
  const from = isUnits ? (due > range.end ? due : range.end) : due;
  const empty = (reason: string): SpanPlan => ({
    amountRappen: 0,
    fromPeriod: null,
    months: 0,
    nbvAfterRappen: a.net_book_value_rappen,
    isFinal: false,
    gapMonths: [],
    reason,
    monthAmounts: {},
    valueFrom: null,
    openingBase: null,
  });
  if (from > range.end) {
    return empty(a.last_depreciation_period !== null && a.last_depreciation_period >= range.end ? 'period_already_processed' : typeof a.charge_from === 'string' && a.charge_from > range.end ? 'starts_later' : a.last_depreciation_period !== null ? 'period_already_processed' : 'not_yet_in_service');
  }
  const months = monthsFrom(from, range.end);
  const gapMonths = months.filter((m) => m < range.start);
  const contextOf = monthContext(ctx, a, opts);
  const asset = snapshotOf(ctx, a);

  let accum = a.accumulated_depr_rappen;
  let nbv = a.net_book_value_rappen;
  let last = a.last_depreciation_period;
  let total = 0;
  let charged = 0;
  let firstCharged: string | null = null;
  let isFinal = false;
  let reason: string | undefined;
  let answer: DepreciationResult | undefined;
  const monthAmounts: Record<string, number> = {};
  let valueFrom: string | null = null;
  let openingBase: Record<string, number> | null = null;
  for (const m of months) {
    const snap: AssetSnapshot = { ...asset, accumulatedDeprRappen: accum, netBookValueRappen: nbv, lastDepreciationPeriod: last };
    const calc = contextOf(m, nbv);
    if (daysInService !== undefined && m === range.end) {
      calc.proRata = 'actual_days';
      calc.daysInService = daysInService;
    }
    if (isUnits && unitsProduced !== undefined) calc.unitsProduced = unitsProduced;
    const res = calculateDepreciation(snap, calc);
    if (res.amountRappen > 0 || total === 0) answer = res;
    if (res.amountRappen <= 0) {
      reason = res.reason;
      if (res.reason === 'already_at_residual' || res.reason === 'non_depreciable' || res.reason === 'missing_production_data' || res.reason === 'missing_declining_rate') break;
      last = m;
      continue;
    }
    if (firstCharged === null) firstCharged = m;
    total += res.amountRappen;
    monthAmounts[m] = res.amountRappen;
    const year = businessYearOf(m, calc.businessYearStart);
    const { first } = calc.chargedYears ?? { first: null };
    const afterShare = a.depreciation_method === 'immediate' && first !== null && Number(year) - Number(first) >= opts.immediateYears;
    if (afterShare) valueFrom ??= m;
    if (calc.decliningBaseRappen !== undefined && (afterShare || a.depreciation_method === 'declining_balance')) (openingBase ??= {})[m] = calc.decliningBaseRappen;
    charged += 1;
    accum += res.amountRappen;
    nbv = res.projectedNbvAfterRappen;
    last = m;
    if (res.isFinal) {
      isFinal = true;
      break;
    }
  }
  if (total === 0) return { ...empty(reason ?? 'zero_amount'), gapMonths, ...(answer === undefined ? {} : { last: answer }) };
  return {
    amountRappen: total,
    fromPeriod: firstCharged,
    months: charged,
    nbvAfterRappen: nbv,
    isFinal,
    gapMonths: gapMonths.filter((g) => firstCharged !== null && g >= firstCharged),
    monthAmounts,
    valueFrom,
    openingBase,
    ...(answer === undefined ? {} : { last: answer }),
  };
}
