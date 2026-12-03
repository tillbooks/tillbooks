/**
 * Q05 (D242), the payroll reports and import tables: the saved column mapping per payroll provider
 * (lo-imp-saved-mapping) and the AHV wage sum the payroll declared per year (lo-ye-recon).
 *
 * NEW TABLES (not `ADDITIVE_COLUMNS`): they join `SCHEMA_SQL` for the fresh-database path, so no generation
 * bump. Both carry `workspace_id` (§H-TENANT).
 *
 * `payroll_column_mapping` is configuration: a saved mapping is replaced in place by a later save under its id
 * (audited) and archived, never deleted, so a `wage_journal_posts.mapping_id` always names a row that exists.
 *
 * `payroll_ahv_declared` is APPEND-ONLY by trigger: the figure a reconciliation compared against must stay
 * readable after a correction, so a second declaration for the year is a new row and the newest one counts.
 * No wage of a person lives here: the declared figure is the year's aggregate AHV wage sum.
 */

export const PAYROLL_REPORTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS payroll_column_mapping (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  name             TEXT NOT NULL,
  provider         TEXT,
  column_map       TEXT NOT NULL,
  archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  idempotency_key  TEXT,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_column_mapping_by_workspace
  ON payroll_column_mapping (workspace_id, archived, name);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_column_mapping_live_name
  ON payroll_column_mapping (workspace_id, name) WHERE archived = 0;

CREATE TABLE IF NOT EXISTS payroll_ahv_declared (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  year           INTEGER NOT NULL,
  amount_rappen  INTEGER NOT NULL CHECK (amount_rappen >= 0),
  note           TEXT,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_ahv_declared_by_year
  ON payroll_ahv_declared (workspace_id, year, created_at);

CREATE TRIGGER IF NOT EXISTS payroll_ahv_declared_no_update
BEFORE UPDATE ON payroll_ahv_declared
BEGIN
  SELECT RAISE(ABORT, 'payroll_ahv_declared_immutable');
END;

CREATE TRIGGER IF NOT EXISTS payroll_ahv_declared_no_delete
BEFORE DELETE ON payroll_ahv_declared
BEGIN
  SELECT RAISE(ABORT, 'payroll_ahv_declared_immutable');
END;
`;
