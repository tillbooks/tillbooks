/**
 * D236 Einkauf (supplier slice): the shape the supplier prices and the purchasing import gain.
 *
 * `supplier_item_price` (D02, `purchaseOrderSchema.ts`) widens by four nullable columns through the store's
 * `ADDITIVE_COLUMNS` pass, so a book written before them opens with every existing row reading NULL, which
 * IS today's behaviour (minimum quantity 1, no end date, entered by hand):
 *   - `min_qty`   ek-price-breaks: the quantity from which the price applies, in the unit of its own row (NULL = 1).
 *   - `valid_to`  ek-price-valid-to: the last day the price applies (NULL = open).
 *   - `source`    where the row came from: `manual` (NULL), `import`, `learned` (a sent order), `migrated`.
 *   - `import_ref` the import file's hash for a row an import wrote (provenance).
 *   - `statement_id` the word a learned row was learned from (`po_price_statement`). NULL on every other row, and on a
 *     row learned before that table existed.
 * The history stays APPEND-ONLY: no verb of this slice updates or deletes a price row.
 *
 * Three small tables of their own:
 *   - `po_price_statement` whose word a price on an order is (`priceStatement.ts`): append-only, one row per word, the
 *     last one on a price counts. It names the price in the words it was stated in, never a line of the order, so an edit
 *     of the lines needs no guess. `said_by`: `person` and `paper` state it, `nobody` takes that back, `till` signs a
 *     number TILL converted or took from the item's own cost. `own_seat` 1: a person entered it with their own seat.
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
  { table: 'supplier_item_price', column: 'statement_id', ddl: 'statement_id TEXT REFERENCES po_price_statement(id)' },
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

-- D02 section 7e: whose word a price on an order is. Append-only; po_delete alone removes the rows of a draft it deletes.
CREATE TABLE IF NOT EXISTS po_price_statement (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  po_id           TEXT NOT NULL REFERENCES purchase_order(id),
  item_id         TEXT NOT NULL REFERENCES item(id),
  seq             INTEGER NOT NULL CHECK (seq >= 1),
  currency        TEXT NOT NULL,
  unit_price_micro INTEGER NOT NULL CHECK (unit_price_micro >= 0),
  price_unit      INTEGER NOT NULL CHECK (price_unit >= 1),
  purchase_unit   TEXT,
  purchase_factor INTEGER,
  said_by         TEXT NOT NULL CHECK (said_by IN ('person', 'paper', 'nobody', 'till')),
  who             TEXT,
  ref             TEXT,
  said_on         TEXT,
  seat            TEXT NOT NULL,
  own_seat        INTEGER NOT NULL DEFAULT 0 CHECK (own_seat IN (0, 1)),
  released_by     TEXT,
  created_at      TEXT NOT NULL,
  UNIQUE (workspace_id, po_id, seq)
);
`;
