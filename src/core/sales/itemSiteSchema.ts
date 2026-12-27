/**
 * D00 slice G3 (US-D00.41, .44, .45, .46; D289): the item's type columns and the `item_site` table. A leaf module
 * (it imports nothing), concatenated onto `SCHEMA_SQL` and spread into `ADDITIVE_COLUMNS` at the store as one line
 * each, so the store hunk stays two lines and a parallel slice's merge stays mechanical.
 *
 *  - `item.is_sold`, `item.is_purchased` (kopf-sold): 1 for every existing row, so nothing changes until a person
 *    clears one. `is_sold` is the name the line filler already reads (`lineFill.ts`, `item_not_sold`, defect D3).
 *  - `item.stock_type` (kopf-stock-type): the input of "moves stock" (R2). `track_stock` stays the fact every reader
 *    reads; the two triggers below are the ONE writer that keeps them in step, whichever column a write names (a
 *    legacy `track_stock` write sets `stock_type`, a `stock_type` write sets `track_stock`). Only `stocked` moves
 *    stock. An existing row keeps `stock_type` null until its next write: null READS as the value `track_stock`
 *    gives (`stocked` or `not_stocked`), so there is no data migration and the pair can never disagree.
 *  - `item.sale_block`, `item.sale_block_reason` (ort-block, the company row): `none` for every existing row.
 *  - `item_site` (ort-site, ort-stock-type, ort-block, ort-negative, and the non-money fields of US-D00.45): one row
 *    per (workspace, item, warehouse), read only while `items.site_records` is on. No row, or a null field, means
 *    the item's value (exactly today).
 *
 * Every row carries `workspace_id` (§H-TENANT). Nothing here books.
 */

export const ITEM_SITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS item_site (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  item_id                TEXT NOT NULL REFERENCES item(id),
  warehouse_id           TEXT NOT NULL REFERENCES warehouse(id),
  -- SITE_STOCK_TYPES in itemSite.ts (§H-ENUM in the engine, no CHECK); null means the item's stock type.
  stock_type             TEXT,
  -- none | warn | refuse; null means none.
  purchase_block         TEXT,
  purchase_block_reason  TEXT,
  -- inherit | yes | no; null means inherit (the company's allow_negative_stock).
  allow_negative         TEXT,
  -- US-D00.45, the non-money site fields (each null = the fallback of the story's table; waived in
  -- ITEM_SITE_COLUMN_WAIVERS with its reason): who buys and plans here, the reorder and order quantities in
  -- whole stock units, the days, the standard bin of this warehouse, the origin, the count cycle, the commit rule.
  -- buyer_id, planner_id, gr_days, origin_country, count_cycle_days and commit_rule have no reader yet, so no verb
  -- offers them (SITE_PLAIN_FIELDS in itemSite.ts); what is stored stays.
  preferred_supplier_id  TEXT,
  buyer_id               TEXT,
  planner_id             TEXT,
  reorder_point_qty      INTEGER,
  min_order_qty          INTEGER,
  safety_stock_qty       INTEGER,
  lead_time_days         INTEGER,
  gr_days                INTEGER,
  default_location_id    TEXT,
  origin_country         TEXT,
  count_cycle_days       INTEGER,
  commit_rule            TEXT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  updated_by             TEXT,
  UNIQUE (workspace_id, item_id, warehouse_id)
);
CREATE INDEX IF NOT EXISTS item_site_by_warehouse ON item_site (workspace_id, warehouse_id);

-- D287 (critic F6, 19.12.2026): one granted override of a refuse block, with its reason, beside the audit row that
-- names it (the receipt_override pattern). Append-only: the line keeps its stamp, this row keeps the act.
CREATE TABLE IF NOT EXISTS item_block_override (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  item_id      TEXT NOT NULL REFERENCES item(id),
  scope        TEXT NOT NULL,
  block_reason TEXT,
  reason       TEXT,
  line_kind    TEXT NOT NULL,
  line_id      TEXT NOT NULL,
  actor        TEXT NOT NULL,
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS item_block_override_by_item ON item_block_override (workspace_id, item_id);
`;

export const ITEM_SITE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'item', column: 'is_sold', ddl: 'is_sold INTEGER NOT NULL DEFAULT 1' },
  { table: 'item', column: 'is_purchased', ddl: 'is_purchased INTEGER NOT NULL DEFAULT 1' },
  { table: 'item', column: 'stock_type', ddl: 'stock_type TEXT' },
  { table: 'item', column: 'sale_block', ddl: "sale_block TEXT NOT NULL DEFAULT 'none'" },
  { table: 'item', column: 'sale_block_reason', ddl: 'sale_block_reason TEXT' },
  // R1 (US-D00.44, .46): the block warning a line keeps, stamped at fill (JSON of `BlockWarningStamp`), null when no
  // block spoke. Every later boundary reads the stamp, never the live item. Sales lines (`document_line`, `so_line`)
  // take the same column once their writers stamp it (owned by the line copiers, recorded open in §2c.11).
  { table: 'po_line', column: 'block_warning', ddl: 'block_warning TEXT' },
  { table: 'dn_line', column: 'block_warning', ddl: 'block_warning TEXT' },
];

/**
 * The ONE writer of the pair (R2), as triggers created after the additive columns exist (`ADDITIVE_INDEXES`):
 * whichever column a write names, the other follows. Recursive triggers are off in SQLite, so the inner UPDATE
 * never fires them again. A row whose `stock_type` is null takes it from `track_stock` on its next write.
 */
export const ITEM_SITE_ADDITIVE_INDEXES: readonly { name: string; ddl: string }[] = [
  {
    name: 'item_stock_type_on_insert',
    ddl: `CREATE TRIGGER IF NOT EXISTS item_stock_type_on_insert AFTER INSERT ON item
WHEN NEW.stock_type IS NULL OR (NEW.track_stock = 1) <> (NEW.stock_type = 'stocked')
BEGIN
  UPDATE item SET
    stock_type = CASE WHEN NEW.stock_type IS NULL THEN CASE WHEN NEW.track_stock = 1 THEN 'stocked' ELSE 'not_stocked' END ELSE NEW.stock_type END,
    track_stock = CASE WHEN NEW.stock_type IS NULL THEN NEW.track_stock WHEN NEW.stock_type = 'stocked' THEN 1 ELSE 0 END
  WHERE id = NEW.id;
END`,
  },
  {
    name: 'item_stock_type_on_update',
    ddl: `CREATE TRIGGER IF NOT EXISTS item_stock_type_on_update AFTER UPDATE ON item
WHEN NEW.stock_type IS NULL OR (NEW.track_stock = 1) <> (NEW.stock_type = 'stocked')
BEGIN
  UPDATE item SET
    stock_type = CASE
      WHEN NEW.track_stock IS NOT OLD.track_stock OR NEW.stock_type IS NULL THEN
        CASE WHEN NEW.track_stock = 1 THEN 'stocked'
             WHEN COALESCE(OLD.stock_type, 'stocked') <> 'stocked' THEN OLD.stock_type
             ELSE 'not_stocked' END
      ELSE NEW.stock_type END,
    track_stock = CASE
      WHEN NEW.track_stock IS NOT OLD.track_stock OR NEW.stock_type IS NULL THEN NEW.track_stock
      WHEN NEW.stock_type = 'stocked' THEN 1 ELSE 0 END
  WHERE id = NEW.id;
END`,
  },
];
