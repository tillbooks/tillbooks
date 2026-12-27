/**
 * What stands behind ONE day of a repeat (J02 US-J02.8), read by `stock_repeat_list { repeatId, on }`:
 *
 *  - `shelf`: what lies at the place the goods leave, per line of the repeat, with its lots. A receipt takes nothing away.
 *  - `gone`: what has left the place the goods came to since the day was booked, newest first. A booking cannot be taken back
 *    while its goods are gone, so each row says what it belongs to and which act brings it back (`undo`), null when none here does.
 *
 * It reads and never judges: the movement engine decides at the booking. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { STOCK_REPEAT_DAY_REF } from './stockRepeatSchema.js';

/** The rows one answer lists; `goneTotal` counts all. */
const MOST_GONE = 50;

export interface ShelfLine {
  itemId: string;
  qty: number;
  lots: { lotId: string; number: string; expiryDate: string | null; qty: number }[];
}

/** What lies at a place now, by item. A lot that is archived or has nothing there is left out. */
export function shelfOf(ctx: WorkspaceContext, locationId: string, itemIds: readonly string[]): ShelfLine[] {
  const total = ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ? AND location_id = ?').pluck();
  const lots = ctx.store.db.prepare(
    `SELECT l.id AS lotId, l.number, l.expiry_date AS expiryDate, SUM(m.qty) AS qty
       FROM stock_movement m JOIN lot l ON l.id = m.lot_id AND l.workspace_id = m.workspace_id
      WHERE m.workspace_id = ? AND m.item_id = ? AND m.location_id = ? AND l.status <> 'archived'
      GROUP BY l.id HAVING SUM(m.qty) > 0
      ORDER BY l.expiry_date IS NULL, l.expiry_date, l.number`,
  );
  return itemIds.map((itemId) => ({
    itemId,
    qty: total.get(ctx.workspaceId, itemId, locationId) as number,
    lots: lots.all(ctx.workspaceId, itemId, locationId) as ShelfLine['lots'],
  }));
}

export interface GoneMove {
  movementId: string;
  on: string;
  itemId: string;
  lotId: string | null;
  qty: number;
  refKind: string | null;
  refId: string | null;
  /** The number of the delivery note, or the name of the repeat. */
  name: string | null;
  undo: { act: 'delivery_note_reverse'; deliveryNoteId: string } | { act: 'stock_repeat_book'; repeatId: string; on: string } | null;
}

/** What the day brought: an item at a place, of one lot or serial number where it has them. */
export interface Held {
  itemId: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
}

interface GoneRow {
  id: string;
  row_no: number;
  moved_at: string;
  item_id: string;
  lot_id: string | null;
  qty: number;
  ref_kind: string | null;
  ref_id: string | null;
  note_number: string | null;
  note_status: string | null;
  repeat_id: string | null;
  repeat_day: string | null;
  repeat_name: string | null;
}

/** What left `held` on or after `since`, apart from the day itself and from what came back already. Only the same lot counts: another one brings nothing back. */
export function goneSince(ctx: WorkspaceContext, dayId: string, held: readonly Held[], since: string): { gone: GoneMove[]; goneTotal: number } {
  const same = 'm.workspace_id = ? AND m.item_id = ? AND m.location_id = ? AND m.lot_id IS ? AND m.serial_id IS ?';
  const singles = ctx.store.db.prepare(
    `SELECT m.id, m.rowid AS row_no, m.moved_at, m.item_id, m.lot_id, m.ref_kind, m.ref_id,
            -m.qty - COALESCE((SELECT SUM(c.qty) FROM stock_movement c
                                WHERE c.workspace_id = m.workspace_id AND c.ref_movement_id = m.id AND c.qty > 0
                                  AND c.item_id = m.item_id AND c.location_id = m.location_id), 0) AS qty,
            n.number AS note_number, n.status AS note_status, NULL AS repeat_id, NULL AS repeat_day, NULL AS repeat_name
       FROM stock_movement m
       LEFT JOIN delivery_note n ON m.ref_kind = 'delivery_note' AND n.id = m.ref_id AND n.workspace_id = m.workspace_id
      WHERE ${same} AND m.qty < 0 AND substr(m.moved_at, 1, 10) >= ? AND m.ref_kind IS NOT '${STOCK_REPEAT_DAY_REF}'`,
  );
  // The day of another repeat is ONE act: booked, taken back and booked again, only what it still holds away counts.
  const days = ctx.store.db.prepare(
    `SELECT x.id, x.rowid AS row_no, x.moved_at, x.item_id, x.lot_id, x.ref_kind, x.ref_id, g.left_qty AS qty,
            NULL AS note_number, NULL AS note_status, d.repeat_id, d.on_day AS repeat_day, r.name AS repeat_name
       FROM (SELECT m.ref_id, MAX(CASE WHEN m.qty < 0 THEN m.rowid END) AS last_out, -SUM(m.qty) AS left_qty
               FROM stock_movement m
              WHERE ${same} AND m.ref_kind = '${STOCK_REPEAT_DAY_REF}' AND m.ref_id IS NOT ?
              GROUP BY m.ref_id HAVING SUM(m.qty) < 0) g
       JOIN stock_movement x ON x.rowid = g.last_out
       LEFT JOIN stock_repeat_day d ON d.id = x.ref_id AND d.workspace_id = x.workspace_id
       LEFT JOIN stock_repeat r ON r.id = d.repeat_id AND r.workspace_id = x.workspace_id
      WHERE substr(x.moved_at, 1, 10) >= ?`,
  );
  const rows = held
    .flatMap((h) => {
      const at = [ctx.workspaceId, h.itemId, h.locationId, h.lotId, h.serialId] as const;
      return [...(singles.all(...at, since) as GoneRow[]), ...(days.all(...at, dayId, since) as GoneRow[])];
    })
    .filter((m) => m.qty > 0)
    .sort((a, b) => (a.moved_at < b.moved_at ? 1 : a.moved_at > b.moved_at ? -1 : b.row_no - a.row_no));
  const gone = rows.slice(0, MOST_GONE).map((m): GoneMove => ({
    movementId: m.id,
    on: m.moved_at.slice(0, 10),
    itemId: m.item_id,
    lotId: m.lot_id,
    qty: m.qty,
    refKind: m.ref_kind,
    refId: m.ref_id,
    name: m.note_number ?? m.repeat_name,
    undo:
      m.note_status === 'issued'
        ? { act: 'delivery_note_reverse', deliveryNoteId: m.ref_id as string }
        : m.repeat_id !== null && m.repeat_day !== null
          ? { act: 'stock_repeat_book', repeatId: m.repeat_id, on: m.repeat_day }
          : null,
  }));
  return { gone, goneTotal: rows.length };
}
