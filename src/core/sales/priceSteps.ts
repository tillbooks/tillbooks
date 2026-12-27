/**
 * D00 US-D00.48: AT WHICH QUANTITIES AND DAYS A LIST PRICE CAN STEP, as one rule for every reader that compares prices
 * (`customerPriceGuard.ts`, `segmentEffects.ts`).
 *
 * Between two breaks and between two dates a price is constant, so two sets of prices are equal exactly when they are
 * equal once per step. The steps are those of EVERY row that can apply to the line before or after the change, never
 * only of the rows that change: a break from 1 unit on is a step as well (0.5 m pays what applies below it), and a row
 * nobody touches can hide or show another. Each break is asked at the break and one thousandth below it, plus the
 * smallest quantity there is; each row on its first day, its last day and the day after. A break counts in its own
 * unit, so for a line in another unit it is converted with both factors, as the resolver does (`pickReached`). The size of
 * a unit can change on a day («gilt ab»): that day is a step as well, and the breaks are those of every size asked about.
 */
import type { WorkspaceContext } from '../context.js';
import { unitChangeDays, unitFactor } from './itemUnits.js';

/** What a price row says about when and from how much it applies. */
export interface StepRow {
  valid_from: string;
  valid_to: string | null;
  unit: string | null;
  min_qty_milli: number | null;
}

/** The day after an ISO day. */
export function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The day before an ISO day. */
export function previousDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * `from`, and every later day on which one of the rows starts, still prices for the last time, or no longer does, or on
 * which a unit of the item or of its components changes.
 */
export function dayPoints(ctx: WorkspaceContext, itemId: string, rows: readonly StepRow[], from: string): string[] {
  const days = new Set([from, ...unitChangeDays(ctx, itemId).filter((d) => d > from)]);
  for (const r of rows) for (const day of [r.valid_from, ...(r.valid_to !== null ? [r.valid_to, nextDay(r.valid_to)] : [])]) if (day > from) days.add(day);
  return [...days].sort();
}

/**
 * The quantities (thousandths of `unit`, null: the stock unit) to ask for an item: `at` holds one unit and every break,
 * `below` the quantities that only show what applies under a break, `breaks` the breaks alone. Without a break there is one step, and one question.
 */
export function quantityPoints(ctx: WorkspaceContext, itemId: string, unit: string | null, rows: readonly StepRow[], days: readonly string[]): { at: number[]; below: number[]; breaks: number[] } {
  const breaks = new Set<number>();
  // A size differs only on the days a unit changes: the first day and those are every size there is.
  const changes = new Set(unitChangeDays(ctx, itemId));
  for (const at of days.filter((d, i) => i === 0 || changes.has(d))) {
    const line = unitFactor(ctx, itemId, unit, { at });
    for (const r of rows) {
      if (line === undefined || r.min_qty_milli === null || r.min_qty_milli <= 0) continue;
      const row = unitFactor(ctx, itemId, r.unit, { at });
      if (row === undefined) continue;
      // The smallest whole thousandth q of the line's unit with q x line >= min x row.
      const need = r.min_qty_milli * line.den * row.num;
      const per = line.num * row.den;
      breaks.add(Math.floor((need + per - 1) / per));
    }
  }
  const at = new Set([1000, ...[...breaks].sort((a, b) => a - b)]);
  const below = new Set(breaks.size === 0 ? [] : [1, ...[...breaks].map((b) => b - 1)].filter((q) => q > 0 && !at.has(q)));
  return { at: [...at], below: [...below], breaks: [...breaks] };
}
