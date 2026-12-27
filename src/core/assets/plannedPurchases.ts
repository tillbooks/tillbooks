/**
 * anlagen-5 (US-H01.29, US-H09.16, US-A40.6): planned purchases, «new van, June, CHF 45'000, five years».
 *
 * A PLAN IS A FORECAST INPUT AND NOTHING ELSE. It posts nothing, pays nothing and is no asset. Two readers use it: the
 * depreciation forecast (what it will cost a month) and the liquidity forecast (the day the money goes). Both read
 * `countedPlans`, so they can never disagree on which plan counts.
 *
 * OFF BY DEFAULT (D172, `assets.planned_purchases`). Off, both forecasts answer what they answered before this module, and
 * the write refuses `setting_off`. Stored plans stay and count again when the setting is on again.
 *
 * WHICH PLAN COUNTS: one still planned whose day has not passed. After its day it is either bought, then the books hold
 * it, or late, then nobody knows the new day: it counts nowhere, and both forecasts say so instead of guessing.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { isCalendarDate } from '../instance/dates.js';
import { computeLineTax } from '../vat/applyVat.js';
import { spanOptions } from './depreciationSpan.js';
import type { SpanAssetRow } from './depreciationSpan.js';
import { projectRuns } from './runCharge.js';

export const PLANNED_PURCHASES_SETTING = 'assets.planned_purchases';

/** §H-ENUM: where a plan stands. */
export const ASSET_PLAN_STATUSES = ['planned', 'bought', 'dropped'] as const;
export type AssetPlanStatus = (typeof ASSET_PLAN_STATUSES)[number];

const NAME_MAX = 200;
const NOTE_MAX = 1000;
/** The whole of a cost in basis points (H00 `residual_value_pct`). */
const WHOLE = 10_000;

interface PlanRow {
  id: string;
  name: string;
  category_id: string;
  category_code: string;
  category_name: string;
  depreciation_method: string;
  declining_rate_bp: number | null;
  category_life: number | null;
  residual_value_pct: number;
  category_residual: number | null;
  planned_on: string;
  pay_on: string | null;
  cost_rappen: number;
  tax_code: string | null;
  useful_life_months: number | null;
  residual_value_rappen: number | null;
  note: string | null;
  status: AssetPlanStatus;
  asset_id: string | null;
  asset_number: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  updated_by: string | null;
}

/** A plan as both forecasts and the list read it: the category's terms filled in, the payment worked out. */
export interface AssetPlan {
  row: PlanRow;
  usefulLifeMonths: number | null;
  residualRappen: number;
  payOn: string;
  /** What leaves the bank: the cost and, under an input tax code, its VAT. Null when the code cannot be read any more. */
  payRappen: number | null;
  /** What the asset will stand at in the books: the cost and the tax nobody gets back (net tax rate method). */
  baseRappen: number;
}

/** A refusal found inside the write: it is thrown, so the key stays free for a true retry (`CreateAssetAbort`, master.ts). */
class PlanAbort {
  constructor(public readonly result: Result) {}
}

/** §H-ENUM (A06 kinds): the codes a purchase carries. The import code's amount IS the tax, so it says nothing of a price. */
const PURCHASE_KINDS: ReadonlySet<string> = new Set(['input', 'reverse_charge', 'none']);

const SELECT = `
  SELECT p.*, c.code AS category_code, c.name AS category_name, c.depreciation_method, c.declining_rate_bp,
         c.useful_life_months AS category_life, c.residual_value_pct, c.residual_value_rappen AS category_residual, a.number AS asset_number
    FROM asset_plan p JOIN asset_category c ON c.workspace_id = p.workspace_id AND c.id = p.category_id
    LEFT JOIN asset a ON a.workspace_id = p.workspace_id AND a.id = p.asset_id
   WHERE p.workspace_id = ?`;

export function plannedPurchasesOn(ctx: WorkspaceContext): boolean {
  return getSetting<boolean>(ctx, PLANNED_PURCHASES_SETTING) === true;
}

/**
 * What a cost under a code pays and what it puts in the books. The supplier charges the input tax, never the Bezugsteuer.
 * A tax that is not deductible (net tax rate method) is part of the asset's cost, as the bill books it (`applyVat`).
 */
function payFor(ctx: WorkspaceContext, costRappen: number, taxCode: string | null, day: string): { refused: Result } | { rappen: number; base: number } {
  if (taxCode === null) return { rappen: costRappen, base: costRappen };
  const tax = computeLineTax(ctx, { amountMinor: costRappen, amountIsGross: false, taxCode, supplyDate: day });
  if (!tax.ok) return { refused: tax };
  const { kind, taxMinor, deductible } = tax as unknown as { kind: string; taxMinor: number; deductible: boolean };
  if (!PURCHASE_KINDS.has(kind)) return { refused: err('invalid_input', { field: 'taxCode', reason: 'not a code for a purchase', kind }) };
  if (!Number.isSafeInteger(costRappen + taxMinor)) return { refused: err('invalid_input', { field: 'costRappen' }) };
  return { rappen: costRappen + (kind === 'input' ? taxMinor : 0), base: costRappen + (deductible ? 0 : taxMinor) };
}

function planOf(ctx: WorkspaceContext, row: PlanRow): AssetPlan {
  const pay = payFor(ctx, row.cost_rappen, row.tax_code, row.planned_on);
  const base = 'base' in pay ? pay.base : row.cost_rappen;
  const residual = row.residual_value_rappen ?? row.category_residual ?? Math.round((base * row.residual_value_pct) / WHOLE);
  return {
    row,
    usefulLifeMonths: row.useful_life_months ?? row.category_life,
    // A category's fixed residual can lie above a small purchase: nothing is written off then, never less than nothing.
    residualRappen: Math.min(residual, base),
    payOn: row.pay_on ?? row.planned_on,
    payRappen: 'rappen' in pay ? pay.rappen : null,
    baseRappen: base,
  };
}

function readPlan(ctx: WorkspaceContext, id: unknown): PlanRow | undefined {
  return typeof id === 'string' ? (ctx.store.db.prepare(`${SELECT} AND p.id = ?`).get(ctx.workspaceId, id) as PlanRow | undefined) : undefined;
}

/** The plans both forecasts count, and how many are late (`WHICH PLAN COUNTS` above). None while the setting is off. */
export function countedPlans(ctx: WorkspaceContext): { plans: AssetPlan[]; late: AssetPlan[] } {
  if (!plannedPurchasesOn(ctx)) return { plans: [], late: [] };
  const today = bookToday(ctx);
  const all = (ctx.store.db.prepare(`${SELECT} AND p.status = 'planned' ORDER BY p.planned_on, p.id`).all(ctx.workspaceId) as PlanRow[]).map((r) => planOf(ctx, r));
  return { plans: all.filter((p) => p.row.planned_on >= today), late: all.filter((p) => p.row.planned_on < today) };
}

/** The plan as an asset nothing was charged on yet, so the forecast asks the calculators of the runs and no second formula. */
export function planAsAsset(ctx: WorkspaceContext, p: AssetPlan): SpanAssetRow {
  return {
    id: p.row.id,
    workspace_id: ctx.workspaceId,
    status: 'active',
    acquisition_date: p.row.planned_on,
    acquisition_cost_rappen: p.baseRappen,
    residual_value_rappen: p.residualRappen,
    useful_life_months: p.usefulLifeMonths,
    depreciation_method: p.row.depreciation_method,
    accumulated_depr_rappen: 0,
    net_book_value_rappen: p.baseRappen,
    last_depreciation_period: null,
    declining_rate_bp: p.row.declining_rate_bp,
    total_estimated_units: null,
    units_made_before: null,
    life_started_on: null,
    units_corrected: null,
    life_from: null,
    charge_from: null,
    depreciation_start_date: null,
    year_shift_year: null,
    year_shift_rappen: null,
  };
}

/**
 * What the plan costs, from the calculators of the runs: its first month, its first two calendar years and the month it is
 * written off. A declining rate ends at its residual, whatever the useful life says, and without one it may never end: null.
 */
function depreciationOf(ctx: WorkspaceContext, p: AssetPlan): Record<string, unknown> | null {
  if (p.row.depreciation_method === 'none') return null;
  const { lines, warning } = projectRuns(ctx, planAsAsset(ctx, p), spanOptions(ctx), '0001-01', undefined, undefined);
  const charged = lines.filter((l) => l.amountRappen > 0);
  const start = charged[0];
  if (warning === 'units_forecast_required' || start === undefined) return null;
  const first = Number(start.period.slice(0, 4));
  const inYear = (y: number): Record<string, unknown> => {
    const of = charged.filter((l) => l.period.startsWith(`${y}-`));
    return { year: y, months: of.length, amountRappen: of.reduce((n, l) => n + l.amountRappen, 0) };
  };
  return { firstRappen: start.amountRappen, years: [inYear(first), inYear(first + 1)], endsOn: charged.find((l) => l.isFinal)?.period ?? null };
}

function view(ctx: WorkspaceContext, p: AssetPlan, today: string): Record<string, unknown> {
  const r = p.row;
  return {
    id: r.id,
    name: r.name,
    categoryId: r.category_id,
    categoryCode: r.category_code,
    categoryName: r.category_name,
    plannedOn: r.planned_on,
    payOn: p.payOn,
    costRappen: r.cost_rappen,
    taxCode: r.tax_code,
    payRappen: p.payRappen,
    assetCostRappen: p.baseRappen,
    depreciationMethod: r.depreciation_method,
    usefulLifeMonths: p.usefulLifeMonths,
    residualValueRappen: p.residualRappen,
    // What the person set apart from the category; null follows it.
    ownUsefulLifeMonths: r.useful_life_months,
    ownResidualRappen: r.residual_value_rappen,
    ownPayOn: r.pay_on,
    depreciation: depreciationOf(ctx, p),
    note: r.note,
    status: r.status,
    late: r.status === 'planned' && r.planned_on < today,
    assetId: r.asset_id,
    assetNumber: r.asset_number,
    createdAt: r.created_at,
    createdBy: r.created_by,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
  };
}

export interface AssetPlanSetInput {
  planId?: string;
  name?: string;
  categoryId?: string;
  plannedOn?: string;
  payOn?: string | null;
  costRappen?: number;
  taxCode?: string | null;
  usefulLifeMonths?: number | null;
  residualValueRappen?: number | null;
  note?: string | null;
  status?: string;
  assetId?: string | null;
  idempotencyKey?: string;
}

/** US-H01.29: write a plan, change one (what is left out stays), or end it as bought or dropped. Books nothing. */
export function assetPlanSet(ctx: WorkspaceContext, input: AssetPlanSetInput): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('idempotency_key_required');
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'asset_plan_set');
  if (replayed !== undefined) return replayed;
  if (!plannedPurchasesOn(ctx)) return err('setting_off', { setting: PLANNED_PURCHASES_SETTING });

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'asset_plan_set', (): Result => {
      const before = input.planId === undefined ? undefined : readPlan(ctx, input.planId);
      if (input.planId !== undefined && before === undefined) throw new PlanAbort(err('not_found', { planId: input.planId }));

      const name = input.name === undefined ? before?.name : typeof input.name === 'string' ? input.name.trim() : '';
      if (name === undefined || name.length === 0 || name.length > NAME_MAX) throw new PlanAbort(err('invalid_input', { field: 'name', max: NAME_MAX }));

      const categoryId = input.categoryId ?? before?.category_id;
      if (typeof categoryId !== 'string' || categoryId.length === 0) throw new PlanAbort(err('invalid_input', { field: 'categoryId' }));
      const category = ctx.store.db.prepare('SELECT active FROM asset_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, categoryId) as { active: number } | undefined;
      if (category === undefined) throw new PlanAbort(err('not_found', { categoryId }));
      if (category.active !== 1 && categoryId !== before?.category_id) throw new PlanAbort(err('category_archived', { categoryId }));

      const plannedOn = input.plannedOn ?? before?.planned_on;
      if (typeof plannedOn !== 'string' || !isCalendarDate(plannedOn)) throw new PlanAbort(err('invalid_input', { field: 'plannedOn' }));
      const payOn = input.payOn === undefined ? (before?.pay_on ?? null) : input.payOn;
      if (payOn !== null && (typeof payOn !== 'string' || !isCalendarDate(payOn))) throw new PlanAbort(err('invalid_input', { field: 'payOn' }));

      const cost = input.costRappen ?? before?.cost_rappen;
      if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost <= 0) throw new PlanAbort(err('invalid_input', { field: 'costRappen' }));
      const taxCode = input.taxCode === undefined ? (before?.tax_code ?? null) : input.taxCode;
      if (taxCode !== null && (typeof taxCode !== 'string' || taxCode.length === 0)) throw new PlanAbort(err('invalid_input', { field: 'taxCode' }));
      const pay = payFor(ctx, cost, taxCode, plannedOn);
      if ('refused' in pay) throw new PlanAbort(pay.refused);

      const life = input.usefulLifeMonths === undefined ? (before?.useful_life_months ?? null) : input.usefulLifeMonths;
      if (life !== null && (!Number.isSafeInteger(life) || life <= 0)) throw new PlanAbort(err('invalid_useful_life', { usefulLifeMonths: life }));
      const residual = input.residualValueRappen === undefined ? (before?.residual_value_rappen ?? null) : input.residualValueRappen;
      if (residual !== null && (!Number.isSafeInteger(residual) || residual < 0 || residual > pay.base)) throw new PlanAbort(err('invalid_residual', { residualValueRappen: residual, cost: pay.base }));
      const note = input.note === undefined ? (before?.note ?? null) : typeof input.note === 'string' && input.note.trim().length > 0 ? input.note.trim() : null;
      if (note !== null && note.length > NOTE_MAX) throw new PlanAbort(err('invalid_input', { field: 'note', max: NOTE_MAX }));

      const status = input.status ?? before?.status ?? 'planned';
      if (!(ASSET_PLAN_STATUSES as readonly string[]).includes(status)) throw new PlanAbort(err('invalid_input', { field: 'status', allowed: [...ASSET_PLAN_STATUSES] }));
      const named = input.assetId === undefined ? (before?.asset_id ?? null) : input.assetId;
      if (input.assetId !== undefined && input.assetId !== null && status !== 'bought') throw new PlanAbort(err('invalid_input', { field: 'assetId', reason: 'only a bought plan names its asset' }));
      const assetId = status === 'bought' ? named : null;
      if (assetId !== null && ctx.store.db.prepare('SELECT 1 FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, assetId) === undefined) throw new PlanAbort(err('not_found', { assetId }));

      const at = ctx.clock.now();
      const id = before?.id ?? ctx.ids.next('aplan');
      const values = [name, categoryId, plannedOn, payOn, cost, taxCode, life, residual, note, status, assetId];
      if (before === undefined) {
        ctx.store.db
          .prepare(
            `INSERT INTO asset_plan (name, category_id, planned_on, pay_on, cost_rappen, tax_code, useful_life_months, residual_value_rappen, note, status, asset_id,
                                     id, workspace_id, created_at, created_by, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(...values, id, ctx.workspaceId, at, ctx.actor, at, ctx.actor);
      } else {
        ctx.store.db
          .prepare(
            `UPDATE asset_plan SET name = ?, category_id = ?, planned_on = ?, pay_on = ?, cost_rappen = ?, tax_code = ?, useful_life_months = ?,
                    residual_value_rappen = ?, note = ?, status = ?, asset_id = ?, updated_at = ?, updated_by = ? WHERE workspace_id = ? AND id = ?`,
          )
          .run(...values, at, ctx.actor, ctx.workspaceId, id);
      }
      ctx.audit.record({ entityKind: 'asset_plan', entityId: id, action: before === undefined ? 'create' : 'update', actor: ctx.actor, at });
      return ok({ plan: view(ctx, planOf(ctx, readPlan(ctx, id) as PlanRow), bookToday(ctx, at)), created: before === undefined });
    });
  } catch (e) {
    if (e instanceof PlanAbort) return e.result;
    throw e;
  }
}

/** US-H01.29: the plans, the next day first; ended ones only when asked for. */
export function assetPlanList(ctx: WorkspaceContext, input: { includeEnded?: boolean } = {}): Result {
  if (input.includeEnded !== undefined && typeof input.includeEnded !== 'boolean') return err('invalid_input', { field: 'includeEnded' });
  const rows = ctx.store.db
    .prepare(`${SELECT}${input.includeEnded === true ? '' : " AND p.status = 'planned'"} ORDER BY p.planned_on, p.id`)
    .all(ctx.workspaceId) as PlanRow[];
  const today = bookToday(ctx);
  const plans = rows.map((r) => planOf(ctx, r));
  return ok({
    used: plannedPurchasesOn(ctx),
    today,
    plans: plans.map((p) => view(ctx, p, today)),
    total: plans.length,
    plannedCostRappen: plans.filter((p) => p.row.status === 'planned').reduce((n, p) => n + p.row.cost_rappen, 0),
  });
}
