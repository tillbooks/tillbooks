/**
 * A07 §3.1b: what a person said about a reversal whose Leistung lies under another MWST method. Its own leaf file (no
 * imports) so `store/schema.ts` can concatenate it. Append-only, the newest row of an entry holds; `withdrawn` takes the
 * statement back. The rule, the verb and the reads live in `./reversalDay.ts`.
 */
export const VAT_REVERSAL_STATEMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_reversal_statement (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  entry_id        TEXT NOT NULL REFERENCES journal_entry(id),
  answer          TEXT NOT NULL CHECK (answer IN ('supply_day', 'reversal_day', 'withdrawn')),
  reason          TEXT,
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS vat_reversal_statement_by_entry
ON vat_reversal_statement (workspace_id, entry_id);

CREATE TRIGGER IF NOT EXISTS vat_reversal_statement_no_update
BEFORE UPDATE ON vat_reversal_statement
BEGIN
  SELECT RAISE(ABORT, 'vat_reversal_statement_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_reversal_statement_no_delete
BEFORE DELETE ON vat_reversal_statement
BEGIN
  SELECT RAISE(ABORT, 'vat_reversal_statement_append_only');
END;
`;
