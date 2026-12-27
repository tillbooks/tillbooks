/**
 * A05 US-A05.9 (24.12.2026): the append-only record of a VAT method that was put right for the whole time, with its reason. Its own
 * leaf file (no imports) so `store/schema.ts` can concatenate it without loading the VAT engine (the `filingRhythmSchema.ts` precedent).
 *
 * A row says: "the method on record was wrong, and this is why". `counts_from` is the first day it moved (null: from the start),
 * `replaced_json` the dated methods and approvals it took away, so no earlier statement is lost.
 * §H-TENANT: `workspace_id` on every row; §H-IDEMPOTENT: one row per key.
 */

export const VAT_METHOD_CORRECTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_method_correction (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  counts_from     TEXT,
  from_method     TEXT NOT NULL,
  from_timing     TEXT NOT NULL,
  to_method       TEXT NOT NULL,
  to_timing       TEXT NOT NULL,
  -- Null: nobody was asked, because no VAT was booked on those days (a planned change taken back) or the setting vat.undated_method_change accepts it.
  reason          TEXT,
  -- What stood before on days the correction reached: { methods, approvals } as JSON.
  replaced_json   TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);

CREATE TRIGGER IF NOT EXISTS vat_method_correction_no_update
BEFORE UPDATE ON vat_method_correction
BEGIN
  SELECT RAISE(ABORT, 'vat_method_correction_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_method_correction_no_delete
BEFORE DELETE ON vat_method_correction
BEGIN
  SELECT RAISE(ABORT, 'vat_method_correction_append_only');
END;
`;
