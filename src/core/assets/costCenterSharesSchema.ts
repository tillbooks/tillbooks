/**
 * anlagen-4 (US-H01.27, US-H01.28, US-H04.20): one asset serves several cost centres, each with a share, from a day on.
 * The design: `docs/planning/design/asset-cost-centre-shares-paper.md`.
 *
 * `asset_cost_center_share` is a dated list of facts. A set (all rows of one `set_id`) counts from its `valid_from`
 * until the day before the next set's; of two sets with the same day the later written one counts. Nothing is changed
 * or deleted. A row without a cost centre means «the asset's own cost centre again» (the way out of shares).
 *
 * `asset_depreciation_line_part` holds what a run line charged each cost centre. A line without parts is one part on
 * the line's own `cost_center_id`, as before this table, so no older line needs a row.
 */
export const COST_CENTER_SHARES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS asset_cost_center_share (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  asset_id        TEXT NOT NULL REFERENCES asset(id),
  set_id          TEXT NOT NULL,
  -- The sets of an asset counted from 1 in the order they were written: of two sets with one day the higher counts.
  set_no          INTEGER NOT NULL,
  -- The rows of a set in the order they were given, from 1.
  row_no          INTEGER NOT NULL,
  valid_from      TEXT NOT NULL,
  cost_center_id  TEXT REFERENCES cost_center(id),
  -- Hundredths of a percent; the rows of one set sum to 10000.
  share_bp        INTEGER NOT NULL CHECK (share_bp > 0 AND share_bp <= 10000),
  reason          TEXT,
  created_at      TEXT NOT NULL,
  created_by      TEXT
);
CREATE INDEX IF NOT EXISTS asset_cost_center_share_asset ON asset_cost_center_share (workspace_id, asset_id, valid_from);
-- One number per set and row: two writers can never make the same set twice.
CREATE UNIQUE INDEX IF NOT EXISTS asset_cost_center_share_row ON asset_cost_center_share (workspace_id, asset_id, set_no, row_no);
CREATE TRIGGER IF NOT EXISTS asset_cost_center_share_no_update BEFORE UPDATE ON asset_cost_center_share
BEGIN SELECT RAISE(ABORT, 'asset_cost_center_share_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_cost_center_share_no_delete BEFORE DELETE ON asset_cost_center_share
BEGIN SELECT RAISE(ABORT, 'asset_cost_center_share_immutable'); END;

CREATE TABLE IF NOT EXISTS asset_depreciation_line_part (
  line_id         TEXT NOT NULL REFERENCES asset_depreciation_line(id),
  seq             INTEGER NOT NULL,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  cost_center_id  TEXT,
  amount_rappen   INTEGER NOT NULL CHECK (amount_rappen >= 0),
  PRIMARY KEY (line_id, seq)
);
CREATE INDEX IF NOT EXISTS asset_depreciation_line_part_workspace ON asset_depreciation_line_part (workspace_id, line_id);
CREATE TRIGGER IF NOT EXISTS asset_depreciation_line_part_no_update BEFORE UPDATE ON asset_depreciation_line_part
BEGIN SELECT RAISE(ABORT, 'asset_depreciation_line_part_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_depreciation_line_part_no_delete BEFORE DELETE ON asset_depreciation_line_part
BEGIN SELECT RAISE(ABORT, 'asset_depreciation_line_part_immutable'); END;
`;
