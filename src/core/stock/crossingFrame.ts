/**
 * Which items one write verb took to or below their reorder point (D01 §12, item plan slice A06).
 *
 * The one writer of `stock_movement` notes an item's total BEFORE the first row the act writes for it; the shared
 * dispatch opens a frame around every write verb and, once the verb answered ok, compares that total with the one the
 * act left behind. So the judgement is on the whole act: a transfer, or a count that finds the goods in the next bin,
 * crosses nothing, and a delivery that empties three items crosses three times. A row a rolled-back savepoint took
 * away leaves no trace, because the "after" is read from the ledger and never added up here.
 *
 * A leaf module on purpose (the `statusFrame.ts` shape): the writer must not import G01's fire path. §H-TENANT.
 */
import type { WorkspaceContext } from '../context.js';

/** The event id (registered in `AUTOMATION_EVENTS`, `src/core/automation/events.ts`). */
export const LOW_STOCK_EVENT = 'stock.low_stock_reached';

export interface LowStockCrossing {
  readonly itemId: string;
  readonly before: number;
  readonly after: number;
  readonly reorderPoint: number;
  /** The last movement the act wrote for the item: it names the occurrence, so one act fires once. */
  readonly movementId: string;
  /** The place of that movement. */
  readonly locationId: string;
}

interface Touched {
  readonly workspaceId: string;
  readonly itemId: string;
  readonly before: number;
}

/** The open frames, innermost last. Module-scoped like G01's cascade frame: the engine is synchronous. */
const frames: Map<string, Touched>[] = [];

function totalOf(ctx: WorkspaceContext, itemId: string): number {
  return (
    ctx.store.db
      .prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?')
      .get(ctx.workspaceId, itemId) as { n: number }
  ).n;
}

/** Called by the one writer, and only by it, before it inserts a row. Outside a write verb it does nothing. */
export function noteStockWrite(ctx: WorkspaceContext, itemId: string): void {
  const frame = frames[frames.length - 1];
  if (frame === undefined) return;
  const key = `${ctx.workspaceId}\u0000${itemId}`;
  if (frame.has(key)) return;
  frame.set(key, { workspaceId: ctx.workspaceId, itemId, before: totalOf(ctx, itemId) });
}

/** Run one write verb with its own frame; returns what it answered and a reader of the crossings it left behind. */
export function collectStockWrites<T>(run: () => T): { value: T; crossings: (ctx: WorkspaceContext) => LowStockCrossing[] } {
  const frame = new Map<string, Touched>();
  frames.push(frame);
  let value: T;
  try {
    value = run();
  } finally {
    frames.pop();
  }
  return {
    value,
    crossings: (ctx) => {
      const out: LowStockCrossing[] = [];
      for (const t of frame.values()) {
        if (t.workspaceId !== ctx.workspaceId) continue;
        const item = ctx.store.db
          .prepare('SELECT reorder_point_qty AS point FROM item WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, t.itemId) as { point: number | null } | undefined;
        const point = item?.point ?? null;
        if (point === null || t.before <= point) continue;
        const after = totalOf(ctx, t.itemId);
        if (after > point) continue;
        const last = ctx.store.db
          .prepare('SELECT id, location_id AS locationId FROM stock_movement WHERE workspace_id = ? AND item_id = ? ORDER BY rowid DESC LIMIT 1')
          .get(ctx.workspaceId, t.itemId) as { id: string; locationId: string } | undefined;
        if (last === undefined) continue;
        out.push({ itemId: t.itemId, before: t.before, after, reorderPoint: point, movementId: last.id, locationId: last.locationId });
      }
      return out;
    },
  };
}

/** Run writes that are no act of the day (undoing a data takeover): they are noted in a frame nobody reads. */
export function withoutLowStock<T>(run: () => T): T {
  return collectStockWrites(run).value;
}
