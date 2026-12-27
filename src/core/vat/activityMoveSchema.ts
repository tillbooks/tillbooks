/**
 * A person or an agent booked a move of turnover between two flat-rate activities without a VAT code on purpose (A06 US-A06.8).
 * Its own leaf file (no imports) so `store/schema.ts` can concatenate it. One row per posted entry, written with it; append-only.
 */
export const VAT_ACTIVITY_MOVE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_activity_move (
  entry_id     TEXT PRIMARY KEY REFERENCES journal_entry(id),
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  moves        TEXT NOT NULL,
  reason       TEXT,
  actor        TEXT,
  recorded_at  TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS vat_activity_move_no_update
BEFORE UPDATE ON vat_activity_move
BEGIN
  SELECT RAISE(ABORT, 'vat_activity_move_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_activity_move_no_delete
BEFORE DELETE ON vat_activity_move
BEGIN
  SELECT RAISE(ABORT, 'vat_activity_move_append_only');
END;
`;
