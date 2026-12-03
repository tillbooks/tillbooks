/**
 * D236 Einkauf (supplier slice): the shape the supplier prices and the purchasing import gain.
 *
 * `supplier_item_price` (D02, `purchaseOrderSchema.ts`) widens by four nullable columns through the store's
 * `ADDITIVE_COLUMNS` pass, so a book written before them opens with every existing row reading NULL, which
 * IS today's behaviour (minimum quantity 1, no end date, entered by hand):
 *   - `min_qty`   ek-price-breaks: the quantity from which the price applies (NULL = 1).
 *   - `valid_to`  ek-price-valid-to: the last day the price applies (NULL = open).
 *   - `source`    where the row came from: `manual` (NULL), `import`, `learned` (a sent order), `migrated`.
 *   - `import_ref` the import file's hash for a row an import wrote (provenance).
 * The history stays APPEND-ONLY: no verb of this slice updates or deletes a price row.
 *
 * Two small tables of their own:
 *   - `supplier_item_preference` ek-price-preferred: the order of the suppliers of one item (rank 1 is the
 *     one a reorder uses). A ranking is master data, replaced as a whole by `supplier_price_rank_set`.
 *   - `purchasing_import` the files the price list and PO imports applied, keyed by their SHA-256, so a
 *     re-import of the same file adds nothing (idempotent by content, not only by key).
 */

export const SUPPLIER_PRICE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'supplier_item_price', column: 'min_qty', ddl: 'min_qty INTEGER' },
  { table: 'supplier_item_price', column: 'valid_to', ddl: 'valid_to TEXT' },
  { table: 'supplier_item_price', column: 'source', ddl: 'source TEXT' },
  { table: 'supplier_item_price', column: 'import_ref', ddl: 'import_ref TEXT' },
];

export const SUPPLIER_PRICE_SCHEMA_SQL = `
-- D236 ek-price-preferred: the suppliers of one item in an order of preference (rank 1 first).
CREATE TABLE IF NOT EXISTS supplier_item_preference (
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  item_id             TEXT NOT NULL REFERENCES item(id),
  supplier_contact_id TEXT NOT NULL REFERENCES contact(id),
  rank                INTEGER NOT NULL CHECK (rank >= 1),
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (workspace_id, item_id, supplier_contact_id)
);

-- D236 ek-price-import, ek-io-import, ek-io-migrate: one row per applied file, keyed by its content hash.
CREATE TABLE IF NOT EXISTS purchasing_import (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  kind          TEXT NOT NULL CHECK (kind IN ('supplier_prices', 'purchase_orders')),
  file_sha256   TEXT NOT NULL,
  result_json   TEXT NOT NULL,
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  UNIQUE (workspace_id, kind, file_sha256)
);
`;
