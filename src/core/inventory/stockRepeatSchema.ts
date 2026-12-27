/**
 * J02 US-J02.8 (row stock-rep): a stock movement that repeats. A leaf module, joined into the applied schema by
 * `core/store/schema.ts`. Every row carries `workspace_id` (§H-TENANT). That a day was booked is no column: it is read
 * from the movements that name the day.
 */

/** What a movement names as its source (`stock_movement.ref_kind`), with the row of the day as its id. */
export const STOCK_REPEAT_DAY_REF = 'stock_repeat_day';

export const STOCK_REPEAT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stock_repeat (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  name            TEXT NOT NULL,
  -- issue | receipt | transfer (validated at the verb).
  kind            TEXT NOT NULL,
  -- Where the goods leave, or arrive with a receipt.
  location_id     TEXT NOT NULL REFERENCES stock_location(id),
  -- Where a transfer brings them; null for the other kinds.
  to_location_id  TEXT REFERENCES stock_location(id),
  -- Every so many days, weeks or months, counted from start_on.
  every           INTEGER NOT NULL,
  unit            TEXT NOT NULL,
  start_on        TEXT NOT NULL,
  end_on          TEXT,
  -- Goes onto every movement, beside the name.
  description     TEXT,
  notes           TEXT,
  created_at      TEXT NOT NULL,
  created_by      TEXT,
  -- Ended: no day is due any more. Cleared again when it is opened.
  closed_at       TEXT,
  closed_by       TEXT,
  closed_reason   TEXT
);
CREATE INDEX IF NOT EXISTS stock_repeat_of ON stock_repeat (workspace_id, name);

CREATE TABLE IF NOT EXISTS stock_repeat_line (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  repeat_id        TEXT NOT NULL REFERENCES stock_repeat(id),
  item_id          TEXT NOT NULL REFERENCES item(id),
  -- Whole stock units, always positive: the kind says which way they go.
  qty              INTEGER NOT NULL,
  -- A receipt only; null takes the item's cost price on the day it is booked, as every receipt does.
  unit_cost_minor  INTEGER,
  sort             INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_repeat_line_item ON stock_repeat_line (workspace_id, repeat_id, item_id);

-- One row per day somebody booked or skipped, so that a movement has something to name.
CREATE TABLE IF NOT EXISTS stock_repeat_day (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  repeat_id       TEXT NOT NULL REFERENCES stock_repeat(id),
  on_day          TEXT NOT NULL,
  skipped_at      TEXT,
  skipped_by      TEXT,
  skipped_reason  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_repeat_day_once ON stock_repeat_day (workspace_id, repeat_id, on_day);
CREATE INDEX IF NOT EXISTS stock_movement_repeat_day ON stock_movement (workspace_id, ref_id) WHERE ref_kind = '${STOCK_REPEAT_DAY_REF}';
`;
