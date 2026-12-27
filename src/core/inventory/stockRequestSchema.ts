/**
 * J02 US-J02.7 (row stock-ask): one place asks another for goods. A leaf module, joined into the applied schema by
 * `core/store/schema.ts`. Every row carries `workspace_id` (§H-TENANT). What was sent is no column: it is the sum of the
 * movements that name the line.
 */
export const STOCK_REQUEST_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stock_request (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  -- LA-YYYY-NNNN, its own row of d03_number_seq.
  number            TEXT NOT NULL,
  -- Who asks, and the goods arrive there.
  to_location_id    TEXT NOT NULL REFERENCES stock_location(id),
  -- Who is asked; null leaves it to whoever sends.
  from_location_id  TEXT REFERENCES stock_location(id),
  wanted_on         TEXT,
  notes             TEXT,
  created_at        TEXT NOT NULL,
  created_by        TEXT,
  -- Closed: nothing more is sent. Cleared again when it is opened.
  closed_at         TEXT,
  closed_by         TEXT,
  closed_reason     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_request_number ON stock_request (workspace_id, number);

CREATE TABLE IF NOT EXISTS stock_request_line (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  request_id    TEXT NOT NULL REFERENCES stock_request(id),
  item_id       TEXT NOT NULL REFERENCES item(id),
  -- Whole stock units, as a movement counts them.
  qty           INTEGER NOT NULL,
  sort          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS stock_request_line_of ON stock_request_line (workspace_id, request_id, sort);
`;
