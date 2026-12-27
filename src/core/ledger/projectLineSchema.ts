/**
 * D285 KR1 (US-A01.K28): the DDL of the insert-only link table, a LEAF module (it imports nothing) so the store's
 * `SCHEMA_SQL` can concatenate it without pulling the ledger and the settings registry into the schema's load order.
 * The reader and the link run live beside it in `./projectLine.ts`.
 */

export const PROJECT_LINE_SCHEMA_SQL = `
-- D285 KR1 (US-A01.K28): the project of a line posted before journal_line.project_id existed. INSERT-ONLY: a posted
-- line is frozen, so its project lives here, never in an UPDATE of the line (KR-1). workspace_id first in the key
-- (KR-15); one row per line, so a second link run inserts nothing for a line already linked.
CREATE TABLE IF NOT EXISTS journal_line_project (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  line_id       TEXT NOT NULL REFERENCES journal_line(id),
  project_id    TEXT NOT NULL REFERENCES project(id),
  source        TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  -- KR1-C3: who ran the link that inserted this row (the seat's actor); the audit trail names the line too.
  actor         TEXT NOT NULL,
  PRIMARY KEY (workspace_id, line_id)
);
CREATE INDEX IF NOT EXISTS journal_line_project_by_project ON journal_line_project (workspace_id, project_id);

CREATE TRIGGER IF NOT EXISTS journal_line_project_no_update
BEFORE UPDATE ON journal_line_project
BEGIN
  SELECT RAISE(ABORT, 'journal_line_project_immutable');
END;

CREATE TRIGGER IF NOT EXISTS journal_line_project_no_delete
BEFORE DELETE ON journal_line_project
BEGIN
  SELECT RAISE(ABORT, 'journal_line_project_immutable');
END;
`;
