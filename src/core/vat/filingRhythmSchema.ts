/**
 * A07 US-A07.18 (vat-freq, 23.12.2026): the append-only record of the filing rhythm the ESTV granted. Its own leaf file (no
 * imports) so `store/schema.ts` can concatenate it without loading the VAT engine (the `dueExtensionSchema.ts` precedent).
 *
 * A row says: "from this day the book files this way". No row is updated or deleted; a later row replaces every earlier
 * one from its own day on (`filingRhythm.ts`). A book without a row files as the law says for its method.
 * §H-TENANT: `workspace_id` on every row; §H-IDEMPOTENT: one row per key and day; moving a
 * recorded change writes the old day back to what stood before it, the new day, and the later changes that stay.
 */

export const VAT_FILING_RHYTHM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_filing_rhythm (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  valid_from      TEXT NOT NULL,
  rhythm          TEXT NOT NULL CHECK (rhythm IN ('statutory', 'monthly', 'annual')),
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key, valid_from)
);

CREATE TRIGGER IF NOT EXISTS vat_filing_rhythm_no_update
BEFORE UPDATE ON vat_filing_rhythm
BEGIN
  SELECT RAISE(ABORT, 'vat_filing_rhythm_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_filing_rhythm_no_delete
BEFORE DELETE ON vat_filing_rhythm
BEGIN
  SELECT RAISE(ABORT, 'vat_filing_rhythm_append_only');
END;
`;
