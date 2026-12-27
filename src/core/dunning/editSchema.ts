/**
 * D344 part 2 (US-A15.33): what a person changed on a reminder run before it went out.
 *
 * The proposed run itself is a working paper: its items are rewritten by an edit and deleted when an invoice is taken
 * out. What they said before, who changed it and why stays HERE, one row per change of one invoice, append-only by
 * trigger. `old_value` and `new_value` hold the level, the fee in Rappen or the text, and for an invoice taken out the
 * item as it was (JSON), so putting it back brings back the level, the fee and the text it had.
 *
 * `run_id` is no foreign key: discarding a run deletes it, and the record of what was changed on it outlives it. The
 * row names no contact; the customer is the invoice's.
 */
export const DUNNING_EDIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dunning_run_edit (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  run_id       TEXT NOT NULL,
  document_id  TEXT NOT NULL REFERENCES document(id),
  seq          INTEGER NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('level', 'fee', 'text', 'taken_out', 'put_back')),
  old_value    TEXT,
  new_value    TEXT,
  reason       TEXT,
  recorded_by  TEXT NOT NULL,
  recorded_at  TEXT NOT NULL,
  UNIQUE (workspace_id, run_id, seq)
);

CREATE TRIGGER IF NOT EXISTS dunning_run_edit_no_update
BEFORE UPDATE ON dunning_run_edit
BEGIN
  SELECT RAISE(ABORT, 'dunning_run_edit is append-only');
END;

CREATE TRIGGER IF NOT EXISTS dunning_run_edit_no_delete
BEFORE DELETE ON dunning_run_edit
BEGIN
  SELECT RAISE(ABORT, 'dunning_run_edit is append-only');
END;
`;

/**
 * On every item of one customer in the run: the text a person added to that letter, and the book's day the letter was
 * taken back before it left (US-A16.22, `./takeBack.ts`).
 */
export const DUNNING_EDIT_ADDITIVE_COLUMNS = [
  { table: 'dunning_item', column: 'letter_text', ddl: 'letter_text TEXT' },
  { table: 'dunning_item', column: 'taken_back_on', ddl: 'taken_back_on TEXT' },
] as const;
