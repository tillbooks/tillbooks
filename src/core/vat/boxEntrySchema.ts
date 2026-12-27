/**
 * A07 US-A07.17 (vat-box, 23.12.2026): the append-only table of the figures a person puts into a box of the return that no
 * booking reaches. Its own leaf file (no imports) so `store/schema.ts` can concatenate it without loading the VAT engine
 * (the `dueExtensionSchema.ts` precedent). The verbs and the reads live in `./boxEntries.ts`.
 *
 * One row per act (`add` or `remove`), never updated or deleted: a removal names the row it takes away (`removes_id`), at
 * most once. §H-TENANT: `workspace_id` on every row; §H-IDEMPOTENT: one row per `(workspace_id, action, idempotency_key)`.
 */

export const VAT_BOX_ENTRY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_box_entry (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  action          TEXT NOT NULL CHECK (action IN ('add', 'remove')),
  period_label    TEXT NOT NULL,
  period_start    TEXT NOT NULL,
  code            TEXT NOT NULL,
  amount_minor    INTEGER NOT NULL,
  note            TEXT NOT NULL,
  removes_id      TEXT REFERENCES vat_box_entry(id),
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  CHECK ((action = 'remove') = (removes_id IS NOT NULL)),
  UNIQUE (workspace_id, action, idempotency_key),
  UNIQUE (removes_id)
);

CREATE INDEX IF NOT EXISTS vat_box_entry_by_period
ON vat_box_entry (workspace_id, period_start);

CREATE TRIGGER IF NOT EXISTS vat_box_entry_no_update
BEFORE UPDATE ON vat_box_entry
BEGIN
  SELECT RAISE(ABORT, 'vat_box_entry_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_box_entry_no_delete
BEFORE DELETE ON vat_box_entry
BEGIN
  SELECT RAISE(ABORT, 'vat_box_entry_append_only');
END;
`;
