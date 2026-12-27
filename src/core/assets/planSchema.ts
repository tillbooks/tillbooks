/**
 * anlagen-5 (US-H01.29): what the company means to buy. A plan is no asset and no booking: no account, no number of the
 * register, no journal entry. It is changed freely while it is planned and never deleted: it ends as bought (and names
 * the asset) or as dropped. Money is INTEGER Rappen (P2); §H-TENANT on every read.
 */
export const ASSET_PLAN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS asset_plan (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  name                   TEXT NOT NULL,
  category_id            TEXT NOT NULL REFERENCES asset_category(id),
  -- The day the asset is taken into use: its depreciation starts with it.
  planned_on             TEXT NOT NULL,
  -- The day the money goes, NULL for the day above.
  pay_on                 TEXT,
  cost_rappen            INTEGER NOT NULL CHECK (cost_rappen > 0),
  -- The VAT code of the purchase, NULL when the cost is what is paid.
  tax_code               TEXT,
  -- NULL: as the category says.
  useful_life_months     INTEGER,
  residual_value_rappen  INTEGER,
  note                   TEXT,
  status                 TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'bought', 'dropped')),
  asset_id               TEXT REFERENCES asset(id),
  created_at             TEXT NOT NULL,
  created_by             TEXT,
  updated_at             TEXT NOT NULL,
  updated_by             TEXT
);
CREATE INDEX IF NOT EXISTS asset_plan_workspace ON asset_plan (workspace_id, status, planned_on);
`;
