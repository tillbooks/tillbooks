/**
 * J01 US-J01.20: the rows behind a named reservation (`lot_reservation_change`), read and written here and nowhere else.
 * §H-TENANT: every query names the workspace.
 */
import type { WorkspaceContext } from '../context.js';

/** Why a row was written. `person` is the only one somebody asked for; the others follow an act on the order or the lot. */
export type LotReservationCause = 'person' | 'line_shortened' | 'order_ended' | 'delivered' | 'delivery_reversed' | 'lot_merge';

/** What a line takes from a lot in all (`target`), what of it left already, and what it still asks for. */
export interface AskRow {
  soLineId: string;
  salesOrderId: string;
  lotId: string;
  target: number;
  shipped: number;
  ask: number;
}

/** `itemId`: the asks on every lot of the item; null for the whole book. `salesOrderId`: the asks of one order. */
export function readAsks(ctx: WorkspaceContext, of: { itemId: string | null } | { salesOrderId: string } | { soLineId: string }): AskRow[] {
  const [clause, value] =
    'salesOrderId' in of ? ['AND r.sales_order_id = ?', of.salesOrderId]
    : 'soLineId' in of ? ['AND r.so_line_id = ?', of.soLineId]
    : of.itemId !== null ? ['AND r.lot_id IN (SELECT id FROM lot WHERE workspace_id = r.workspace_id AND item_id = ?)', of.itemId]
    : ['', null];
  const rows = ctx.store.db
    .prepare(
      `SELECT r.so_line_id AS soLineId, r.sales_order_id AS salesOrderId, r.lot_id AS lotId, r.target_qty AS target,
              COALESCE((SELECT -SUM(m.qty) FROM dn_line d
                          JOIN stock_movement m ON m.workspace_id = d.workspace_id AND m.id = d.stock_movement_id
                         WHERE d.workspace_id = r.workspace_id AND d.so_line_id = r.so_line_id AND d.return_movement_id IS NULL AND m.lot_id = r.lot_id), 0) AS shipped
         FROM lot_reservation_change r
        WHERE r.workspace_id = ? ${clause}
          AND r.seq = (SELECT MAX(x.seq) FROM lot_reservation_change x WHERE x.workspace_id = r.workspace_id AND x.so_line_id = r.so_line_id AND x.lot_id = r.lot_id)
        ORDER BY r.so_line_id, r.lot_id`,
    )
    .all(ctx.workspaceId, ...(value === null ? [] : [value])) as Omit<AskRow, 'ask'>[];
  return rows.map((r) => ({ ...r, ask: Math.max(0, r.target - r.shipped) }));
}

/** What of a lot left for a line before anybody named it for the line. */
export function shippedFrom(ctx: WorkspaceContext, soLineId: string, lotId: string): number {
  const r = ctx.store.db
    .prepare(
      `SELECT COALESCE(-SUM(m.qty), 0) AS n FROM dn_line d JOIN stock_movement m ON m.workspace_id = d.workspace_id AND m.id = d.stock_movement_id
        WHERE d.workspace_id = ? AND d.so_line_id = ? AND d.return_movement_id IS NULL AND m.lot_id = ?`,
    )
    .get(ctx.workspaceId, soLineId, lotId) as { n: number };
  return r.n;
}

/** A new target for a line and a lot. Nothing is written when it says what stands there already. */
export function writeTarget(ctx: WorkspaceContext, row: { soLineId: string; salesOrderId: string; lotId: string; target: number; cause: LotReservationCause; causeRef: string | null }): boolean {
  const last = ctx.store.db
    .prepare('SELECT seq, target_qty AS target FROM lot_reservation_change WHERE workspace_id = ? AND so_line_id = ? AND lot_id = ? ORDER BY seq DESC LIMIT 1')
    .get(ctx.workspaceId, row.soLineId, row.lotId) as { seq: number; target: number } | undefined;
  if ((last?.target ?? 0) === row.target) return false;
  ctx.store.db
    .prepare(
      `INSERT INTO lot_reservation_change (id, workspace_id, so_line_id, sales_order_id, lot_id, seq, target_qty, cause, cause_ref, changed_at, changed_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('lotres'), ctx.workspaceId, row.soLineId, row.salesOrderId, row.lotId, (last?.seq ?? 0) + 1, row.target, row.cause, row.causeRef, ctx.clock.now(), ctx.actor);
  return true;
}

/** One step of a line and lot with what it changed, in the order the steps were written (`at`). */
export interface AskStep {
  soLineId: string;
  salesOrderId: string;
  lotId: string;
  cause: LotReservationCause;
  causeRef: string | null;
  delta: number;
  at: number;
  /** Who wrote it. */
  by: string | null;
}

export function readSteps(ctx: WorkspaceContext, soLineIds: readonly string[]): AskStep[] {
  const read = ctx.store.db.prepare(
    `SELECT so_line_id AS soLineId, sales_order_id AS salesOrderId, lot_id AS lotId, cause, cause_ref AS causeRef, rowid AS at, changed_by AS by,
            target_qty - LAG(target_qty, 1, 0) OVER (PARTITION BY lot_id ORDER BY seq) AS delta
       FROM lot_reservation_change WHERE workspace_id = ? AND so_line_id = ? ORDER BY rowid`,
  );
  return [...new Set(soLineIds)].flatMap((id) => read.all(ctx.workspaceId, id) as AskStep[]);
}
