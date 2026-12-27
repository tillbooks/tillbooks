/**
 * The write-down of stock as a statement of a person (OR Art. 960c, J06 §11), beside the cost and never inside it. One
 * row per ACT: `set` (this item, at this place and of this lot when named, this quantity or all of it, is worth at most
 * this much per unit from a day on) or `release` (the statement of that scope is taken back). Append-only: a change is
 * another row, so who, when and why stay readable. A row that came with a valuation run carries its `run_id` and counts
 * only once that run was posted: a draft nobody booked writes nothing down. §H-TENANT: every read and write filters on
 * `workspace_id`.
 */
export const WRITEDOWN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS inventory_writedown (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  -- The order of the acts in this workspace. Two acts of one scope on one day: the later one counts.
  seq                   INTEGER NOT NULL,
  item_id               TEXT NOT NULL REFERENCES item(id),
  -- The scope beside the item. NULL: every place, every lot.
  location_id           TEXT REFERENCES stock_location(id),
  lot_id                TEXT REFERENCES lot(id),
  kind                  TEXT NOT NULL,
  as_of                 TEXT NOT NULL,
  -- How many units the statement is about. NULL: all that is on hand at a balance day, later purchases included.
  qty                   INTEGER,
  -- Rappen per unit: expected selling price less costs still to come. NULL on a release.
  unit_value_rappen     INTEGER,
  reason                TEXT,
  run_id                TEXT REFERENCES inventory_valuation_run(id),
  -- Set when a person confirmed unchanged what this run of an older version had said: the value is as old as that run.
  carried_from_run_id   TEXT REFERENCES inventory_valuation_run(id),
  -- The caller's key, one key space per kind. NULL on a row that came with a run (the run's own key guards it) or with a
  -- takeover (takeover_key does).
  idempotency_key       TEXT,
  -- The caller's key of the takeover this row belongs to, the same on all of its rows (J06 §11.12). NULL on any other act.
  takeover_key          TEXT,
  created_at            TEXT NOT NULL,
  created_by            TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS inventory_writedown_key ON inventory_writedown (workspace_id, kind, idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_writedown_takeover
  ON inventory_writedown (workspace_id, takeover_key, item_id, COALESCE(location_id, '')) WHERE takeover_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inventory_writedown_seq ON inventory_writedown (workspace_id, seq);
CREATE INDEX IF NOT EXISTS inventory_writedown_item ON inventory_writedown (workspace_id, item_id, as_of, seq);

CREATE TRIGGER IF NOT EXISTS inventory_writedown_no_update
BEFORE UPDATE ON inventory_writedown
BEGIN
  SELECT RAISE(ABORT, 'inventory_writedown_immutable');
END;

CREATE TRIGGER IF NOT EXISTS inventory_writedown_no_delete
BEFORE DELETE ON inventory_writedown
BEGIN
  SELECT RAISE(ABORT, 'inventory_writedown_immutable');
END;
`;
