/**
 * The invoice editor (owner's pick 22.12.2026, D311, D313, D315): WHAT STANDS ON A DOCUMENT BESIDE ITS PRICED LINES,
 * and the history of a draft.
 *
 * `document_part`: a source head or a group, a text, a subtotal, a page break. A part carries NO amount: every reader
 * of money keeps reading `document_line` alone, so a part can never change a total, a posting or a VAT figure. A
 * group's sum and a subtotal are derived when they are shown.
 *
 * WHERE A PART STANDS. `place`: `head` before the table, `lines` inside it, `foot` after the totals. Inside the table
 * a part stands below the line `after_line_id` (NULL: before the first line), in the order of `seq`. `bound = 1`
 * means the part belongs to that line and goes with it (a prepared text of its article); an unbound part whose line
 * is removed moves up to the line before.
 *
 * COPY, NEVER LINK. `body` is the document's own text. `source_text_id` and `source_version` say what it was copied
 * from, so a draft can show that the master text moved on; nothing reads the master to print. An issued document
 * prints its snapshot.
 *
 * `document_revision`: one row per stored change of a DRAFT with what differs from the state before it, and now and then
 * the whole state (`documentRevisions.ts`, SIZE), so a change can be undone and an earlier state brought back. An undo is a new row, never a deleted one. Two updates exist (`documentRevisions.ts`):
 * the changes one person makes to one field within a minute fold into one row, and at issue `state_json` is emptied.
 *
 * §H-TENANT: every reader scopes by `workspace_id`.
 */
export const DOCUMENT_PART_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS document_part (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  document_id    TEXT NOT NULL REFERENCES document(id),
  kind           TEXT NOT NULL CHECK (kind IN ('group', 'text', 'subtotal', 'page_break')),
  place          TEXT NOT NULL DEFAULT 'lines' CHECK (place IN ('head', 'lines', 'foot')),
  after_line_id  TEXT,
  seq            INTEGER NOT NULL DEFAULT 0,
  bound          INTEGER NOT NULL DEFAULT 0 CHECK (bound IN (0, 1)),
  body           TEXT,
  label          TEXT,
  hidden         INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  lang           TEXT,
  source_kind    TEXT,
  source_id      TEXT,
  source_ref     TEXT,
  source_text_id TEXT,
  source_version INTEGER,
  edited_at      TEXT,
  created_at     TEXT NOT NULL,
  CHECK (place = 'lines' OR after_line_id IS NULL)
);

CREATE INDEX IF NOT EXISTS document_part_by_document
ON document_part (workspace_id, document_id, place, seq);

CREATE TABLE IF NOT EXISTS document_revision (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  document_id   TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  act           TEXT NOT NULL,
  changes_json  TEXT NOT NULL,
  state_json    TEXT NOT NULL,
  undoes_id     TEXT,
  actor         TEXT,
  at            TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS document_revision_seq
ON document_revision (workspace_id, document_id, seq);
`;
