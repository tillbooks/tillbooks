/**
 * A requisition's estimate in the BASE currency. A need keeps its supplier's currency (a EUR price is a EUR estimate), but
 * the approval threshold and the pipeline sums are in the base currency, so the total is converted at the day's rate:
 * 50.00 EUR is never compared or added as CHF 50.00. Null when no rate is known for the day: the caller says so and never
 * guesses (a submit then asks for an approval). The rounding is the approval one, away from zero. A read; §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import { approvalBaseMinor } from '../fx/rateMath.js';
import { getSetting } from '../settings/settings.js';
import { resolveFxRate } from '../fx/rates.js';
import { bookToday } from '../time/day.js';

/** The requests of the workspace with a line nobody has a price for: their total is not known. §H-TENANT. */
export function unpricedRequisitions(ctx: WorkspaceContext): ReadonlySet<string> {
  const rows = ctx.store.db.prepare('SELECT DISTINCT requisition_id AS id FROM requisition_line WHERE workspace_id = ? AND price_unknown = 1').all(ctx.workspaceId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/** The estimate of one request in its currency, null while a line of it has no price (or for an unknown id). */
export function requisitionEstimate(ctx: WorkspaceContext, requisitionId: string): number | null {
  const row = ctx.store.db
    .prepare(
      `SELECT total_estimated_rappen AS total, EXISTS (SELECT 1 FROM requisition_line l WHERE l.workspace_id = r.workspace_id AND l.requisition_id = r.id AND l.price_unknown = 1) AS unpriced
         FROM requisition r WHERE r.workspace_id = ? AND r.id = ?`,
    )
    .get(ctx.workspaceId, requisitionId) as { total: number; unpriced: number } | undefined;
  return row === undefined || row.unpriced === 1 ? null : row.total;
}

/** Does a request without a known value always wait for an approval (`requisitions.unpriced_approval`, the default)? */
export function unpricedNeedsApproval(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'requisitions.unpriced_approval') !== 'by_limit';
}

export function requisitionBaseRappen(ctx: WorkspaceContext, req: { currency: string; total_estimated_rappen: number }, day: string = bookToday(ctx)): number | null {
  if (req.total_estimated_rappen === 0) return 0;
  const fx = resolveFxRate(ctx, { currency: req.currency, date: day });
  if (!fx.ok) return null;
  return req.currency === fx.resolved.baseCurrency ? req.total_estimated_rappen : approvalBaseMinor(req.total_estimated_rappen, fx.resolved.rateScaled);
}
