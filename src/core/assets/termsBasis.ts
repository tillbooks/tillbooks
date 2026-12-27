/**
 * WHAT AN ASSET HAS BEHIND IT when its terms are corrected in use (H03.12): the units it made and the month its useful
 * life counts from.
 *
 * THE MONTH A LIFE BEGAN IS A FACT OR IT IS UNKNOWN. It is never worked out from the depreciation booked: that says how
 * much was written off, not since when (an impairment, an addition, a faster rate all move it). Where nobody said it,
 * the correction asks (`life_start_required`) and stores the answer on the asset (`depreciation_start_date`).
 *
 * The units an asset made before its own run lines follow from the depreciation booked against the base and the total of
 * that moment, so they are stored BEFORE anything moves either: a correction, a split, an additional capitalisation.
 *
 * Every query is scoped to `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { nextDueMonth, openingResumeMonth, spanOptions, startMonth, unitsOnLines } from './depreciationSpan.js';
import type { SpanAssetRow } from './depreciationSpan.js';
import { openingOf, shareOf } from './splitHistory.js';

/** `month` moved back by `n` months, both `YYYY-MM`. */
export function monthsBack(month: string, n: number): string {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 - n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/**
 * The units this asset made that its own run lines do not carry. Null when it never went by units. What an extra
 * write-off or an impairment took made nothing and is left out.
 */
export function unitsBefore(ctx: WorkspaceContext, a: SpanAssetRow): number | null {
  if (typeof a.units_made_before === 'number') return a.units_made_before;
  const total = a.total_estimated_units;
  if (a.depreciation_method !== 'units_of_production' || typeof total !== 'number') return null;
  const extra = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(t.delta_accum_depr_rappen), 0) AS v FROM asset_transaction t
        WHERE t.workspace_id = ? AND t.asset_id = ? AND t.type IN ('extra_depreciation', 'impairment')
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                           AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id)`,
    )
    .get(ctx.workspaceId, a.id) as { v: number };
  const base = a.acquisition_cost_rappen - a.residual_value_rappen;
  const other = Math.max(0, a.accumulated_depr_rappen - unitsOnLines(ctx, a.id).amountRappen - extra.v);
  return base > 0 ? shareOf(other, total, base) : 0;
}

/**
 * THE MONTH THE USEFUL LIFE COUNTS FROM, read by a correction and stored on the asset (`life_from`); every later
 * correction and every part split off reads it from there. `a` is the asset with the month its new terms charge from and
 * the start this correction states (`stated`), if any. In this order:
 *
 *  - Taken over with its depreciation start stated, on the asset or by this correction: that month.
 *  - Nothing charged yet, here or before the takeover: the first month charged. An impairment is no charge.
 *  - Bought here, or taken over with nothing depreciated: the month its depreciation began here.
 *  - Taken over with depreciation: its purchase date, when the opening kept one.
 *  - Else nobody said it: `life_start_required`, when the new method needs it.
 *
 * Null while the charge reads as before: corrected before its first month, or a method that asks for no elapsed life.
 */
export function lifeFromOf(ctx: WorkspaceContext, a: SpanAssetRow, method: string, stated: boolean): string | null | Err {
  const { proRata } = spanOptions(ctx);
  const linear = method === 'straight_line';
  const stored = a.life_from ?? null;
  const start = startMonth(a, proRata);
  const opening = openingOf(ctx, a.id);
  if (opening !== null && typeof a.depreciation_start_date === 'string' && a.depreciation_start_date.length > 0) {
    if (stored !== null && !stated) return stored;
    return linear || stored !== null ? start : null;
  }
  const brought = opening !== null && opening.accumulatedRappen > 0;
  if (a.last_depreciation_period === null && !brought) {
    const first = nextDueMonth(ctx, a, proRata);
    return first > start || a.accumulated_depr_rappen > 0 ? first : null;
  }
  if (stored !== null) return stored;
  if (!linear) return null;
  if (!brought) {
    const resume = openingResumeMonth(ctx, a.id);
    return resume !== null && resume > start ? resume : start;
  }
  if (typeof a.life_started_on === 'string') return startMonth({ ...a, acquisition_date: a.life_started_on }, proRata);
  return err('life_start_required', {
    field: 'depreciationStartDate',
    assetId: a.id,
    takenOverOn: opening.date,
    hint: 'the asset was taken over with depreciation and nobody said since when it is in use: send depreciationStartDate, the day its depreciation began',
  });
}

/** Stores the units behind the asset, before its base or its terms move. A figure already stored stays. */
export function keepBasis(ctx: WorkspaceContext, assetId: string): void {
  const a = ctx.store.db.prepare('SELECT * FROM asset WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, assetId) as SpanAssetRow | undefined;
  if (a === undefined) return;
  ctx.store.db.prepare('UPDATE asset SET units_made_before = ? WHERE workspace_id = ? AND id = ?').run(unitsBefore(ctx, a), ctx.workspaceId, a.id);
}

/** The new part of a split has no run line of its own yet: it carries the units the original made. Every other fact of
 * its life is a column copied with the row, or read from the original's history (`openingOf`, `chargedRanges`). */
export function carryBasis(ctx: WorkspaceContext, original: SpanAssetRow, partId: string): void {
  const before = unitsBefore(ctx, original);
  const units = before === null ? null : before + unitsOnLines(ctx, original.id).units;
  ctx.store.db.prepare('UPDATE asset SET units_made_before = ? WHERE workspace_id = ? AND id = ?').run(units, ctx.workspaceId, partId);
}
