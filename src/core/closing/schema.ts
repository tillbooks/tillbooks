/**
 * G22 §11.5: who does a step of a closing, and by when. APPEND-ONLY: a change is a new row and the newest row of a
 * (workspace, period, step) counts, so the history of who planned what is the table itself. §H-TENANT, no figure, and
 * nothing here is on the money path: a row neither locks nor settles anything.
 *
 * §11.6 `year_close_exception`: a year sealed although a closing rate was missing. One append-only row per seal, written
 * with it in one transaction: which currencies, under which mode, who confirmed, and the reason if one was given (D287).
 */
export const CLOSING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS closing_assignment (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  -- YYYY-MM for a month, YYYY for a fiscal year.
  period        TEXT NOT NULL,
  step_id       TEXT NOT NULL,
  -- NULL: nobody. NULL: no date of its own.
  user_id       TEXT REFERENCES user(id),
  due_at        TEXT,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS closing_assignment_by_step
ON closing_assignment (workspace_id, step_id, period);

CREATE TRIGGER IF NOT EXISTS closing_assignment_no_update
BEFORE UPDATE ON closing_assignment
BEGIN
  SELECT RAISE(ABORT, 'closing_assignment_append_only');
END;

CREATE TRIGGER IF NOT EXISTS closing_assignment_no_delete
BEFORE DELETE ON closing_assignment
BEGIN
  SELECT RAISE(ABORT, 'closing_assignment_append_only');
END;

CREATE TABLE IF NOT EXISTS year_close_exception (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  year          TEXT NOT NULL,
  -- warn: the person confirmed the warning. refuse: the person overrode the refusal for this year.
  mode          TEXT NOT NULL CHECK (mode IN ('warn', 'refuse')),
  currencies    TEXT NOT NULL,
  reason        TEXT,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS year_close_exception_by_year
ON year_close_exception (workspace_id, year);

CREATE TRIGGER IF NOT EXISTS year_close_exception_no_update
BEFORE UPDATE ON year_close_exception
BEGIN
  SELECT RAISE(ABORT, 'year_close_exception_append_only');
END;

CREATE TRIGGER IF NOT EXISTS year_close_exception_no_delete
BEFORE DELETE ON year_close_exception
BEGIN
  SELECT RAISE(ABORT, 'year_close_exception_append_only');
END;
`;
