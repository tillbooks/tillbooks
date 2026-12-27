/**
 * H04 US-H04.19 (assets-3, D315 "nobody is asked to save"): what a person typed for a depreciation run that is not
 * booked yet. One row per workspace and period, replaced as a whole on each save, cleared when a run of the period
 * posts.
 *
 * WORKING MATERIAL, NEVER A BOOKING. Nothing here moves an asset or a journal, and no run reads it by itself: the
 * create and the post act on their own input alone, so an agent that names nothing gets nothing it did not ask for.
 * The preview hands it back to the screen. That is why the row may be edited and deleted while the run tables around
 * it may not.
 *
 * The units are checked by the one reader the create and both previews use (runCharge.ts).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { askedRunPeriod } from './depreciationSpan.js';
import { isErrResult, readUnits } from './runCharge.js';

/** US-H04.18: the longest booking text a run takes. */
export const MAX_RUN_TEXT = 500;

/** What was typed for one period. Everything empty when nothing was. */
export interface RunInputState {
  excludeAssetIds: string[];
  unitsByAsset: Record<string, number>;
  description: string | null;
  categoryId: string | null;
  costCenterId: string | null;
  postingGranularity: string | null;
  updatedAt: string | null;
}

const NOTHING_TYPED: RunInputState = {
  excludeAssetIds: [],
  unitsByAsset: {},
  description: null,
  categoryId: null,
  costCenterId: null,
  postingGranularity: null,
  updatedAt: null,
};

interface InputRow {
  exclude_asset_ids: string;
  units_by_asset: string;
  description: string | null;
  category_id: string | null;
  cost_center_id: string | null;
  posting_granularity: string | null;
  updated_at: string;
}

/** The stored JSON, or the empty value when a damaged row holds something else: the preview has to answer anyway. */
function kept<T>(raw: string, empty: T): T {
  try {
    const v = JSON.parse(raw) as T;
    return v !== null && typeof v === 'object' && Array.isArray(v) === Array.isArray(empty) ? v : empty;
  } catch {
    return empty;
  }
}

export function readRunInput(ctx: WorkspaceContext, period: string): RunInputState {
  // A filter whose category or cost centre is gone is no filter any more: it would show an empty run and say no why.
  const row = ctx.store.db
    .prepare(
      `SELECT i.exclude_asset_ids, i.units_by_asset, i.description, i.posting_granularity, i.updated_at,
              c.id AS category_id, cc.id AS cost_center_id
         FROM asset_depreciation_run_input i
         LEFT JOIN asset_category c ON c.id = i.category_id AND c.workspace_id = i.workspace_id
         LEFT JOIN cost_center cc ON cc.id = i.cost_center_id AND cc.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND i.period = ?`,
    )
    .get(ctx.workspaceId, period) as InputRow | undefined;
  if (row === undefined) return NOTHING_TYPED;
  return {
    excludeAssetIds: kept<string[]>(row.exclude_asset_ids, []),
    unitsByAsset: kept<Record<string, number>>(row.units_by_asset, {}),
    description: row.description,
    categoryId: row.category_id,
    costCenterId: row.cost_center_id,
    postingGranularity: row.posting_granularity,
    updatedAt: row.updated_at,
  };
}

/** A run of the period posted: what was typed for it is done. The units of an asset it did not hold stay, still to book. */
export function clearRunInput(ctx: WorkspaceContext, period: string, bookedAssetIds: readonly string[]): void {
  const row = ctx.store.db.prepare('SELECT units_by_asset FROM asset_depreciation_run_input WHERE workspace_id = ? AND period = ?').get(ctx.workspaceId, period) as
    | { units_by_asset: string }
    | undefined;
  if (row === undefined) return;
  const booked = new Set(bookedAssetIds);
  const units = Object.fromEntries(Object.entries(kept<Record<string, number>>(row.units_by_asset, {})).filter(([id]) => !booked.has(id)));
  if (Object.keys(units).length === 0) {
    ctx.store.db.prepare('DELETE FROM asset_depreciation_run_input WHERE workspace_id = ? AND period = ?').run(ctx.workspaceId, period);
    return;
  }
  ctx.store.db
    .prepare(
      `UPDATE asset_depreciation_run_input
          SET exclude_asset_ids = '[]', units_by_asset = ?, description = NULL, category_id = NULL, cost_center_id = NULL, posting_granularity = NULL
        WHERE workspace_id = ? AND period = ?`,
    )
    .run(JSON.stringify(units), ctx.workspaceId, period);
}

export interface RunInputSaveInput {
  period?: string;
  excludeAssetIds?: unknown;
  unitsByAsset?: unknown;
  description?: unknown;
  categoryId?: unknown;
  costCenterId?: unknown;
  postingGranularity?: unknown;
  idempotencyKey?: string;
}

export type RunInputSaveOk = { period: string; input: RunInputState };

/** Keep what was typed for a period's run. The whole state each time: a field that is left out is empty. */
export function assetDepreciationRunInputSave(ctx: WorkspaceContext, input: RunInputSaveInput): Result<RunInputSaveOk> {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result<RunInputSaveOk>>(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_input_save');
  if (replayed !== undefined) return replayed;

  const range = askedRunPeriod(ctx, input.period);
  if ('ok' in range) return range;

  const exclude = input.excludeAssetIds ?? [];
  if (!Array.isArray(exclude) || exclude.some((id) => typeof id !== 'string' || id.length === 0)) return err('invalid_input', { field: 'excludeAssetIds' });
  const units = readUnits(input.unitsByAsset);
  if (isErrResult(units)) return units;
  // §H-TENANT: only this workspace's own assets, and no hint whether another one exists.
  const own = ctx.store.db.prepare('SELECT 1 AS n FROM asset WHERE workspace_id = ? AND id = ?');
  for (const id of [...(exclude as string[]), ...Object.keys(units)]) {
    if (own.get(ctx.workspaceId, id) === undefined) return err('not_found', { assetId: id });
  }

  const text = (field: 'description' | 'categoryId' | 'costCenterId' | 'postingGranularity'): string | null | undefined => {
    const raw = input[field];
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') return undefined;
    return raw.trim().length === 0 ? null : raw.trim();
  };
  const description = text('description');
  if (description === undefined || (description !== null && description.length > MAX_RUN_TEXT)) return err('invalid_input', { field: 'description', max: MAX_RUN_TEXT });
  const categoryId = text('categoryId');
  const costCenterId = text('costCenterId');
  if (categoryId === undefined) return err('invalid_input', { field: 'categoryId' });
  if (costCenterId === undefined) return err('invalid_input', { field: 'costCenterId' });
  if (categoryId !== null && ctx.store.db.prepare('SELECT 1 AS n FROM asset_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, categoryId) === undefined) {
    return err('not_found', { categoryId });
  }
  if (costCenterId !== null && ctx.store.db.prepare('SELECT 1 AS n FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, costCenterId) === undefined) {
    return err('not_found', { costCenterId });
  }
  const granularity = text('postingGranularity');
  if (granularity === undefined || (granularity !== null && granularity !== 'detailed' && granularity !== 'summarised')) {
    return err('invalid_input', { field: 'postingGranularity', allowed: ['detailed', 'summarised'] });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'asset_depreciation_run_input_save', () => {
    ctx.store.db
      .prepare(
        `INSERT INTO asset_depreciation_run_input (
           workspace_id, period, exclude_asset_ids, units_by_asset, description, category_id, cost_center_id,
           posting_granularity, updated_at, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, period) DO UPDATE SET
           exclude_asset_ids = excluded.exclude_asset_ids, units_by_asset = excluded.units_by_asset,
           description = excluded.description, category_id = excluded.category_id,
           cost_center_id = excluded.cost_center_id, posting_granularity = excluded.posting_granularity,
           updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(
        ctx.workspaceId,
        range.label,
        JSON.stringify([...new Set(exclude as string[])].sort()),
        JSON.stringify(units),
        description,
        categoryId,
        costCenterId,
        granularity,
        ctx.clock.now(),
        ctx.actor,
      );
    return ok<RunInputSaveOk>({ period: range.label, input: readRunInput(ctx, range.label) });
  });
}
