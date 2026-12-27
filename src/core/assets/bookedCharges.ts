/**
 * anlagen-5 (US-H09.16): what the books already charged in each month, so a view of a whole year stands on one answer: the
 * booked months from here, the open ones from the forecast.
 *
 * A run line counts in the months it charged (`lineMonthAmounts`), not in the month it was booked: a run over November to
 * February leaves two months in the old year. An extra depreciation, a Wertberichtigung and the correction after a refund
 * count in the month of their day. What was taken back counts nowhere, neither the charge nor its mirror.
 */

import type { WorkspaceContext } from '../context.js';
import { lineMonthAmounts } from './depreciationSpan.js';
import type { LineMonthsRow } from './depreciationSpan.js';

export interface BookedAsset {
  assetId: string;
  number: string;
  name: string;
  lines: Array<{ period: string; amountRappen: number }>;
}

/**
 * Every asset with a charge in the window, disposed and archived ones too: the books hold it either way. `of` narrows the
 * assets (alias `a`, the workspace included) as the caller narrowed its own.
 */
export function bookedCharges(ctx: WorkspaceContext, fromPeriod: string, toPeriod: string, of: { where: string; params: readonly unknown[] }): BookedAsset[] {
  const runLines = ctx.store.db
    .prepare(
      `SELECT l.asset_id, l.amount_rappen, l.from_period, l.months, l.month_amounts, r.period, r.period_end
         FROM asset_depreciation_line l
         JOIN asset_depreciation_run r ON r.workspace_id = l.workspace_id AND r.id = l.run_id
        WHERE l.workspace_id = ? AND r.status = 'posted'`,
    )
    .all(ctx.workspaceId) as Array<LineMonthsRow & { asset_id: string }>;
  const byDay = ctx.store.db
    .prepare(
      `SELECT t.asset_id, substr(t.date, 1, 7) AS period, t.delta_accum_depr_rappen AS amount
         FROM asset_transaction t
        WHERE t.workspace_id = ? AND substr(t.date, 1, 7) BETWEEN ? AND ?
          AND (t.type IN ('extra_depreciation', 'impairment', 'cost_reduction_depreciation')
               OR (t.type = 'depreciation' AND NOT EXISTS (SELECT 1 FROM asset_depreciation_run r WHERE r.workspace_id = t.workspace_id AND r.journal_entry_id = t.journal_entry_id)))
          AND NOT EXISTS (SELECT 1 FROM asset_transaction rv WHERE rv.workspace_id = t.workspace_id
                             AND rv.source_document_type = 'asset_transaction' AND rv.source_document_id = t.id)`,
    )
    .all(ctx.workspaceId, fromPeriod, toPeriod) as Array<{ asset_id: string; period: string; amount: number }>;

  const sums = new Map<string, Map<string, number>>();
  const add = (assetId: string, period: string, amount: number): void => {
    if (period < fromPeriod || period > toPeriod || amount === 0) return;
    const months = sums.get(assetId) ?? new Map<string, number>();
    months.set(period, (months.get(period) ?? 0) + amount);
    sums.set(assetId, months);
  };
  for (const line of runLines) for (const [period, amount] of lineMonthAmounts(line)) add(line.asset_id, period, amount);
  for (const row of byDay) add(row.asset_id, row.period, row.amount);

  const named = ctx.store.db.prepare(`SELECT a.id, a.number, a.name FROM asset a WHERE ${of.where} ORDER BY a.number, a.id`).all(...of.params) as Array<{ id: string; number: string; name: string }>;
  return named.flatMap((a) => {
    const months = sums.get(a.id);
    if (months === undefined) return [];
    const lines = [...months].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([period, amountRappen]) => ({ period, amountRappen }));
    return [{ assetId: a.id, number: a.number, name: a.name, lines }];
  });
}
