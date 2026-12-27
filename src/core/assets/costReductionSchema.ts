/**
 * US-H02.13 to US-H02.15: what a later refund of the supplier did to an asset, beside its `asset_transaction` rows.
 * Append-only. The `*_before` columns are the terms the asset had, so the undo gives back exactly those.
 */
export const COST_REDUCTION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS asset_cost_reduction (
  -- The register row of the refund (type cost_reduction), and of the depreciation it took back, when any.
  transaction_id             TEXT PRIMARY KEY REFERENCES asset_transaction(id),
  correction_transaction_id  TEXT REFERENCES asset_transaction(id),
  workspace_id               TEXT NOT NULL REFERENCES workspace(id),
  asset_id                   TEXT NOT NULL REFERENCES asset(id),
  -- The cost event the refund belongs to: the purchase, the opening, the split the asset came out of, or an addition.
  refund_of_transaction_id   TEXT NOT NULL REFERENCES asset_transaction(id),
  -- The supplier credit note whose own entry is the refund, or NULL when TILL booked it.
  vendor_credit_id           TEXT,
  -- spread | at_once | same (both give the same, so nobody was asked).
  treatment                  TEXT NOT NULL,
  -- What assets.refund_depreciation said on that day; it differs from treatment where one case was decided otherwise.
  setting                    TEXT NOT NULL,
  refund_rappen              INTEGER NOT NULL,
  corrected_rappen           INTEGER NOT NULL,
  input_tax_rappen           INTEGER NOT NULL,
  -- JSON, the latest first: what the refund means at each split behind the asset, [{cost, accumulated}] in Rappen. The
  -- months behind the halves of a split are counted on the day of the split (splitHistory.ts). [] when nothing was taken back.
  at_splits                  TEXT NOT NULL,
  life_from_before           TEXT,
  units_corrected_before     INTEGER,
  start_date_before          TEXT,
  year_shift_year_before     TEXT,
  year_shift_rappen_before   INTEGER,
  input_tax_before           INTEGER,
  -- How many method changes the asset had: a later one means its terms are no longer the ones this row changed.
  method_changes             INTEGER NOT NULL,
  reason                     TEXT,
  created_at                 TEXT NOT NULL,
  created_by                 TEXT
);
CREATE INDEX IF NOT EXISTS asset_cost_reduction_asset ON asset_cost_reduction (workspace_id, asset_id);
CREATE TRIGGER IF NOT EXISTS asset_cost_reduction_no_update BEFORE UPDATE ON asset_cost_reduction
BEGIN SELECT RAISE(ABORT, 'asset_cost_reduction_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_cost_reduction_no_delete BEFORE DELETE ON asset_cost_reduction
BEGIN SELECT RAISE(ABORT, 'asset_cost_reduction_immutable'); END;
`;
