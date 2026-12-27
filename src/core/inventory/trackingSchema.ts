/**
 * J01, lot & serial tracking: the two master tables (`lot`, `serial`) that hang off J00's inventory
 * root and D00's item. Kept in J01's own module and concatenated onto `SCHEMA_SQL` at the store (the
 * A14/A19/J00 module-owned DDL pattern), so concurrent capability branches never all edit one long
 * string.
 *
 * NEITHER TABLE CARRIES A QUANTITY COLUMN (spec §4, §H-STOCK-AUDIT / OP13). On-hand for a lot is
 * always the live `SUM(stock_movement.qty)` filtered by `lot_id`, and a serial is a unit of one whose
 * availability is derived from its `status`, never a stored count. The one thing stored is descriptive
 * master data plus the status lifecycle. §H-TENANT: every row carries `workspace_id`, and every query
 * scopes by it.
 *
 * Number uniqueness is CASE-INSENSITIVE and PER ITEM, not global (spec §4): two different products may
 * reuse the same lot or serial numbering scheme, so the unique index is over `(workspace_id, item_id,
 * lower(number))`. The engine additionally checks it first for a friendly `lot_number_taken` /
 * `serial_number_taken` (the `warehouse` / `create_account` shape); the DB index is the race guard
 * underneath.
 *
 * The J02 movement ledger reads these two tables: it attaches an optional nullable `lot_id` /
 * `serial_id` to `stock_movement` (added via `ADDITIVE_COLUMNS` in `core/store/schema.ts`, since
 * `stock_movement` is D01's existing table) and enforces the reference when the item's `tracking_mode`
 * demands it. J01 defines the masters and the on-hand-by-lot read model; J02 owns the enforcement.
 */

export const TRACKING_SCHEMA_SQL = `
-- J01: a batch of a lot-tracked item. NO quantity column (on-hand is SUM(stock_movement.qty) by
-- lot_id). status is the §H-ENUM open|held|expired|closed|archived, validated at the verb boundary,
-- never a CHECK constraint (the D01 convention). expiry_date / manufactured_date are inclusive ISO
-- days. Custom fields and saved views attach via the OP3 kind 'lot', registered in
-- customization/entities.ts.
CREATE TABLE IF NOT EXISTS lot (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  item_id            TEXT NOT NULL REFERENCES item(id),
  number             TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'open',
  expiry_date        TEXT,
  manufactured_date  TEXT,
  supplier_reference TEXT,
  notes              TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  created_by         TEXT
);

-- CASE-INSENSITIVE lot number uniqueness PER ITEM (spec §4). The engine checks it first for a friendly
-- lot_number_taken; this is the race guard underneath.
CREATE UNIQUE INDEX IF NOT EXISTS lot_number_unique_per_item
ON lot (workspace_id, item_id, lower(number));

CREATE INDEX IF NOT EXISTS lot_by_item
ON lot (workspace_id, item_id, status);

-- US-J01.14: every change of a lot's last day, old and new. Append-only: goods were promised by the day that stood here.
CREATE TABLE IF NOT EXISTS lot_expiry_change (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  lot_id       TEXT NOT NULL REFERENCES lot(id),
  old_day      TEXT,
  new_day      TEXT,
  changed_at   TEXT NOT NULL,
  changed_by   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lot_expiry_change_by_lot ON lot_expiry_change (workspace_id, lot_id);
CREATE TRIGGER IF NOT EXISTS lot_expiry_change_no_update BEFORE UPDATE ON lot_expiry_change
BEGIN SELECT RAISE(ABORT, 'lot_expiry_change_immutable'); END;
CREATE TRIGGER IF NOT EXISTS lot_expiry_change_no_delete BEFORE DELETE ON lot_expiry_change
BEGIN SELECT RAISE(ABORT, 'lot_expiry_change_immutable'); END;

-- Lots, error 1: every change of a lot's status with the reason given, old and new. Append-only: in a recall somebody asks
-- why a lot was blocked or freed, and by whom.
CREATE TABLE IF NOT EXISTS lot_status_change (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  lot_id       TEXT NOT NULL REFERENCES lot(id),
  old_status   TEXT NOT NULL,
  new_status   TEXT NOT NULL,
  reason       TEXT,
  changed_at   TEXT NOT NULL,
  changed_by   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lot_status_change_by_lot ON lot_status_change (workspace_id, lot_id);
CREATE TRIGGER IF NOT EXISTS lot_status_change_no_update BEFORE UPDATE ON lot_status_change
BEGIN SELECT RAISE(ABORT, 'lot_status_change_immutable'); END;
CREATE TRIGGER IF NOT EXISTS lot_status_change_no_delete BEFORE DELETE ON lot_status_change
BEGIN SELECT RAISE(ABORT, 'lot_status_change_immutable'); END;

-- US-J01.16: every change of a lot's master data, one row per field, old and new as text. Append-only: somebody asks later
-- who took the supplier's lot number away. The last day keeps its own table above (US-J01.14).
CREATE TABLE IF NOT EXISTS lot_field_change (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  lot_id       TEXT NOT NULL REFERENCES lot(id),
  field        TEXT NOT NULL,
  old_value    TEXT,
  new_value    TEXT,
  changed_at   TEXT NOT NULL,
  changed_by   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lot_field_change_by_lot ON lot_field_change (workspace_id, lot_id);
CREATE TRIGGER IF NOT EXISTS lot_field_change_no_update BEFORE UPDATE ON lot_field_change
BEGIN SELECT RAISE(ABORT, 'lot_field_change_immutable'); END;
CREATE TRIGGER IF NOT EXISTS lot_field_change_no_delete BEFORE DELETE ON lot_field_change
BEGIN SELECT RAISE(ABORT, 'lot_field_change_immutable'); END;

-- US-J01.17: the days a new lot of an item starts with, counted from its day of making (or the book's day). One row per
-- item; a number that is absent fills nothing. Plain master data, changed in place like the item itself.
CREATE TABLE IF NOT EXISTS lot_item_days (
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  item_id             TEXT NOT NULL REFERENCES item(id),
  shelf_life_days     INTEGER,
  best_before_days    INTEGER,
  sell_by_days        INTEGER,
  available_from_days INTEGER,
  retest_days         INTEGER,
  min_remaining_days  INTEGER,
  round_to_month_end  INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL,
  updated_by          TEXT,
  PRIMARY KEY (workspace_id, item_id)
);

-- J01: an individually identified unit of a serial-tracked item. NO quantity column (a serial is a
-- unit of one; availability is derived from status). lot_id is mandatory when the item is
-- lot_and_serial (enforced at the verb boundary). current_location_id is a PROJECTION of the latest
-- movement that referenced the serial, updated by J02's movement verbs, never a stored balance. status
-- is the §H-ENUM available|reserved|issued|returned|scrapped|archived. Custom fields and saved views
-- attach via the OP3 kind 'serial', registered in customization/entities.ts.
CREATE TABLE IF NOT EXISTS serial (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  item_id             TEXT NOT NULL REFERENCES item(id),
  lot_id              TEXT REFERENCES lot(id),
  number              TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'available',
  current_location_id TEXT REFERENCES stock_location(id),
  notes               TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  created_by          TEXT
);

-- CASE-INSENSITIVE serial number uniqueness PER ITEM (spec §4). The engine checks it first for a
-- friendly serial_number_taken; this is the race guard underneath.
CREATE UNIQUE INDEX IF NOT EXISTS serial_number_unique_per_item
ON serial (workspace_id, item_id, lower(number));

CREATE INDEX IF NOT EXISTS serial_by_item
ON serial (workspace_id, item_id, status);

CREATE INDEX IF NOT EXISTS serial_by_location
ON serial (workspace_id, current_location_id) WHERE current_location_id IS NOT NULL;
`;

/**
 * US-J01.16, US-J01.17: the master data and the days a lot gained with its record. Added to a book from before by
 * `ensureColumns` (`core/store/schema.ts`); each is NULL on every lot from before, and NULL reads as «not said».
 * `day_kind` is best_before | use_by (§H-ENUM at the verb); NULL reads best_before, the word printed until then.
 */
export const TRACKING_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'lot', column: 'supplier_contact_id', ddl: 'supplier_contact_id TEXT REFERENCES contact(id)' },
  { table: 'lot', column: 'origin_country', ddl: 'origin_country TEXT' },
  { table: 'lot', column: 'origin_region', ddl: 'origin_region TEXT' },
  { table: 'lot', column: 'short_name', ddl: 'short_name TEXT' },
  { table: 'lot', column: 'manufacturer', ddl: 'manufacturer TEXT' },
  { table: 'lot', column: 'manufacturer_lot', ddl: 'manufacturer_lot TEXT' },
  { table: 'lot', column: 'container_count', ddl: 'container_count INTEGER' },
  { table: 'lot', column: 'receipt_remark', ddl: 'receipt_remark TEXT' },
  { table: 'lot', column: 'day_kind', ddl: 'day_kind TEXT' },
  { table: 'lot', column: 'best_before_date', ddl: 'best_before_date TEXT' },
  { table: 'lot', column: 'sell_by_date', ddl: 'sell_by_date TEXT' },
  { table: 'lot', column: 'available_from_date', ddl: 'available_from_date TEXT' },
  { table: 'lot', column: 'retest_date', ddl: 'retest_date TEXT' },
];
