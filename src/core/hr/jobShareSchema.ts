/** The table of `jobShares.ts` (lohn-4): one row per change of a person's job share, append-only. What the rows mean is said there. */
export const JOB_SHARE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS employee_job_share (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  employee_id  TEXT NOT NULL REFERENCES employee(id),
  seq          INTEGER NOT NULL CHECK (seq > 0),
  valid_from   TEXT,
  pct          REAL NOT NULL CHECK (pct >= 1 AND pct <= 100),
  entered_on   TEXT,
  entered_by   TEXT,
  entered_at   TEXT NOT NULL,
  UNIQUE (workspace_id, employee_id, seq)
);

CREATE TRIGGER IF NOT EXISTS employee_job_share_no_update
BEFORE UPDATE ON employee_job_share
BEGIN
  SELECT RAISE(ABORT, 'employee_job_share_append_only');
END;

CREATE TRIGGER IF NOT EXISTS employee_job_share_no_delete
BEFORE DELETE ON employee_job_share
BEGIN
  SELECT RAISE(ABORT, 'employee_job_share_append_only');
END;
`;
