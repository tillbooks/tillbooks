/**
 * A10 US-A10.33: SAVED SETS OF LINES. A `line_set` is a name for a group of rows (articles, free lines, headings, texts,
 * subtotals, page breaks) that is added to a draft again and again; `line_set_row` holds the rows in order. Nothing here
 * is a document: a set has no number, posts nothing, and its rows are written into a draft by `lineSets.ts`, which judges
 * them against the article, the unit and the VAT code as they stand on that day.
 *
 *  - `contact_id` names the customer a set was made for, NULL for everybody. The sets of an erased customer are deleted
 *    (`contactMerge.ts`), a merge moves them to the survivor.
 *  - A name is unique per customer by the writer, not by an index: a merge may bring two sets of one name together.
 *  - `unit`, `unit_num`, `unit_den` read as on `document_line`: a whole triple, a bare label on the stock unit, or none.
 *    `stock_unit` is what the article's own unit was called when the row was saved, so a renamed unit is noticed.
 *  - `item_id` has no foreign key on purpose: a set holds no article and no unit back. One that is gone is named, with the
 *    row's own text, when the set is added.
 *  - `price_open` = 1: the line had no price yet.
 *
 * §H-TENANT: every reader scopes by `workspace_id`.
 */
export const LINE_SET_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS line_set (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  name         TEXT NOT NULL,
  contact_id   TEXT REFERENCES contact(id),
  currency     TEXT NOT NULL,
  created_by   TEXT,
  created_at   TEXT NOT NULL,
  updated_by   TEXT,
  updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS line_set_by_contact
ON line_set (workspace_id, contact_id);

CREATE TABLE IF NOT EXISTS line_set_row (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  line_set_id      TEXT NOT NULL REFERENCES line_set(id),
  seq              INTEGER NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('line', 'group', 'text', 'subtotal', 'page_break')),
  item_id          TEXT,
  description      TEXT,
  quantity_milli   INTEGER,
  unit             TEXT,
  unit_num         INTEGER,
  unit_den         INTEGER,
  stock_unit       TEXT,
  unit_price_minor INTEGER,
  price_open       INTEGER NOT NULL DEFAULT 0 CHECK (price_open IN (0, 1)),
  tax_code         TEXT,
  optional         INTEGER NOT NULL DEFAULT 0 CHECK (optional IN (0, 1)),
  cost_center_id   TEXT,
  discount_kind    TEXT CHECK (discount_kind IS NULL OR discount_kind IN ('percent', 'amount', 'amount_grows')),
  discount_value   INTEGER,
  discount_qty     INTEGER,
  body             TEXT,
  label            TEXT,
  bound            INTEGER NOT NULL DEFAULT 0 CHECK (bound IN (0, 1)),
  hidden           INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  lang             TEXT,
  source_text_id   TEXT,
  source_version   INTEGER,
  CHECK (kind <> 'line' OR (quantity_milli IS NOT NULL AND unit_price_minor IS NOT NULL)),
  CHECK (kind = 'line' OR item_id IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS line_set_row_seq
ON line_set_row (workspace_id, line_set_id, seq);
`;
