/**
 * H03, the ctx-facing depreciation surface: the four MCP/REST verbs (preview, schedule, methods,
 * method_set_enabled) plus the two things they need that the pure engine does not: reading an asset
 * snapshot from the store (§H-TENANT) and the per-workspace method-enablement flag.
 *
 * THE PURE ENGINE (`engine.ts`) DOES THE MONEY MATH; this module only marshals data in and out. Every
 * read is scoped to `ctx.workspaceId`, so a foreign asset id resolves to `undefined` and is rejected
 * with `not_found` BEFORE any number is computed (§H-TENANT, US-H03.7). The three read verbs write
 * nothing; the one write verb (enablement) is idempotent and upserts a single row.
 *
 * WHAT IS SHOWN IS WHAT IS BOOKED: the preview is the run's own plan (`runCharge.ts`), read without writing, and the
 * schedule projects with the run's settings. The rate and the estimated total units are the asset's; a call that
 * brings its own is refused.
 */

import { DEFAULT_OFF_METHODS } from '../category.js';
import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { hasDepreciationMethod, isPeriod, daysInPeriod } from './engine.js';
import type { DepreciationResult, MethodDescriptor, ScheduleLine } from './types.js';
import { DEPRECIATION_METHODS } from '../category.js';
import { assetsSetupDenied } from '../setupRight.js';
import { nextDueMonth, askedRunPeriod, planSpan, runPeriodOf } from '../depreciationSpan.js';
import type { PeriodRange, SpanOptions } from '../depreciationSpan.js';
import { assetValueRefusal, chargeFor, chargeOptions, daysRefusal, ineligibleReason, isErrResult, projectRuns, readChargeInputs, strayDaysRefusal } from '../runCharge.js';
import type { ChargeAssetRow, ChargeInputs } from '../runCharge.js';
import { getSetting } from '../../settings/settings.js';

function readAssetRow(ctx: WorkspaceContext, id: string): ChargeAssetRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as ChargeAssetRow | undefined;
}

// --- Method registry + workspace enablement --------------------------------------------------------

const METHOD_LABEL: Record<string, { requiresUnits: boolean; requiresRate: boolean }> = {
  straight_line: { requiresUnits: false, requiresRate: false },
  declining_balance: { requiresUnits: false, requiresRate: true },
  units_of_production: { requiresUnits: true, requiresRate: false },
  none: { requiresUnits: false, requiresRate: false },
  immediate: { requiresUnits: false, requiresRate: false },
};

/** The workspace's disabled-method set, read WITHOUT writing (absence means enabled). */
function disabledMethods(ctx: WorkspaceContext): Set<string> {
  const rows = ctx.store.db
    .prepare('SELECT method_key, enabled FROM asset_depreciation_method_setting WHERE workspace_id = ?')
    .all(ctx.workspaceId) as { method_key: string; enabled: number }[];
  // D241: a default-off method (the Sofortabschreibung) is disabled until a row switches it on.
  const out = new Set<string>(DEFAULT_OFF_METHODS);
  for (const r of rows) {
    if (r.enabled === 0) out.add(r.method_key);
    else out.delete(r.method_key);
  }
  return out;
}

/** D241: is a method switched on in this workspace? Read by the asset and category verbs. */
export function isMethodEnabled(ctx: WorkspaceContext, key: string): boolean {
  return !disabledMethods(ctx).has(key);
}

/** List the registered methods with this workspace's enablement flags. Read-only (§6 secondary surface). */
export function listDepreciationMethods(ctx: WorkspaceContext): Result {
  const disabled = disabledMethods(ctx);
  const methods: MethodDescriptor[] = DEPRECIATION_METHODS.map((key) => {
    const meta = METHOD_LABEL[key] ?? { requiresUnits: false, requiresRate: false };
    return {
      key,
      labelKey: `assets.depreciation.method.${key}`,
      descriptionKey: `assets.depreciation.methodDesc.${key}`,
      requiresUnits: meta.requiresUnits,
      requiresRate: meta.requiresRate,
      enabled: !disabled.has(key),
    };
  });
  return ok({ methods });
}

export interface SetMethodEnabledInput {
  methodKey?: string;
  enabled?: boolean;
  idempotencyKey?: string;
}

/** Enable or disable a method for this workspace. The `none` method can never be disabled (a
 * non-depreciating asset must always be expressible). Idempotent on the (workspace, method) row. */
export function setMethodEnabled(ctx: WorkspaceContext, input: SetMethodEnabledInput): Result {
  const setupDenied = assetsSetupDenied(ctx); if (setupDenied !== undefined) return setupDenied; // D241 an-perm-setup
  const key = typeof input.methodKey === 'string' ? input.methodKey : '';
  if (!hasDepreciationMethod(key)) {
    return err('unknown_method', { methodKey: input.methodKey, allowed: [...DEPRECIATION_METHODS] });
  }
  if (typeof input.enabled !== 'boolean') return err('invalid_input', { field: 'enabled' });
  if (key === 'none' && input.enabled === false) {
    return err('method_locked', { methodKey: key, reason: 'none_is_always_available' });
  }

  const run = (): Result => {
    ctx.store.db
      .prepare(
        `INSERT INTO asset_depreciation_method_setting (workspace_id, method_key, enabled, updated_at, updated_by)
           VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, method_key)
           DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(ctx.workspaceId, key, input.enabled ? 1 : 0, ctx.clock.now(), ctx.actor);
    const disabled = disabledMethods(ctx);
    return ok({
      method: {
        key,
        labelKey: `assets.depreciation.method.${key}`,
        descriptionKey: `assets.depreciation.methodDesc.${key}`,
        requiresUnits: METHOD_LABEL[key]?.requiresUnits ?? false,
        requiresRate: METHOD_LABEL[key]?.requiresRate ?? false,
        enabled: !disabled.has(key),
      },
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_depr_method_set_enabled', run);
  }
  return run();
}

// --- Preview + schedule (pure reads over the engine) -----------------------------------------------

/** Read a plain string-keyed record from an untrusted input value, or undefined. */
function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export interface PreviewInput {
  /** A month, a quarter (`YYYY-Qn`) or a year, as a run names it. */
  period?: string;
  assetIds?: unknown;
  proRata?: string;
  unitsByAsset?: unknown;
  daysByAsset?: unknown;
  /** Refused: a rate or a total is stored on the asset. */
  paramsByAsset?: unknown;
}

/** One asset's preview: what a run of this period would write on its line, or why it would write none. */
function previewOf(ctx: WorkspaceContext, row: ChargeAssetRow, range: PeriodRange, inputs: ChargeInputs, gapRefused: boolean): Record<string, unknown> {
  const nothing = (reason: string, extra: Record<string, unknown> = {}) => ({
    assetId: row.id,
    period: range.label,
    method: row.depreciation_method,
    amountRappen: 0,
    isFinal: false,
    projectedNbvAfterRappen: Math.max(row.net_book_value_rappen, row.residual_value_rappen),
    reason,
    explanation: `assets.depreciation.reason.${reason}`,
    ...extra,
  });
  const out = ineligibleReason(ctx, row, range, inputs.opts);
  if (out !== null) return nothing(out);
  const { plan, reason, unitsProduced, daysInService } = chargeFor(ctx, row, range, inputs);
  if (reason !== undefined) return nothing(reason);
  // `assets.period_gap = reject`: the run is refused until the earlier period ran, so there is no amount to name.
  if (gapRefused && plan.gapMonths.length > 0) return nothing('period_gap', { gapMonths: plan.gapMonths });
  const last = plan.last as DepreciationResult;
  return {
    assetId: row.id,
    period: range.label,
    method: row.depreciation_method,
    amountRappen: plan.amountRappen,
    isFinal: plan.isFinal,
    ...(last.remainingLifeMonths === undefined ? {} : { remainingLifeMonths: last.remainingLifeMonths }),
    ...(last.remainingUnits === undefined ? {} : { remainingUnits: last.remainingUnits }),
    projectedNbvAfterRappen: plan.nbvAfterRappen,
    explanation: last.explanation,
    // Named only where they say something, so a checklist's evidence hash moves exactly when a figure does.
    ...(plan.months > 1 ? { fromPeriod: plan.fromPeriod, months: plan.months } : {}),
    ...(plan.gapMonths.length > 0 ? { gapMonths: plan.gapMonths } : {}),
    ...(unitsProduced === null ? {} : { unitsProduced }),
    ...(daysInService === null ? {} : { daysInService }),
  };
}

/**
 * US-H03.5, the side-effect-free preview: for a list of asset ids (or every asset on the books when none are given)
 * exactly what a run of the period would book, to the Rappen, from the same inputs. A foreign or unknown asset id is
 * rejected with `not_found` before any calculation, so numbers never leak across a tenant boundary (US-H03.7).
 */
export function previewDepreciation(ctx: WorkspaceContext, input: PreviewInput): Result {
  const range = askedRunPeriod(ctx, input.period);
  if ('ok' in range) return range;
  const inputs = readChargeInputs(ctx, range, input);
  if (isErrResult(inputs)) return inputs;

  let rows: ChargeAssetRow[];
  if (input.assetIds !== undefined) {
    if (!Array.isArray(input.assetIds)) return err('invalid_input', { field: 'assetIds' });
    rows = [];
    for (const raw of input.assetIds) {
      if (typeof raw !== 'string' || raw.length === 0) return err('invalid_input', { field: 'assetIds' });
      const row = readAssetRow(ctx, raw);
      if (row === undefined) return err('not_found', { assetId: raw }); // §H-TENANT: foreign id, no leak.
      rows.push(row);
    }
  } else {
    rows = ctx.store.db
      .prepare(
        // an-use-yearclose-draft (Fix, D241): a DRAFT is not on the books (no acquisition posted), and the
        // run skips it, so the sweep must too: one draft used to keep the year-close probe red forever.
        `SELECT * FROM asset WHERE workspace_id = ? AND status NOT IN ('archived', 'disposed', 'draft') ORDER BY number`,
      )
      .all(ctx.workspaceId) as ChargeAssetRow[];
  }
  const stray = strayDaysRefusal(ctx, inputs, input.assetIds === undefined ? undefined : rows.map((r) => r.id));
  if (stray !== null) return stray;
  for (const row of rows) {
    // An asset the run does not charge is answered with its own reason, as the run answers it.
    const noDays = ineligibleReason(ctx, row, range, inputs.opts) === null ? daysRefusal(row, range, inputs) : null;
    if (noDays !== null) return noDays;
  }
  const gapRefused = getSetting<string>(ctx, 'assets.period_gap') === 'reject';
  return ok({ period: range.label, results: rows.map((row) => previewOf(ctx, row, range, inputs, gapRefused)) });
}

export interface ScheduleInput {
  assetId?: string;
  fromPeriod?: string;
  toPeriod?: string;
  proRata?: string;
  unitsForecast?: unknown;
  /** Refused: a rate or a total is stored on the asset. */
  params?: unknown;
  /** True: the plan of the runs to come (`runPlan`), months never booked included. */
  catchUp?: unknown;
}

/** The longest plan, in months: the ceiling the plain projection has too. */
const PLAN_MONTHS = 1200;

/** `month` moved by `n` months, both `YYYY-MM`. */
function addMonths(month: string, n: number): string {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/**
 * The plan of an asset as the depreciation runs will book it (ui-audit assets-2), by the run's own `planSpan`.
 *
 * WHICH FIGURE IS RIGHT WHEN MONTHS WERE NEVER BOOKED, under `assets.period_gap`:
 *  - `warn` (default, "Nachholen mit Warnung"): the run is. The next run charges every month since the asset's next
 *    due month, so a plan that starts in the current month names a charge no run books and closes each year too high.
 *    The plan starts at the next due month and marks the months before the current run period `skipped`.
 *  - `reject` ("Ablehnen"): a run over the gap is refused, so there is no run whose figure the plan could show. The
 *    plan stays the plain projection from the asked month (null here).
 *
 * Null also where no run would charge the asset as it stands: a draft, a closed asset, no depreciation, units (no
 * time basis), or a degressive asset without a stored rate (the projection names it). Reads only; what a run books does not pass through here.
 */
function runPlan(ctx: WorkspaceContext, row: ChargeAssetRow, opts: SpanOptions, fromPeriod: string, toPeriod: string | undefined): ScheduleLine[] | null {
  if (row.status !== 'active' || row.depreciation_method === 'none' || row.depreciation_method === 'units_of_production') return null;
  if (row.depreciation_method === 'declining_balance' && row.declining_rate_bp === null) return null;
  const runStart = runPeriodOf(ctx, fromPeriod).start;
  const due = nextDueMonth(ctx, row, opts.proRata);
  if (due < runStart && getSetting<string>(ctx, 'assets.period_gap') === 'reject') return null;
  const end = toPeriod ?? addMonths(due, PLAN_MONTHS - 1);
  const plan = planSpan(ctx, row, { label: end, kind: 'month', start: runStart, end }, opts, undefined);
  let accum = row.accumulated_depr_rappen;
  let nbv = row.net_book_value_rappen;
  const months = Object.entries(plan.monthAmounts);
  return months.map(([period, amountRappen], i) => {
    accum += amountRappen;
    nbv -= amountRappen;
    return {
      period,
      amountRappen,
      projectedAccumRappen: accum,
      projectedNbvRappen: nbv,
      isFinal: plan.isFinal && i === months.length - 1,
      ...(period < runStart ? { skipped: true as const } : {}),
    };
  });
}

/**
 * US-H03.6, the forward schedule for one asset. Pure and tenant-scoped: a foreign id is `not_found`.
 * A units-of-production asset needs a `unitsForecast` map or the projection comes back incomplete with
 * a `units_forecast_required` warning rather than inventing usage. `catchUp` asks for the plan of the
 * runs to come instead (`runPlan`). Both follow the run settings; the rate and the total units are the asset's own.
 */
export function scheduleDepreciation(ctx: WorkspaceContext, input: ScheduleInput): Result {
  if (typeof input.assetId !== 'string' || input.assetId.length === 0) {
    return err('invalid_input', { field: 'assetId' });
  }
  if (!isPeriod(input.fromPeriod)) return err('invalid_period', { period: input.fromPeriod, field: 'fromPeriod' });
  if (input.toPeriod !== undefined && !isPeriod(input.toPeriod)) {
    return err('invalid_period', { period: input.toPeriod, field: 'toPeriod' });
  }
  if (input.params !== undefined) return assetValueRefusal('params');
  const opts = chargeOptions(ctx, input.proRata);
  if (isErrResult(opts)) return opts;
  const row = readAssetRow(ctx, input.assetId);
  if (row === undefined) return err('not_found', { assetId: input.assetId });

  if (input.catchUp === true) {
    const lines = runPlan(ctx, row, opts, input.fromPeriod as string, input.toPeriod);
    if (lines !== null) {
      const complete = input.toPeriod !== undefined || lines[lines.length - 1]?.isFinal === true;
      return ok({ assetId: row.id, method: row.depreciation_method, complete, warning: undefined, lines });
    }
  }

  const forecastRec = asRecord(input.unitsForecast);
  const unitsForecast = forecastRec
    ? Object.fromEntries(
        Object.entries(forecastRec).filter(([, v]) => typeof v === 'number') as [string, number][],
      )
    : undefined;

  const projection = projectRuns(ctx, row, opts, input.fromPeriod as string, input.toPeriod, unitsForecast);
  return ok({
    assetId: row.id,
    method: row.depreciation_method,
    complete: projection.complete,
    warning: projection.warning,
    lines: projection.lines,
  });
}

// Re-export the pure helpers a caller (H04, tests) reaches for through this module.
export { daysInPeriod };
