/**
 * US-J01.17: the days a new lot of an item starts with. One row per item (`lot_item_days`), plain master data. A number
 * that is absent fills nothing. Every read and write names the workspace (§H-TENANT); the write takes an idempotency key.
 * The day arithmetic of a lot stands here too, so every reader counts a lot's days the same way.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';

export const ITEM_DAY_FIELDS = ['shelfLifeDays', 'bestBeforeDays', 'sellByDays', 'availableFromDays', 'retestDays', 'minRemainingDays'] as const;
export type ItemDayField = (typeof ITEM_DAY_FIELDS)[number];

const COLUMN: Record<ItemDayField, string> = {
  shelfLifeDays: 'shelf_life_days',
  bestBeforeDays: 'best_before_days',
  sellByDays: 'sell_by_days',
  availableFromDays: 'available_from_days',
  retestDays: 'retest_days',
  minRemainingDays: 'min_remaining_days',
};

/** Thirty years: more is a typing error. */
const DAYS_MAX = 10950;

export type LotItemDays = Record<ItemDayField, number | null> & { itemId: string; roundToMonthEnd: boolean };

interface Row {
  shelf_life_days: number | null;
  best_before_days: number | null;
  sell_by_days: number | null;
  available_from_days: number | null;
  retest_days: number | null;
  min_remaining_days: number | null;
  round_to_month_end: number;
}

/** The item's days; every number null for an item nobody set any for. */
export function itemDays(ctx: WorkspaceContext, itemId: string): LotItemDays {
  const row = ctx.store.db.prepare('SELECT * FROM lot_item_days WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, itemId) as Row | undefined;
  return {
    itemId,
    shelfLifeDays: row?.shelf_life_days ?? null,
    bestBeforeDays: row?.best_before_days ?? null,
    sellByDays: row?.sell_by_days ?? null,
    availableFromDays: row?.available_from_days ?? null,
    retestDays: row?.retest_days ?? null,
    minRemainingDays: row?.min_remaining_days ?? null,
    roundToMonthEnd: row?.round_to_month_end === 1,
  };
}

function itemExists(ctx: WorkspaceContext, itemId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) !== undefined;
}

/** How the item is followed (`none`, `lot`, `serial`, `lot_and_serial`); undefined for no item of this book. */
function trackingModeOf(ctx: WorkspaceContext, itemId: string): string | undefined {
  const row = ctx.store.db.prepare('SELECT tracking_mode AS mode FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { mode: string | null } | undefined;
  return row === undefined ? undefined : (row.mode ?? 'none');
}

export function lotItemDaysGet(ctx: WorkspaceContext, input: { itemId?: string }): Result {
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  if (!itemExists(ctx, input.itemId)) return err('not_found', { itemId: input.itemId });
  return ok({ days: itemDays(ctx, input.itemId) });
}

export type LotItemDaysInput = { itemId?: string; idempotencyKey?: string; roundToMonthEnd?: boolean } & Partial<Record<ItemDayField, number | null>>;

export function lotItemDaysSet(ctx: WorkspaceContext, input: LotItemDaysInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  for (const field of ITEM_DAY_FIELDS) {
    const v = input[field];
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > DAYS_MAX)) return err('invalid_input', { field, min: 0, max: DAYS_MAX });
  }
  if (input.roundToMonthEnd !== undefined && typeof input.roundToMonthEnd !== 'boolean') return err('invalid_input', { field: 'roundToMonthEnd' });
  const itemId = input.itemId;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'lot_item_days_set');
  if (replayed !== undefined) return replayed;
  const mode = trackingModeOf(ctx, itemId);
  if (mode === undefined) return err('not_found', { itemId });
  // Only a lot has days: an item that is not followed by lot is refused, as its days for a customer are (`customer_days_left_set`).
  if (mode !== 'lot' && mode !== 'lot_and_serial') return err('item_not_tracked', { itemId, trackingMode: mode, needs: 'lot' });
  const run = (): Result => {
    const now = itemDays(ctx, itemId);
    const next: LotItemDays = { ...now };
    for (const field of ITEM_DAY_FIELDS) if (input[field] !== undefined) next[field] = input[field] as number | null;
    if (input.roundToMonthEnd !== undefined) next.roundToMonthEnd = input.roundToMonthEnd;
    ctx.store.db
      .prepare(
        `INSERT INTO lot_item_days (workspace_id, item_id, ${ITEM_DAY_FIELDS.map((f) => COLUMN[f]).join(', ')}, round_to_month_end, updated_at, updated_by)
         VALUES (?, ?, ${ITEM_DAY_FIELDS.map(() => '?').join(', ')}, ?, ?, ?)
         ON CONFLICT (workspace_id, item_id) DO UPDATE SET ${ITEM_DAY_FIELDS.map((f) => `${COLUMN[f]} = excluded.${COLUMN[f]}`).join(', ')},
           round_to_month_end = excluded.round_to_month_end, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .run(ctx.workspaceId, itemId, ...ITEM_DAY_FIELDS.map((f) => next[f]), next.roundToMonthEnd ? 1 : 0, ctx.clock.now(), ctx.actor);
    return ok({ days: itemDays(ctx, itemId) });
  };
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'lot_item_days_set', run);
}

// --- the arithmetic of a lot's days ----------------------------------------------------------------------------------

const MS_DAY = 86_400_000;

/** `day` plus `n` days of the calendar. Both are days `YYYY-MM-DD`; nothing here knows an hour. */
export function dayPlus(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * MS_DAY).toISOString().slice(0, 10);
}

/** The days from `from` to `to`; below zero when `to` lies before. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / MS_DAY);
}

/** The last day of the month `day` lies in. */
export function monthEnd(day: string): string {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}
