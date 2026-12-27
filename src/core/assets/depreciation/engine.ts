/**
 * H03, the PLUGGABLE depreciation engine (OP12): pure amount calculators and forward-schedule
 * projection. No database access, no posting, no shared mutable state, so the same inputs always
 * produce the same outputs and concurrent calls are safe. H04 consumes these numbers verbatim; a
 * schedule that summed to more or less than (cost - residual) over the life would be a money-path
 * defect, so the final period ALWAYS residual-adjusts (§4, §7).
 *
 * Rounding is commercial (half away from zero), applied ONCE per period amount, in exact integer
 * arithmetic over BigInt so no float ever touches a Rappen figure (P2). Every amount is >= 0 and the
 * post-period NBV is never driven below residual (§H-ASSET residual floor).
 *
 * The method registry is the single §H-ENUM point: a localisation pack calls
 * `registerDepreciationMethod` to add a method without touching the core dispatch, exactly as the
 * journal_entry.source convention lets a new source land without a migration.
 */

import type {
  AssetSnapshot,
  CalcContext,
  DepreciationResult,
  ScheduleLine,
  ProRataConvention,
} from './types.js';

/** A period key `YYYY-MM`. Lexical order equals chronological order because both parts are zero-padded. */
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isPeriod(p: unknown): p is string {
  return typeof p === 'string' && PERIOD_RE.test(p);
}

/** The month AFTER `period`, wrapping the year. Assumes a valid period. */
export function nextPeriod(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
}

/** Calendar days in the month a period names (handles leap Februaries). */
export function daysInPeriod(period: string): number {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** The business year a month is charged in, as the calendar year it starts in: the month's last day decides, because that
 * is the day a run posts on. `start` is the first day of the business year, `MM-DD`. */
export function businessYearOf(period: string, start = '01-01'): string {
  const year = Number(period.slice(0, 4));
  return String(`${period.slice(5, 7)}-31` >= start ? year : year - 1);
}

/** Round `numer/denom` half away from zero in exact integer arithmetic (P2). `denom` must be > 0. */
function roundDiv(numer: bigint, denom: bigint): bigint {
  const sign = numer < 0n ? -1n : 1n;
  const a = numer < 0n ? -numer : numer;
  // floor((2a + denom) / (2*denom)) == round-half-up on the magnitude.
  return sign * ((2n * a + denom) / (2n * denom));
}

/** Ceiling of `x/y` for non-negative integers. */
function ceilDiv(x: number, y: number): number {
  if (y <= 0) return 0;
  return Math.floor((x + y - 1) / y);
}

/** A per-method pure calculator: given a snapshot and a normalised context, produce the period result.
 * It is only ever called AFTER the shared guards (unknown/none/at-residual/already-processed) have
 * passed, so it may assume there is depreciable base left to allocate. */
type MethodCalculator = (asset: AssetSnapshot, ctx: Required<Pick<CalcContext, 'period' | 'proRata'>> & CalcContext) => DepreciationResult;

const REGISTRY = new Map<string, MethodCalculator>();

/** Register (or replace) a method's calculator. The single §H-ENUM extension point (OP12). */
export function registerDepreciationMethod(key: string, calculator: MethodCalculator): void {
  REGISTRY.set(key, calculator);
}

/** Is a method key known to the engine? */
export function hasDepreciationMethod(key: string): boolean {
  return REGISTRY.has(key);
}

/** The registered method keys, in registration order. */
export function registeredMethods(): string[] {
  return [...REGISTRY.keys()];
}

function zeroResult(
  asset: AssetSnapshot,
  period: string,
  reason: string,
  explanation: string,
): DepreciationResult {
  const nbv = asset.netBookValueRappen;
  const residual = asset.residualValueRappen;
  return {
    assetId: asset.id,
    period,
    method: asset.depreciationMethod,
    amountRappen: 0,
    isFinal: false,
    projectedNbvAfterRappen: Math.max(nbv, residual),
    reason,
    explanation,
  };
}

/** Whole months from `from` to `to`, both `YYYY-MM`; never below 0. */
export function monthsBetween(from: string, to: string): number {
  const at = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
  return Math.max(0, at(to) - at(from));
}

/** The remaining depreciable base for this asset right now: NBV above residual, never negative. */
function remainingDepreciable(asset: AssetSnapshot): number {
  return Math.max(0, asset.netBookValueRappen - asset.residualValueRappen);
}

// --- The four Phase-1 calculators (normative, spec §4) ---------------------------------------------

const straightLine: MethodCalculator = (asset, ctx) => {
  const cost = asset.acquisitionCostRappen;
  const residual = asset.residualValueRappen;
  const life = asset.usefulLifeMonths;
  const depreciable = Math.max(0, cost - residual);
  const remaining = remainingDepreciable(asset);
  if (life === null || life <= 0 || depreciable === 0) {
    return zeroResult(asset, ctx.period, 'already_at_residual', 'assets.depreciation.reason.already_at_residual');
  }
  // The base monthly charge, commercial-rounded ONCE (P2). `min(depreciable/life)` floor-rounding
  // leaves a sub-Rappen tail; the NOMINAL final period absorbs it so a life-month asset finishes in
  // exactly `life` months AND the schedule sums to exactly `depreciable` (§7). Finality is still
  // NBV-driven underneath, so a residual set so high that a full monthly would overshoot ends early.
  // After a corrected life the months behind are counted by date (what was booked went by the old life) and what is
  // left spreads over the months left, so the asset ends with its new life. A life already over takes the rest now.
  const left = typeof asset.lifeFrom === 'string' ? Math.max(1, life - monthsBetween(asset.lifeFrom, ctx.period)) : null;
  const baseMonthly = Number(left === null ? roundDiv(BigInt(depreciable), BigInt(life)) : roundDiv(BigInt(remaining), BigInt(left)));
  const fullPeriod = ctx.proRata !== 'actual_days';
  let periodAmount = baseMonthly;
  if (!fullPeriod && typeof ctx.daysInService === 'number' && ctx.daysInService > 0) {
    const dip = daysInPeriod(ctx.period);
    const served = Math.min(ctx.daysInService, dip);
    periodAmount = Number(roundDiv(BigInt(baseMonthly) * BigInt(served), BigInt(dip)));
  }
  // How many full periods are already behind us (exact under full_period, where each is baseMonthly).
  const periodsElapsed = baseMonthly > 0 ? Math.round((asset.accumulatedDeprRappen + (asset.monthsShiftRappen ?? 0)) / baseMonthly) : 0;
  const isNominalLast = fullPeriod && (left === null ? periodsElapsed + 1 >= life : left === 1);
  const amount = isNominalLast ? remaining : Math.min(periodAmount, remaining);
  const projected = asset.netBookValueRappen - amount;
  const isFinal = projected <= residual;
  const remainingLifeMonths = fullPeriod
    ? Math.max(0, left === null ? life - (periodsElapsed + 1) : left - 1)
    : baseMonthly > 0
      ? ceilDiv(projected - residual, baseMonthly)
      : 0;
  return {
    assetId: asset.id,
    period: ctx.period,
    method: asset.depreciationMethod,
    amountRappen: amount,
    isFinal,
    remainingLifeMonths,
    projectedNbvAfterRappen: projected,
    explanation: 'assets.depreciation.explain.straight_line',
  };
};

const decliningBalance: MethodCalculator = (asset, ctx) => {
  const residual = asset.residualValueRappen;
  const nbv = asset.netBookValueRappen;
  const rateBp = asset.decliningRateBp;
  const remaining = remainingDepreciable(asset);
  if (typeof rateBp !== 'number') {
    // The rate belongs on the asset. None stored is a gap to name, never a quiet zero.
    return zeroResult(asset, ctx.period, 'missing_declining_rate', 'assets.depreciation.reason.missing_declining_rate');
  }
  if (rateBp <= 0) {
    // A 0% rate is a legitimate "never depreciates" configuration (§8), not an error.
    return {
      assetId: asset.id,
      period: ctx.period,
      method: asset.depreciationMethod,
      amountRappen: 0,
      isFinal: false,
      projectedNbvAfterRappen: nbv,
      explanation: 'assets.depreciation.explain.declining_balance',
    };
  }
  // raw = base * (rateBp/10000) / 12, one rounding. D241: the base is the year's opening book value
  // when the run passes it (Merkblatt A 1995 rates are yearly on the book value), else today's.
  const base = typeof ctx.decliningBaseRappen === 'number' && ctx.decliningBaseRappen > 0 ? ctx.decliningBaseRappen : nbv;
  let raw = Number(roundDiv(BigInt(base) * BigInt(rateBp), 10000n * 12n));
  if (ctx.proRata === 'actual_days' && typeof ctx.daysInService === 'number' && ctx.daysInService > 0) {
    const dip = daysInPeriod(ctx.period);
    const served = Math.min(ctx.daysInService, dip);
    raw = Number(roundDiv(BigInt(raw) * BigInt(served), BigInt(dip)));
  }
  const amount = Math.min(raw, remaining);
  const projected = nbv - amount;
  const isFinal = projected <= residual;
  return {
    assetId: asset.id,
    period: ctx.period,
    method: asset.depreciationMethod,
    amountRappen: amount,
    isFinal,
    projectedNbvAfterRappen: projected,
    explanation: 'assets.depreciation.explain.declining_balance',
  };
};

const unitsOfProduction: MethodCalculator = (asset, ctx) => {
  const cost = asset.acquisitionCostRappen;
  const residual = asset.residualValueRappen;
  const total = asset.totalEstimatedUnits;
  const nbv = asset.netBookValueRappen;
  const depreciable = Math.max(0, cost - residual);
  const remaining = remainingDepreciable(asset);
  if (typeof total !== 'number' || total <= 0 || typeof ctx.unitsProduced !== 'number') {
    return zeroResult(asset, ctx.period, 'missing_production_data', 'assets.depreciation.reason.missing_production_data');
  }
  const producedRaw = ctx.unitsProduced < 0 ? 0 : ctx.unitsProduced;
  // Units already consumed, inferred from accumulated depreciation, so cumulative units never exceed
  // total_estimated even across periods the engine did not itself compute. After a corrected total that inference is
  // wrong (the depreciation was booked against the old one), so the units really made are given: what is left of the
  // base spreads over what is left of the total, and no posted month moves.
  const made = typeof asset.unitsMade === 'number' ? asset.unitsMade : null;
  const consumed = made ?? (depreciable > 0 ? Number(roundDiv(BigInt(asset.accumulatedDeprRappen) * BigInt(total), BigInt(depreciable))) : 0);
  const capacity = Math.max(0, total - consumed);
  const units = Math.min(producedRaw, capacity);
  const [spread, over] = made === null ? [depreciable, total] : [remaining, capacity];
  const raw = over > 0 ? Number(roundDiv(BigInt(spread) * BigInt(units), BigInt(over))) : 0;
  // The FINAL period residual-adjusts, exactly as straight line's does (§7, and the header contract
  // "the final period ALWAYS residual-adjusts"). `depreciable * units / total` is rounded once per
  // period, so the rounding tail has to land somewhere: without this it lands nowhere. A 175'000-unit
  // life at 12'000 a month sums to 23'999'996 of a 24'000'000 base, and the asset then strands above
  // residual as `active` FOR EVER, because its capacity is spent and every later run reports it as a
  // zero amount. The last period is the one that consumes the remaining capacity.
  const isLastByUnits = units > 0 && capacity - units <= 0;
  const amount = isLastByUnits ? remaining : Math.min(raw, remaining);
  const projected = nbv - amount;
  const isFinal = projected <= residual;
  return {
    assetId: asset.id,
    period: ctx.period,
    method: asset.depreciationMethod,
    amountRappen: amount,
    isFinal,
    remainingUnits: Math.max(0, capacity - units),
    projectedNbvAfterRappen: projected,
    explanation: 'assets.depreciation.explain.units_of_production',
  };
};

// D241 an-meth-immediate (US-H03.10): the Sofortabschreibung (cantonal practice, ESTV Merkblatt A 1995
// names no threshold or percentage, so both are workspace settings). In each of the first
// `immediateYears` business years in which the asset is charged (`assets.immediate_years`, 1 or 2), the first charged
// month takes `immediatePctBp` of the book value above the floor; the floor is the residual, never below CHF 1
// (100 Rappen), so the asset stays in the register. 100 % writes off to the floor at once; 80 % charges
// 80 % and then the asset continues at its own declining rate on the book value (no rate: the rest
// stands until a person changes the method); 50 % over two years takes half the book value in each.
const IMMEDIATE_FLOOR_RAPPEN = 100;
const immediate: MethodCalculator = (asset, ctx) => {
  const floor = Math.max(asset.residualValueRappen, IMMEDIATE_FLOOR_RAPPEN);
  const nbv = asset.netBookValueRappen;
  if (nbv <= floor) {
    return zeroResult(asset, ctx.period, 'already_at_residual', 'assets.depreciation.reason.already_at_residual');
  }
  const years = ctx.immediateYears === 2 ? 2 : 1;
  const { first, thisOne } = ctx.chargedYears ?? { first: null, thisOne: false };
  if (first !== null && Number(businessYearOf(ctx.period, ctx.businessYearStart)) - Number(first) >= years) {
    // The share is taken: the rest runs at the asset's declining rate, as a degressive asset would.
    if (typeof asset.decliningRateBp === 'number' && asset.decliningRateBp > 0) {
      const rest = decliningBalance({ ...asset, residualValueRappen: floor }, ctx);
      return { ...rest, method: asset.depreciationMethod, explanation: 'assets.depreciation.explain.immediate' };
    }
    return zeroResult(asset, ctx.period, 'immediate_rest_without_rate', 'assets.depreciation.reason.immediate_rest_without_rate');
  }
  if (thisOne) {
    return zeroResult(asset, ctx.period, 'already_charged_this_year', 'assets.depreciation.reason.already_charged_this_year');
  }
  const pct = typeof ctx.immediatePctBp === 'number' && ctx.immediatePctBp > 0 && ctx.immediatePctBp <= 10000 ? ctx.immediatePctBp : 10000;
  // The share is of the BOOK value above the floor at the year's first charge (ESTV Merkblatt A 1995, Ziffer 2:
  // energy-saving and environmental plants "im ersten und im zweiten Jahr bis zu 50% vom Buchwert"), so a second
  // year at 50 % takes half of what is left, not the other half of the cost.
  const room = nbv - floor;
  const amount = pct === 10000 ? room : Math.min(room, Number(roundDiv(BigInt(room) * BigInt(pct), 10000n)));
  const projected = nbv - amount;
  return {
    assetId: asset.id,
    period: ctx.period,
    method: asset.depreciationMethod,
    amountRappen: amount,
    isFinal: projected <= floor,
    projectedNbvAfterRappen: projected,
    explanation: 'assets.depreciation.explain.immediate',
  };
};

// `none` never depreciates; registered so the registry is the single source of truth even for it.
const nonDepreciable: MethodCalculator = (asset, ctx) =>
  zeroResult(asset, ctx.period, 'non_depreciable', 'assets.depreciation.reason.non_depreciable');

registerDepreciationMethod('straight_line', straightLine);
registerDepreciationMethod('declining_balance', decliningBalance);
registerDepreciationMethod('units_of_production', unitsOfProduction);
registerDepreciationMethod('none', nonDepreciable);
registerDepreciationMethod('immediate', immediate);

// --- The pure public engine ------------------------------------------------------------------------

/**
 * The single-period result for one asset. Never writes. The shared guards run first, in this order,
 * so a caller reads exactly one reason:
 *   1. unknown_method       - the key is not registered (impossible after H01 validation).
 *   2. non_depreciable      - method `none`.
 *   3. already_at_residual  - terminal status, or NBV already at/below residual (nothing left).
 *   4. period_already_processed - this period is not after the last one posted (H04 also guards).
 * Only then does the method calculator run against genuine remaining base.
 */
export function calculateDepreciation(asset: AssetSnapshot, context: CalcContext): DepreciationResult {
  const period = context.period;
  const method = asset.depreciationMethod;
  if (!REGISTRY.has(method)) {
    return zeroResult(asset, period, 'unknown_method', 'assets.depreciation.reason.unknown_method');
  }
  if (method === 'none') {
    return zeroResult(asset, period, 'non_depreciable', 'assets.depreciation.reason.non_depreciable');
  }
  const nbv = asset.netBookValueRappen;
  const residual = asset.residualValueRappen;
  if (
    asset.status === 'disposed' ||
    asset.status === 'archived' ||
    asset.status === 'fully_depreciated' ||
    nbv <= residual
  ) {
    return zeroResult(asset, period, 'already_at_residual', 'assets.depreciation.reason.already_at_residual');
  }
  if (asset.lastDepreciationPeriod !== null && period <= asset.lastDepreciationPeriod) {
    return zeroResult(asset, period, 'period_already_processed', 'assets.depreciation.reason.period_already_processed');
  }
  const proRata: ProRataConvention = context.proRata === 'actual_days' ? 'actual_days' : 'full_period';
  const calc = REGISTRY.get(method) as MethodCalculator;
  return calc(asset, { ...context, period, proRata });
}

/** Batch convenience used by the preview verb and by H04. Order-preserving, one result per asset. */
export function calculateDepreciationBatch(
  assets: AssetSnapshot[],
  context: CalcContext,
): DepreciationResult[] {
  return assets.map((a) => calculateDepreciation(a, context));
}

export interface ScheduleOptions {
  unitsForecast?: Record<string, number>;
  proRata?: ProRataConvention;
  /** What a run tells the engine about a month (`monthContext`); absent = the bare engine. */
  contextFor?: (period: string, nbvRappen: number) => CalcContext;
  /** A hard cap on the number of projected lines, so a mis-configured asset cannot loop forever. */
  maxPeriods?: number;
}

export interface ScheduleProjection {
  lines: ScheduleLine[];
  complete: boolean;
  warning?: string;
}

/**
 * Project the remaining schedule for a single asset from `fromPeriod` (inclusive) to `toPeriod`
 * (inclusive, optional). Straight-line and declining project without any external input;
 * units_of_production needs a `unitsForecast` map keyed by period, and without it returns an empty,
 * incomplete projection carrying `units_forecast_required` rather than inventing usage (§2 US-H03.6).
 *
 * The projection runs the SAME per-period engine over a rolling snapshot, so a schedule line is never
 * inconsistent with what a live preview would return, and it stops the moment a line is final (NBV has
 * reached residual). The final line residual-adjusts, so the lines sum to exactly (cost - residual).
 */
export function projectDepreciationSchedule(
  asset: AssetSnapshot,
  fromPeriod: string,
  toPeriod?: string,
  options: ScheduleOptions = {},
): ScheduleProjection {
  const lines: ScheduleLine[] = [];
  if (!isPeriod(fromPeriod)) return { lines, complete: false, warning: 'invalid_period' };
  if (toPeriod !== undefined && !isPeriod(toPeriod)) return { lines, complete: false, warning: 'invalid_period' };
  if (asset.depreciationMethod === 'units_of_production' && options.unitsForecast === undefined) {
    return { lines, complete: false, warning: 'units_forecast_required' };
  }
  const cap = options.maxPeriods ?? 1200; // 100 years of months: a sane ceiling.
  // A rolling snapshot the projection advances period by period.
  let accum = asset.accumulatedDeprRappen;
  let nbv = asset.netBookValueRappen;
  let last = asset.lastDepreciationPeriod;
  let made = asset.unitsMade ?? null;
  let period = fromPeriod;
  let complete = false;
  for (let i = 0; i < cap; i += 1) {
    if (toPeriod !== undefined && period > toPeriod) {
      complete = true; // reached the requested window end with base possibly remaining
      break;
    }
    const rolling: AssetSnapshot = {
      ...asset,
      accumulatedDeprRappen: accum,
      netBookValueRappen: nbv,
      lastDepreciationPeriod: last,
      unitsMade: made,
    };
    const unitsProduced =
      asset.depreciationMethod === 'units_of_production' ? options.unitsForecast?.[period] : undefined;
    const calcCtx: CalcContext = options.contextFor?.(period, nbv) ?? { period };
    if (options.proRata !== undefined) calcCtx.proRata = options.proRata;
    if (unitsProduced !== undefined) calcCtx.unitsProduced = unitsProduced;
    const res = calculateDepreciation(rolling, calcCtx);
    // A zero, non-final result at/after residual means there is nothing left to project: stop clean.
    if (res.amountRappen === 0 && (res.reason === 'already_at_residual' || res.reason === 'non_depreciable')) {
      complete = true;
      break;
    }
    if (res.reason === 'missing_declining_rate') return { lines, complete: false, warning: res.reason };
    accum += res.amountRappen;
    nbv = res.projectedNbvAfterRappen;
    last = period;
    if (made !== null) made += Math.max(0, unitsProduced ?? 0);
    lines.push({
      period,
      amountRappen: res.amountRappen,
      projectedAccumRappen: accum,
      projectedNbvRappen: nbv,
      isFinal: res.isFinal,
    });
    if (res.isFinal) {
      complete = true;
      break;
    }
    period = nextPeriod(period);
  }
  return { lines, complete };
}
