/**
 * THE TERMS A CHARGE WAS WORKED OUT WITH (US-H02.14, `docs/planning/design/asset-refund-paper.md`). What a later refund
 * takes back, and what the year-end check allows, depends on how each month was charged. Terms change in several ways
 * (method, life, units, refund, split, a setting), so they are kept with the charge and never worked out afterwards.
 *
 * One writer: the posting of a run, from the asset row and the plan it posts. Every query is scoped to `ctx.workspaceId`.
 */
import type { WorkspaceContext } from '../context.js';
import type { SpanAssetRow, SpanPlan } from './depreciationSpan.js';

export interface ChargeTerms {
  method: string;
  life: number | null;
  rateBp: number | null;
  lifeFrom: string | null;
  unitsCorrected: boolean;
  residual: number;
  valueFrom: string | null;
  openingBase: Record<string, number> | null;
  estimated: boolean;
}

export function writeTerms(ctx: Pick<WorkspaceContext, 'store' | 'workspaceId'>, transactionId: string, assetId: string, t: ChargeTerms): void {
  ctx.store.db
    .prepare(
      `INSERT INTO asset_charge_terms (transaction_id, workspace_id, asset_id, method, life_months, rate_bp, life_from, units_corrected, residual_rappen, value_from, opening_base, estimated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(transactionId, ctx.workspaceId, assetId, t.method, t.life, t.rateBp, t.lifeFrom, t.unitsCorrected ? 1 : 0, t.residual, t.valueFrom, t.openingBase === null ? null : JSON.stringify(t.openingBase), t.estimated ? 1 : 0);
}

/** Keeps the terms of the charge `transactionId`. `asset` is the row before the charge, `plan` the one that gave its amount. */
export function keepChargeTerms(ctx: WorkspaceContext, transactionId: string, asset: SpanAssetRow, plan: SpanPlan): void {
  writeTerms(ctx, transactionId, asset.id, {
    method: asset.depreciation_method,
    life: asset.useful_life_months,
    rateBp: asset.declining_rate_bp,
    lifeFrom: asset.life_from,
    unitsCorrected: asset.units_corrected === 1,
    residual: asset.residual_value_rappen,
    valueFrom: plan.valueFrom,
    openingBase: plan.openingBase,
    estimated: false,
  });
}

/** The terms of an asset's own charges, by the id of their register row. */
export function chargeTermsOf(ctx: WorkspaceContext, assetId: string): Map<string, ChargeTerms> {
  const rows = ctx.store.db.prepare('SELECT * FROM asset_charge_terms WHERE workspace_id = ? AND asset_id = ?').all(ctx.workspaceId, assetId) as {
    transaction_id: string; method: string; life_months: number | null; rate_bp: number | null; life_from: string | null; units_corrected: number; residual_rappen: number; value_from: string | null; opening_base: string | null; estimated: number;
  }[];
  return new Map(
    rows.map((r) => [
      r.transaction_id,
      {
        method: r.method, life: r.life_months, rateBp: r.rate_bp, lifeFrom: r.life_from, unitsCorrected: r.units_corrected === 1, residual: r.residual_rappen, valueFrom: r.value_from,
        openingBase: r.opening_base === null ? null : (JSON.parse(r.opening_base) as Record<string, number>), estimated: r.estimated === 1,
      },
    ]),
  );
}
