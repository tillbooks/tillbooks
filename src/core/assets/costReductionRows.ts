/**
 * The stored refunds of an asset (US-H02.13), read by everything that builds on them: the refund itself, the undo verb
 * and the reverse of a run. Reads only. Every query is scoped to `ctx.workspaceId`.
 */
import type { WorkspaceContext } from '../context.js';

export interface CostReductionRow {
  transaction_id: string;
  correction_transaction_id: string | null;
  asset_id: string;
  refund_of_transaction_id: string;
  vendor_credit_id: string | null;
  treatment: 'spread' | 'at_once' | 'same';
  setting: string;
  refund_rappen: number;
  corrected_rappen: number;
  input_tax_rappen: number;
  at_splits: string;
  life_from_before: string | null;
  units_corrected_before: number | null;
  start_date_before: string | null;
  year_shift_year_before: string | null;
  year_shift_rappen_before: number | null;
  input_tax_before: number | null;
  method_changes: number;
  reason: string | null;
  /** The place of the register row in the asset's history. */
  at: number;
}

/** Where the book value stops: at the residual, and a Sofortabschreibung keeps one franc in the register (`depreciation/engine.ts`). */
export const floorOf = (method: string, residual: number): number => (method === 'immediate' ? Math.max(residual, 100) : residual);

/** The events that gave an asset its cost, and so can be refunded. */
export const COST_EVENTS: readonly string[] = ['acquisition', 'opening', 'split_in', 'additional_capitalisation'];

/** Whether a month was a share of the whole base, and not of what was left. */
export const sharesBase = (t: { method: string; lifeFrom: string | null; unitsCorrected: boolean }): boolean =>
  (t.method === 'straight_line' && t.lifeFrom === null) || (t.method === 'units_of_production' && !t.unitsCorrected);

/**
 * What a part of the cost (`whole`) has caused after each of the `months` of one charge, by the terms it was charged at.
 * `cost` is what the asset cost then, `value` its book value before the charge, `caused` what the part had caused before.
 * The refund works its figure out with this, and the step for older books tells two readings of a charge apart with it.
 */
export function causedInMonths(
  t: { method: string; lifeFrom: string | null; unitsCorrected: boolean; residual: number; valueFrom: string | null },
  cost: number, value: number, months: readonly (readonly [string, number])[], whole: bigint, caused: bigint,
): bigint[] {
  const ofBase = sharesBase(t);
  const floor = floorOf(t.method, t.residual);
  return months.map(([month, amount]) => {
    const ofValue = t.method === 'declining_balance' || (t.method === 'immediate' && t.valueFrom !== null && month >= t.valueFrom);
    const over = ofBase ? cost - t.residual : value - (ofValue ? 0 : floor);
    if (over > 0) caused += ((ofBase ? whole : whole - caused) * BigInt(amount)) / BigInt(over);
    value -= amount;
    if (caused > whole || value <= floor) caused = whole;
    return caused;
  });
}

/** What a part of the cost taken over with depreciation (`opening`) had caused by then: its share of it. */
export function causedAtTakeover(method: string, residual: number, opening: { dc: number; da: number }, whole: bigint): bigint {
  const base = opening.dc - (method === 'declining_balance' ? 0 : residual);
  const caused = base > 0 ? (whole * BigInt(opening.da)) / BigInt(base) : 0n;
  return caused > whole ? whole : caused;
}

const FROM = `SELECT c.*, t.rowid AS at FROM asset_cost_reduction c
    JOIN asset_transaction t ON t.workspace_id = c.workspace_id AND t.id = c.transaction_id
   WHERE c.workspace_id = ?`;
const STANDS = `NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = c.workspace_id
                             AND r.source_document_type = 'asset_transaction' AND r.source_document_id = c.transaction_id)`;

/** The refunds that stand on the asset, oldest first. */
export function standingReductions(ctx: WorkspaceContext, assetId: string): CostReductionRow[] {
  return ctx.store.db.prepare(`${FROM} AND c.asset_id = ? AND ${STANDS} ORDER BY t.rowid`).all(ctx.workspaceId, assetId) as unknown as CostReductionRow[];
}

export function costReductionOf(ctx: WorkspaceContext, transactionId: string): CostReductionRow | undefined {
  return ctx.store.db.prepare(`${FROM} AND c.transaction_id = ?`).get(ctx.workspaceId, transactionId) as CostReductionRow | undefined;
}

/** The standing refund after the place `at` that took depreciation back: what stood before it is not undone under it. */
export function correctedSince(ctx: WorkspaceContext, assetId: string, at: number): string | undefined {
  return standingReductions(ctx, assetId).find((r) => r.at > at && r.corrected_rappen > 0)?.transaction_id;
}

export function methodChangeCount(ctx: WorkspaceContext, assetId: string): number {
  return (ctx.store.db.prepare('SELECT COUNT(*) AS n FROM asset_method_change WHERE workspace_id = ? AND asset_id = ?').get(ctx.workspaceId, assetId) as { n: number }).n;
}
