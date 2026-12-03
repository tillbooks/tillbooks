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
 * The rule now: a run names a PERIOD (`YYYY-MM`, `YYYY-Qn` or `YYYY`), and for every asset it charges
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
 * the start of the calendar year, so the Merkblatt A 1995 rate is taken on the year's opening value).
 * Pure apart from two reads; it never writes.
 */

import type { WorkspaceContext } from '../context.js';
import { calculateDepreciation, nextPeriod, daysInPeriod, isPeriod } from './depreciation/engine.js';
import type { AssetSnapshot, CalcContext } from './depreciation/types.js';
import { getSetting } from '../settings/settings.js';

export interface PeriodRange {
  /** The period as the caller named it: `2026-03`, `2026-Q1` or `2026`. */
  label: string;
  kind: 'month' | 'quarter' | 'year';
  /** First and last month the period covers, `YYYY-MM`. */
  start: string;
  end: string;
}

const QUARTER_RE = /^(\d{4})-Q([1-4])$/;
const YEAR_RE = /^(\d{4})$/;

/** Parse a run period. Undefined for anything else (the caller answers `invalid_period`). */
export function parseRunPeriod(p: unknown): PeriodRange | undefined {
  if (typeof p !== 'string') return undefined;
  if (isPeriod(p)) return { label: p, kind: 'month', start: p, end: p };
  const q = QUARTER_RE.exec(p);
  if (q !== null) {
    const y = q[1] as string;
    const n = Number(q[2]);
    const first = String(n * 3 - 2).padStart(2, '0');
    const last = String(n * 3).padStart(2, '0');
    return { label: p, kind: 'quarter', start: `${y}-${first}`, end: `${y}-${last}` };
  }
  const y = YEAR_RE.exec(p);
  if (y !== null) return { label: p, kind: 'year', start: `${y[1]}-01`, end: `${y[1]}-12` };
  return undefined;
}

/** The last month a run's period covers. A pre-D241 run names one month, so its period is the answer. */
export function periodEndOf(period: string): string {
  return parseRunPeriod(period)?.end ?? period;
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

export interface SpanAssetRow {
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
  depreciation_start_date?: string | null;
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

/** An opening balance (H07, D132) carries the accumulated depreciation up to its cutover date, so an
 * opened asset never charged since resumes in the month after the cutover's last day: a cutover on
 * 31.12.2025 resumes in 2026-01, one on 01.01.2026 in 2026-01. Null when the asset has no opening. */
function openingResumeMonth(ctx: WorkspaceContext, assetId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT o.date AS d FROM asset_transaction o
        WHERE o.workspace_id = ? AND o.asset_id = ? AND o.type = 'opening'
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = o.workspace_id
                           AND r.source_document_type = 'asset_transaction' AND r.source_document_id = o.id)
        ORDER BY o.date DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, assetId) as { d: string } | undefined;
  if (row === undefined) return null;
  const month = row.d.slice(0, 7);
  const lastDay = `${month}-${String(daysInPeriod(month)).padStart(2, '0')}`;
  return row.d >= lastDay ? nextPeriod(month) : month;
}

/** The asset's next due month: the month after its last charged one, else its start month (or the
 * opening cutover's resume month, whichever is later). */
export function nextDueMonth(ctx: WorkspaceContext, a: SpanAssetRow, proRata: ProRataSetting): string {
  if (a.last_depreciation_period !== null) return nextPeriod(a.last_depreciation_period);
  const start = startMonth(a, proRata);
  const resume = openingResumeMonth(ctx, a.id);
  return resume !== null && resume > start ? resume : start;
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
  const end = row.period_end ?? periodEndOf(row.period);
  const from = typeof row.from_period === 'string' && isPeriod(row.from_period) ? row.from_period : end;
  const n = typeof row.months === 'number' && row.months > 1 ? row.months : 1;
  const months = monthsFrom(from, end).slice(0, n);
  if (months.length <= 1) return [[months[0] ?? from, amount]];
  const each = Math.trunc(amount / months.length);
  return months.map((m, i) => [m, i === months.length - 1 ? amount - each * (months.length - 1) : each]);
}

/** What posted (not reversed) run lines charged this asset in the months `from` to `to`, inclusive,
 * attributed month by month (`lineMonthAmounts`). §H-TENANT: one workspace-scoped read. */
export function chargedInMonths(ctx: WorkspaceContext, assetId: string, from: string, to: string): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.amount_rappen, l.from_period, l.months, l.month_amounts, r.period, r.period_end
         FROM asset_depreciation_line l
         JOIN asset_depreciation_run r ON r.id = l.run_id AND r.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.asset_id = ? AND r.status = 'posted'
          AND COALESCE(l.from_period, r.period_end, r.period) <= ? AND COALESCE(r.period_end, r.period) >= ?`,
    )
    .all(ctx.workspaceId, assetId, to, from) as LineMonthsRow[];
  let total = 0;
  for (const row of rows) {
    for (const [m, amount] of lineMonthAmounts(row)) if (m >= from && m <= to) total += amount;
  }
  return total;
}

/** What posted runs already charged this asset in the MONTHS of calendar year `year` (the base for a
 * degressive year-opening value). A line is split by its months, never booked whole into the year its
 * run ends in: a catch-up of November and December run in February leaves those two months in the
 * earlier year (critic 25.11 P1). Reversed runs do not count. */
function chargedInYear(ctx: WorkspaceContext, assetId: string, year: string): number {
  return chargedInMonths(ctx, assetId, `${year}-01`, `${year}-12`);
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
}

/**
 * Plan one asset's line for a run. `unitsProduced` applies to units-of-production assets, which have no
 * time basis: they are charged once, in the period's last month, so they have no gap.
 */
export function planSpan(
  ctx: WorkspaceContext,
  a: SpanAssetRow,
  range: PeriodRange,
  opts: SpanOptions,
  unitsProduced: number | undefined,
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
  });
  if (from > range.end) {
    return empty(a.last_depreciation_period !== null ? 'period_already_processed' : 'not_yet_in_service');
  }
  const months = monthsFrom(from, range.end);
  const gapMonths = months.filter((m) => m < range.start);
  const start = startMonth(a, opts.proRata);
  const startDate = depreciationStartDate(a);

  let accum = a.accumulated_depr_rappen;
  let nbv = a.net_book_value_rappen;
  let last = a.last_depreciation_period;
  let total = 0;
  let charged = 0;
  let firstCharged: string | null = null;
  let isFinal = false;
  let reason: string | undefined;
  let yearBase: { year: string; base: number } | null = null;
  const monthAmounts: Record<string, number> = {};
  for (const m of months) {
    const snap: AssetSnapshot = {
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
      accumulatedDeprRappen: accum,
      netBookValueRappen: nbv,
      lastDepreciationPeriod: last,
    };
    const calc: CalcContext = { period: m, immediatePctBp: opts.immediatePctBp, immediateYears: opts.immediateYears, immediateStartDate: startDate };
    if (opts.proRata === 'actual_days' && m === start && startDate.slice(0, 7) === m) {
      calc.proRata = 'actual_days';
      calc.daysInService = daysInPeriod(m) - Number(startDate.slice(8, 10)) + 1;
    }
    if ((a.depreciation_method === 'declining_balance' || a.depreciation_method === 'immediate') && opts.decliningBase === 'year_opening') {
      const year = m.slice(0, 4);
      if (yearBase === null || yearBase.year !== year) {
        // The year's opening value: today's book value plus what this year already charged (posted
        // runs before this line, and this line's own earlier months of the same year).
        const before: number = yearBase === null ? chargedInYear(ctx, a.id, year) : 0;
        yearBase = { year, base: nbv + before };
      }
      calc.decliningBaseRappen = yearBase.base;
    }
    if (isUnits && unitsProduced !== undefined) calc.unitsProduced = unitsProduced;
    const res = calculateDepreciation(snap, calc);
    if (res.amountRappen <= 0) {
      reason = res.reason;
      if (res.reason === 'already_at_residual' || res.reason === 'non_depreciable' || res.reason === 'missing_production_data') break;
      last = m;
      continue;
    }
    if (firstCharged === null) firstCharged = m;
    total += res.amountRappen;
    monthAmounts[m] = res.amountRappen;
    charged += 1;
    accum += res.amountRappen;
    nbv = res.projectedNbvAfterRappen;
    last = m;
    if (res.isFinal) {
      isFinal = true;
      break;
    }
  }
  if (total === 0) return { ...empty(reason ?? 'zero_amount'), gapMonths };
  return {
    amountRappen: total,
    fromPeriod: firstCharged,
    months: charged,
    nbvAfterRappen: nbv,
    isFinal,
    gapMonths: gapMonths.filter((g) => firstCharged !== null && g >= firstCharged),
    monthAmounts,
  };
}
