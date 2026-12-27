/**
 * WHAT A DEPRECIATION RUN CHARGES ONE ASSET, once, for the run that books it and for every read that names the figure
 * before (`asset_depreciation_preview`, `asset_depreciation_schedule`, the H09 forecast).
 *
 * MEASURED before this module (ui-audit assets-3): the preview took the degressive rate, the estimated total units,
 * the pro-rata rule and the days per call, the run took only the units, and the preview called the bare engine without
 * the workspace's run settings. One asset, one month, two figures: preview CHF 1'500.00 against a refused run, 677.42
 * against 1'000.00 booked, 59'999.00 against 47'999.20 booked. The rule since then:
 *
 *  - A value of the ASSET (rate, estimated total units, useful life) is read from the asset row and from nowhere else.
 *    One that is missing is named (`missing_declining_rate`, `missing_units_estimate`); one sent with a call is refused.
 *  - A value of the PERIOD (units produced, days in service, the pro-rata rule) is taken by the run and by the preview
 *    in the same words, through the same check, and the run stores it on its line.
 *
 * Reads only, every one scoped to `ctx.workspaceId` or to a row that already is.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { daysInPeriod, projectDepreciationSchedule } from './depreciation/engine.js';
import type { ScheduleProjection } from './depreciation/engine.js';
import { depreciationStartDate, monthContext, nextDueMonth, planSpan, snapshotOf, spanOptions, startMonth } from './depreciationSpan.js';
import type { PeriodRange, ProRataSetting, SpanAssetRow, SpanOptions, SpanPlan } from './depreciationSpan.js';
import { rawReversedEvent } from './reversal.js';
import { costCentersOn } from './costCenterShares.js';

/** A sanity bound on a period's production figure (one trillion units). Nothing a Swiss KMU makes in
 * a month comes near it; a typo, a millisecond timestamp or a float pasted into the field does. */
export const MAX_UNITS_PER_PERIOD = 1_000_000_000_000;

const PRO_RATA: readonly ProRataSetting[] = ['full_period', 'actual_days', 'next_month'];

/** The asset columns a charge is decided on. */
export interface ChargeAssetRow extends SpanAssetRow {
  category_id: string;
  cost_center_id?: string | null;
}

/** The period inputs of a run or a preview, checked. */
export interface ChargeInputs {
  opts: SpanOptions;
  /** True when the call names a pro-rata rule other than the workspace's (audited on the run). */
  proRataOverridden: boolean;
  units: Record<string, number>;
  days: Record<string, number>;
}

/** The workspace's run settings, with the call's own pro-rata rule when it names one. */
export function chargeOptions(ctx: WorkspaceContext, proRata: unknown): SpanOptions | Err {
  const opts = spanOptions(ctx);
  if (proRata === undefined || proRata === null || proRata === '') return opts;
  if (!(PRO_RATA as readonly unknown[]).includes(proRata)) return err('invalid_input', { field: 'proRata', allowed: [...PRO_RATA] });
  return { ...opts, proRata: proRata as ProRataSetting };
}

export function isErrResult(v: object): v is Err {
  return 'ok' in v && (v as { ok: unknown }).ok === false;
}

/** A per-asset map of whole numbers, or the refusal naming the entry. */
function wholeNumbers(raw: unknown, field: string, name: string, min: number, max: number): Record<string, number> | Err {
  const out: Record<string, number> = {};
  if (raw === undefined) return out;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return err('invalid_input', { field });
  for (const [assetId, v] of Object.entries(raw as Record<string, unknown>)) {
    // isSafeInteger, not isInteger: `Number.isInteger(1e300)` is TRUE, so 1e300, 1e21 and MAX_VALUE all passed and
    // then sat in the INTEGER audit column of the line as a float. The engine also multiplies in BigInt, where a
    // fraction throws. Zero units is a legitimate statement (nothing was produced), not an error.
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
      return err('invalid_input', { field, assetId, [name]: v, ...(min > 0 ? { min } : {}), max });
    }
    out[assetId] = v;
  }
  return out;
}

/** The units produced per asset: one check for the run, both previews and what is typed for a run not booked yet. */
export function readUnits(raw: unknown): Record<string, number> | Err {
  return wholeNumbers(raw, 'unitsByAsset', 'unitsProduced', 0, MAX_UNITS_PER_PERIOD);
}

/**
 * The period inputs, the same for the run and the preview. A rate or a total sent with the call is refused with the
 * verbs that store it: taken here it would be a figure no later run knows.
 */
export function readChargeInputs(
  ctx: WorkspaceContext,
  range: PeriodRange,
  input: { proRata?: unknown; unitsByAsset?: unknown; daysByAsset?: unknown; paramsByAsset?: unknown },
): ChargeInputs | Err {
  if (input.paramsByAsset !== undefined) return assetValueRefusal('paramsByAsset');
  const opts = chargeOptions(ctx, input.proRata);
  if (isErrResult(opts)) return opts;
  const units = readUnits(input.unitsByAsset);
  if (isErrResult(units)) return units;
  const days = wholeNumbers(input.daysByAsset, 'daysByAsset', 'daysInService', 1, daysInPeriod(range.end));
  if (isErrResult(days)) return days;
  if (Object.keys(days).length > 0) {
    // Days say how much of ONE month counts, so they need a month's run and the by-days rule.
    if (range.kind !== 'month') return err('invalid_input', { field: 'daysByAsset', reason: 'month_run_only', period: range.label });
    if (opts.proRata !== 'actual_days') return err('invalid_input', { field: 'daysByAsset', reason: 'needs_actual_days', proRata: opts.proRata });
  }
  return { opts, proRataOverridden: opts.proRata !== spanOptions(ctx).proRata, units, days };
}

/** A value of the asset sent with a call: refused, naming the verbs that store it. */
export function assetValueRefusal(field: string): Err {
  return err('invalid_input', { field, reason: 'stored_on_asset', storeWith: ['asset_update', 'asset_method_change'] });
}

/**
 * Days can only cut a month that is charged by time; stated for another method they would be lost without a word. In the
 * month an asset starts they are at most the days from its start on.
 */
export function daysRefusal(a: ChargeAssetRow, range: PeriodRange, inputs: ChargeInputs): Err | null {
  const days = inputs.days[a.id];
  if (days === undefined) return null;
  if (a.depreciation_method !== 'straight_line' && a.depreciation_method !== 'declining_balance') {
    return err('invalid_input', { field: 'daysByAsset', assetId: a.id, reason: 'method_not_by_days', depreciationMethod: a.depreciation_method });
  }
  const start = depreciationStartDate(a);
  const max = daysInPeriod(range.end) - Number(start.slice(8, 10)) + 1;
  if (start.slice(0, 7) === range.end && days > max) return err('invalid_input', { field: 'daysByAsset', assetId: a.id, daysInService: days, min: 1, max, reason: 'before_start' });
  return null;
}

/** Days for an asset the call does not charge say something about nothing: refused, never dropped. `selected` is the
 * list the call names; without one every asset of the book is. An asset the call leaves out is not selected either.
 * §H-TENANT: a foreign id reads as unknown. */
export function strayDaysRefusal(ctx: WorkspaceContext, inputs: ChargeInputs, selected: readonly string[] | undefined, leftOut: readonly string[] = []): Err | null {
  for (const assetId of Object.keys(inputs.days)) {
    if ((selected !== undefined && !selected.includes(assetId)) || leftOut.includes(assetId)) return err('invalid_input', { field: 'daysByAsset', assetId, reason: 'not_selected' });
    if (ctx.store.db.prepare('SELECT 1 FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, assetId) === undefined) return err('not_found', { assetId });
  }
  return null;
}

/** The cost centre a line posts against: the asset's own, else its category's default, else none. */
export function costCenterFor(ctx: WorkspaceContext, asset: ChargeAssetRow): string | null {
  // an-stamm-cost-center: the asset's own cost centre wins over its category's default.
  if (typeof asset.cost_center_id === 'string' && asset.cost_center_id.length > 0) return asset.cost_center_id;
  const row = ctx.store.db
    .prepare('SELECT default_cost_center_id FROM asset_category WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, asset.category_id) as { default_cost_center_id: string | null } | undefined;
  const cc = row?.default_cost_center_id;
  return typeof cc === 'string' && cc.length > 0 ? cc : null;
}

/** Why this asset cannot be charged in this period, or null when it can. The order matters: the first true statement
 * about the asset is the one the operator is told. */
export function ineligibleReason(
  ctx: WorkspaceContext,
  a: ChargeAssetRow,
  range: PeriodRange,
  opts: SpanOptions,
  filter: { costCenterId?: string; categoryId?: string } = {},
): string | null {
  if (a.depreciation_method === 'none') return 'non_depreciable';
  if (a.status === 'draft') return 'asset_draft';
  if (a.status === 'disposed' || a.status === 'archived') return 'asset_terminal';
  if (a.accumulated_depr_rappen >= a.acquisition_cost_rappen - a.residual_value_rappen) return 'already_at_residual';
  // D170: a cost event whose entry a raw Storno took out (a book from before the undo verb) would be
  // depreciated on a cost the GL no longer carries; asset_transaction_reverse closes it first.
  if (rawReversedEvent(ctx, a.id, ['acquisition', 'opening', 'additional_capitalisation', 'cost_reduction']) !== null) return 'asset_posting_reversed';
  if (a.last_depreciation_period !== null && range.end <= a.last_depreciation_period) return 'period_already_processed';
  // an-use-before-acquisition (Fix): never a month before the depreciation start, nor before a change takes effect.
  if (nextDueMonth(ctx, a, opts.proRata) > range.end) return startMonth(a, opts.proRata) > range.end ? 'not_yet_in_service' : 'starts_later';
  if (filter.categoryId !== undefined && a.category_id !== filter.categoryId) return 'filtered_out';
  // anlagen-4: an asset divided among cost centres counts for each of them, and is then charged whole.
  if (filter.costCenterId !== undefined && !costCentersOn(ctx, a.id, `${range.end}-${String(daysInPeriod(range.end)).padStart(2, '0')}`, costCenterFor(ctx, a)).includes(filter.costCenterId)) return 'filtered_out';
  return null;
}

/** An asset's charge for the period: the run's own plan, with the reason when it comes to nothing. */
export interface Charge {
  plan: SpanPlan;
  /** Set exactly when `plan.amountRappen` is 0. */
  reason?: string;
  /** The period figures the amount was computed from; null where the method takes none. */
  unitsProduced: number | null;
  daysInService: number | null;
}

export function chargeFor(ctx: WorkspaceContext, a: ChargeAssetRow, range: PeriodRange, inputs: ChargeInputs): Charge {
  const units = inputs.units[a.id];
  const days = inputs.days[a.id];
  const plan = planSpan(ctx, a, range, inputs.opts, units, days);
  const base: Charge = {
    plan,
    unitsProduced: a.depreciation_method === 'units_of_production' && units !== undefined ? units : null,
    daysInService: days !== undefined && plan.monthAmounts[range.end] !== undefined ? days : null,
  };
  if (plan.amountRappen > 0) return base;
  // The engine says `missing_production_data` for TWO different absences, and pointing an operator at the figure they
  // just supplied is no answer. Without `totalEstimatedUnits` there is no denominator to allocate over, and that is
  // fixed on the asset rather than on the run. (Split here, not in the engine: H03's reason vocabulary is its own.)
  const reason =
    plan.reason === 'missing_production_data' && !(typeof a.total_estimated_units === 'number' && a.total_estimated_units > 0)
      ? 'missing_units_estimate'
      : (plan.reason ?? 'zero_amount');
  return { ...base, reason };
}

/**
 * The months from `fromPeriod` on, charged as the runs would charge them: the run settings, and never a month before
 * the asset's next due one. A units asset needs its forecast, which is a guess of the future and no period figure.
 */
export function projectRuns(
  ctx: WorkspaceContext,
  a: SpanAssetRow,
  opts: SpanOptions,
  fromPeriod: string,
  toPeriod: string | undefined,
  unitsForecast: Record<string, number> | undefined,
): ScheduleProjection {
  const due = nextDueMonth(ctx, a, opts.proRata);
  // Whether a Sofortabschreibung still has its share depends on every month since: they are gone through and left out.
  const start = due > fromPeriod || a.depreciation_method === 'immediate' ? due : fromPeriod;
  const projection = projectDepreciationSchedule(snapshotOf(ctx, a), start, toPeriod, {
    contextFor: monthContext(ctx, a, opts),
    ...(unitsForecast === undefined ? {} : { unitsForecast }),
  });
  return start < fromPeriod ? { ...projection, lines: projection.lines.filter((line) => line.period >= fromPeriod) } : projection;
}
