/**
 * J01 US-J01.19 to .22: from which lot an order line takes its goods. One append-only table; every figure is worked out
 * from it and from the movements (`lotShares.ts`), so there is no stored balance that could go wrong.
 *
 * `target_qty` is what the line takes from the lot IN ALL, goods already shipped included, in main units. What is still
 * asked for is the target less what left (`lotReservationRows.ts`), so a delivery and its reversal need no row of their
 * own. The highest `seq` of a line and lot counts; the unique key is the race guard underneath. No free text, so nothing
 * to erase; no contact is named.
 */
export const LOT_RESERVATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS lot_reservation_change (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  so_line_id     TEXT NOT NULL REFERENCES so_line(id),
  sales_order_id TEXT NOT NULL REFERENCES sales_order(id),
  lot_id         TEXT NOT NULL REFERENCES lot(id),
  seq            INTEGER NOT NULL,
  target_qty     INTEGER NOT NULL CHECK (target_qty >= 0),
  cause          TEXT NOT NULL,
  cause_ref      TEXT,
  changed_at     TEXT NOT NULL,
  changed_by     TEXT NOT NULL,
  UNIQUE (workspace_id, so_line_id, lot_id, seq)
);
CREATE INDEX IF NOT EXISTS lot_reservation_change_by_lot ON lot_reservation_change (workspace_id, lot_id);
CREATE INDEX IF NOT EXISTS lot_reservation_change_by_order ON lot_reservation_change (workspace_id, sales_order_id);
-- What of a target left already is read from the delivery lines of the order line.
CREATE INDEX IF NOT EXISTS dn_line_by_so_line ON dn_line (workspace_id, so_line_id);
CREATE TRIGGER IF NOT EXISTS lot_reservation_change_no_update BEFORE UPDATE ON lot_reservation_change
BEGIN SELECT RAISE(ABORT, 'lot_reservation_change_immutable'); END;
CREATE TRIGGER IF NOT EXISTS lot_reservation_change_no_delete BEFORE DELETE ON lot_reservation_change
BEGIN SELECT RAISE(ABORT, 'lot_reservation_change_immutable'); END;
`;
