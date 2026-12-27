/**
 * A10 US-A10.34: `document_issued_change`, one row per word that was changed on an ISSUED invoice or credit note.
 *
 * The issued row, its snapshot, its stored PDF and its QR payload never change; a change is a row beside them, with what
 * stood there, what stands there now, who, when and why. The current word of a field is the `new_value` of its last row
 * (`issuedChanges.ts`). The closed list of fields is the CHECK below and `ISSUED_CHANGE_FIELDS`; a test holds them equal.
 *
 * APPEND-ONLY, in the database as well. The erasure of the customer alone empties the words (`contactMerge.ts`, which lifts
 * the update guard for it) and keeps who and when: a row whose two values are both empty is such a row, never a change.
 *
 * §H-TENANT: every reader scopes by `workspace_id`.
 */
export const ISSUED_CHANGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS document_issued_change (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  document_id  TEXT NOT NULL REFERENCES document(id),
  seq          INTEGER NOT NULL,
  field        TEXT NOT NULL CHECK (field IN ('reference', 'title', 'notes')),
  old_value    TEXT,
  new_value    TEXT,
  reason       TEXT,
  changed_on   TEXT NOT NULL,
  actor        TEXT,
  created_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS document_issued_change_seq
  ON document_issued_change (workspace_id, document_id, seq);

CREATE TRIGGER IF NOT EXISTS document_issued_change_no_update
BEFORE UPDATE ON document_issued_change
BEGIN
  SELECT RAISE(ABORT, 'document_issued_change_immutable');
END;

CREATE TRIGGER IF NOT EXISTS document_issued_change_no_delete
BEFORE DELETE ON document_issued_change
BEGIN
  SELECT RAISE(ABORT, 'document_issued_change_immutable');
END;
`;
