/**
 * D344 part 2 (US-A16.22): what a company agreed with a customer about one issued invoice, beside the invoice.
 *
 * `invoice_due_extension` is the time a customer was given on an invoice already sent. The invoice itself is frozen
 * (its row, its snapshot, its PDF), so the new day is a FACT OF ITS OWN: one row per agreement, numbered per invoice,
 * the newest counts. `new_due_date` NULL takes the time back. `original_due_date` is the day the invoice printed when
 * the row was written: a row only counts while the invoice still prints that day, so an agreement about an older
 * version of an invoice can never move a newer one. `granted_on` is the book's own calendar day, what a list as of an
 * earlier day is bounded by. `interest_day` is this one agreement's choice for the interest note, NULL for the setting
 * `dunning.interest_after_extension`.
 *
 * `invoice_held_back` (US-A16.23) is an amount the customer held back, with its reason: one row per STATE of a record
 * (`held_back_id`, numbered by `seq`, the first row carries the record's id), the newest counts. It books nothing.
 * A note taken back is one more row, settled with the outcome `withdrawn`: the note and its taking back both stay.
 *
 * APPEND-ONLY by trigger (the `dunning_posting` precedent): nobody edits or deletes what was agreed.
 */
/**
 * The table of the held back notes alone: generation 71 rebuilds it from this text, because SQLite cannot alter a CHECK
 * (the outcome `withdrawn`, a note taken back, joined on 26.12.2026).
 */
export const HELD_BACK_TABLE_SQL = `CREATE TABLE IF NOT EXISTS invoice_held_back (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  held_back_id     TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  document_id      TEXT NOT NULL REFERENCES document(id),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  reason_code      TEXT NOT NULL,
  note             TEXT,
  assignee_user_id TEXT,
  follow_up_on     TEXT,
  state            TEXT NOT NULL CHECK (state IN ('open', 'settled')),
  outcome          TEXT CHECK (outcome IN ('paid', 'credited', 'written_off', 'accepted', 'withdrawn')),
  settle_note      TEXT,
  recorded_on      TEXT NOT NULL,
  recorded_by      TEXT NOT NULL,
  recorded_at      TEXT NOT NULL,
  UNIQUE (workspace_id, held_back_id, seq),
  CHECK ((state = 'settled') = (outcome IS NOT NULL))
);
`;

export const DEBTOR_CASE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS invoice_due_extension (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  document_id       TEXT NOT NULL REFERENCES document(id),
  seq               INTEGER NOT NULL,
  original_due_date TEXT NOT NULL,
  new_due_date      TEXT,
  interest_day      TEXT CHECK (interest_day IN ('new_day', 'original_day')),
  reason            TEXT,
  granted_on        TEXT NOT NULL,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  UNIQUE (workspace_id, document_id, seq)
);

CREATE TRIGGER IF NOT EXISTS invoice_due_extension_no_update
BEFORE UPDATE ON invoice_due_extension
BEGIN
  SELECT RAISE(ABORT, 'invoice_due_extension is append-only');
END;

CREATE TRIGGER IF NOT EXISTS invoice_due_extension_no_delete
BEFORE DELETE ON invoice_due_extension
BEGIN
  SELECT RAISE(ABORT, 'invoice_due_extension is append-only');
END;

${HELD_BACK_TABLE_SQL}
CREATE INDEX IF NOT EXISTS invoice_held_back_document ON invoice_held_back (workspace_id, document_id);

CREATE TRIGGER IF NOT EXISTS invoice_held_back_no_update
BEFORE UPDATE ON invoice_held_back
BEGIN
  SELECT RAISE(ABORT, 'invoice_held_back is append-only');
END;

CREATE TRIGGER IF NOT EXISTS invoice_held_back_no_delete
BEFORE DELETE ON invoice_held_back
BEGIN
  SELECT RAISE(ABORT, 'invoice_held_back is append-only');
END;
`;
