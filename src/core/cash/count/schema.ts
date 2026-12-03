/**
 * D243, cluster R: the `count` slice's tables (R02 Kassensturz und Tagesabschluss), concatenated onto
 * `CASH_SCHEMA_SQL` by `../schema.ts`. Plain `CREATE ... IF NOT EXISTS`, every table carries `workspace_id`
 * (§H-TENANT). All four are APPEND-ONLY at the database (ka-count-locked, GeBüV Art. 3): a correction is a new
 * count, a reopened day is a new event, and the Z report frozen in a close event never changes.
 *
 * - `cash_count`: one count of one Kasse on one business day: the denominations as JSON (null for a plain total),
 *   counted, expected (the posted balance of the Kasse's account at the count), the difference, its reason, the
 *   difference entry (null when it is zero), the protocol Beleg (year end), the count it corrects, who and when.
 * - `cash_count_confirmation`: the second person's confirmation (ka-count-person), one per count.
 * - `cash_count_reversal` (D248): the reversal of one count, once: its difference reversed ON THE COUNT'S OWN DAY
 *   (the entries it posted for that), the reason, who and when. A reversed count no longer stands as a later count.
 * - `cash_day_event`: a close or a reopen of one Kasse's business day. The day's state is its latest event. A close
 *   carries its Z number (gapless per Kasse and series), the Z report as frozen JSON, and the reopen it follows.
 */
export const CASH_COUNT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cash_count (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  register_id         TEXT NOT NULL REFERENCES cash_register(id),
  business_day        TEXT NOT NULL,
  counted_at          TEXT NOT NULL,
  denominations_json  TEXT,
  counted_minor       INTEGER NOT NULL,
  expected_minor      INTEGER NOT NULL,
  difference_minor    INTEGER NOT NULL,
  reason              TEXT,
  surplus_as_sale     INTEGER NOT NULL DEFAULT 0,
  difference_entry_id TEXT REFERENCES journal_entry(id),
  protocol_file_id    TEXT,
  corrects_count_id   TEXT REFERENCES cash_count(id),
  created_by          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cash_count_by_day ON cash_count (workspace_id, register_id, business_day, counted_at);
CREATE TRIGGER IF NOT EXISTS cash_count_no_update
  BEFORE UPDATE ON cash_count
  BEGIN SELECT RAISE(ABORT, 'cash_count is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_count_no_delete
  BEFORE DELETE ON cash_count
  BEGIN SELECT RAISE(ABORT, 'cash_count is append-only'); END;

CREATE TABLE IF NOT EXISTS cash_count_confirmation (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  count_id      TEXT NOT NULL REFERENCES cash_count(id),
  confirmed_by  TEXT NOT NULL,
  confirmed_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_count_confirmation_once ON cash_count_confirmation (workspace_id, count_id);
CREATE TRIGGER IF NOT EXISTS cash_count_confirmation_no_update
  BEFORE UPDATE ON cash_count_confirmation
  BEGIN SELECT RAISE(ABORT, 'cash_count_confirmation is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_count_confirmation_no_delete
  BEFORE DELETE ON cash_count_confirmation
  BEGIN SELECT RAISE(ABORT, 'cash_count_confirmation is append-only'); END;

CREATE TABLE IF NOT EXISTS cash_count_reversal (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  count_id      TEXT NOT NULL REFERENCES cash_count(id),
  reason        TEXT NOT NULL,
  entry_ids_json TEXT NOT NULL,
  reversed_at   TEXT NOT NULL,
  reversed_by   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_count_reversal_once ON cash_count_reversal (workspace_id, count_id);
CREATE TRIGGER IF NOT EXISTS cash_count_reversal_no_update
  BEFORE UPDATE ON cash_count_reversal
  BEGIN SELECT RAISE(ABORT, 'cash_count_reversal is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_count_reversal_no_delete
  BEFORE DELETE ON cash_count_reversal
  BEGIN SELECT RAISE(ABORT, 'cash_count_reversal is append-only'); END;

CREATE TABLE IF NOT EXISTS cash_day_event (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  register_id   TEXT NOT NULL REFERENCES cash_register(id),
  business_day  TEXT NOT NULL,
  action        TEXT NOT NULL CHECK (action IN ('close', 'reopen')),
  reason        TEXT,
  count_id      TEXT REFERENCES cash_count(id),
  z_series      TEXT,
  z_number      INTEGER,
  z_json        TEXT,
  reopen_of     TEXT REFERENCES cash_day_event(id),
  at            TEXT NOT NULL,
  actor         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cash_day_event_by_day ON cash_day_event (workspace_id, register_id, business_day, at);
CREATE UNIQUE INDEX IF NOT EXISTS cash_day_event_z_gapless
  ON cash_day_event (workspace_id, register_id, z_series, z_number) WHERE z_number IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS cash_day_event_no_update
  BEFORE UPDATE ON cash_day_event
  BEGIN SELECT RAISE(ABORT, 'cash_day_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_day_event_no_delete
  BEFORE DELETE ON cash_day_event
  BEGIN SELECT RAISE(ABORT, 'cash_day_event is append-only'); END;
`;
