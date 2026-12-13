/**
 * A07 r-due-extend (12.12.2026): the append-only table of per-period MWST due-date extensions. Its own
 * leaf file (no imports) so `store/schema.ts` can concatenate it without loading the VAT engine (the
 * `vatSettlementSchema.ts` precedent). The verb and the reads live in `./dueExtension.ts`.
 *
 * One row per event (`set` or `remove`), never updated or deleted: the triggers refuse both, so the history
 * of an extension is the table itself. §H-TENANT: `workspace_id` on every row; §H-IDEMPOTENT: one row per
 * `(workspace_id, idempotency_key)`.
 */

export const VAT_DUE_EXTENSION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_due_extension (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  period_label    TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('set', 'remove')),
  extended_until  TEXT,
  reason          TEXT,
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  CHECK ((action = 'set' AND extended_until IS NOT NULL) OR (action = 'remove' AND extended_until IS NULL)),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS vat_due_extension_by_period
ON vat_due_extension (workspace_id, period_label, recorded_at);

CREATE TRIGGER IF NOT EXISTS vat_due_extension_no_update
BEFORE UPDATE ON vat_due_extension
BEGIN
  SELECT RAISE(ABORT, 'vat_due_extension_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_due_extension_no_delete
BEFORE DELETE ON vat_due_extension
BEGIN
  SELECT RAISE(ABORT, 'vat_due_extension_append_only');
END;
`;
