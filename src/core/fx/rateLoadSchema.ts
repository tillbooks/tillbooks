/**
 * US-A22.9: every time TILL asked for published rates, one row: when, for whom, what came back. Append-only, so "why is
 * there no rate for today" has an answer. The rates themselves live in `exchange_rate`; `answer` repeats what the call
 * said, so the same key answers the same again without a second request.
 */
export const RATE_LOAD_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS exchange_rate_load (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  -- the Swiss calendar day of the attempt
  local_date       TEXT NOT NULL,
  -- 1: the daily step asked, 0: somebody asked
  daily            INTEGER NOT NULL,
  started_at       TEXT NOT NULL,
  finished_at      TEXT NOT NULL,
  outcome_ok       INTEGER NOT NULL,
  outcome_code     TEXT NOT NULL,
  run_as           TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  answer           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS exchange_rate_load_by_day ON exchange_rate_load (workspace_id, local_date);
CREATE INDEX IF NOT EXISTS exchange_rate_load_by_key ON exchange_rate_load (workspace_id, idempotency_key);

CREATE TRIGGER IF NOT EXISTS exchange_rate_load_no_update
BEFORE UPDATE ON exchange_rate_load
BEGIN
  SELECT RAISE(ABORT, 'exchange_rate_load_append_only');
END;

CREATE TRIGGER IF NOT EXISTS exchange_rate_load_no_delete
BEFORE DELETE ON exchange_rate_load
BEGIN
  SELECT RAISE(ABORT, 'exchange_rate_load_append_only');
END;
`;
