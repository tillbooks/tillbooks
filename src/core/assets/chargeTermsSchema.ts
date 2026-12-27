/**
 * US-H02.14: how each posted depreciation charge was worked out, one row per `depreciation` row of the register. Written
 * once, by the posting of the run (`chargeTerms.ts`), or for a charge from before generation 57 by the step to it.
 */
export const CHARGE_TERMS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS asset_charge_terms (
  transaction_id   TEXT PRIMARY KEY REFERENCES asset_transaction(id),
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  asset_id         TEXT NOT NULL REFERENCES asset(id),
  method           TEXT NOT NULL,
  life_months      INTEGER,
  rate_bp          INTEGER,
  -- The month a life corrected in use counts from: the charge took a share of what was left, not of the base.
  life_from        TEXT,
  units_corrected  INTEGER NOT NULL,
  residual_rappen  INTEGER NOT NULL,
  -- Sofortabschreibung: the first month of this charge that ran on the whole book value, after the share. NULL = none did.
  value_from       TEXT,
  -- JSON {month: Rappen}, the opening value of the year each degressive month was charged on. NULL = on the running book value.
  opening_base     TEXT,
  -- 1 = an older charge whose amount these terms, worked out afterwards, do not give.
  estimated        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS asset_charge_terms_asset ON asset_charge_terms (workspace_id, asset_id);
CREATE TRIGGER IF NOT EXISTS asset_charge_terms_no_update BEFORE UPDATE ON asset_charge_terms
BEGIN SELECT RAISE(ABORT, 'asset_charge_terms_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_charge_terms_no_delete BEFORE DELETE ON asset_charge_terms
BEGIN SELECT RAISE(ABORT, 'asset_charge_terms_immutable'); END;
`;
