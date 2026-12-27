/**
 * D241 (area 11 Anlagen, the owner's scope picks of 24.11.2026): the additive columns and the one new
 * table the picked rows need. Every column is nullable with a NULL default, which is all ALTER TABLE ADD
 * COLUMN supports and exactly what "additive" means: an asset, category, run or line written before D241
 * reads each as NULL, and every reader treats NULL as the pre-D241 behaviour. So `SCHEMA_GENERATION`
 * does not move. The columns are declared here only (not in the H00/H01/H04 CREATE strings), because
 * `ensureColumns` runs on every open, a fresh file included, so one list is the single source of truth.
 *
 * Money stays INTEGER Rappen (P2). §H-TENANT rides the row each column sits on.
 */

export const ASSETS_D241_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // an-cat-rate: the category's degressive rate (basis points p.a. on the book value), inherited by its
  // assets at create, so a degressive asset never stores NULL by accident (an-meth-declining-rate).
  { table: 'asset_category', column: 'declining_rate_bp', ddl: 'declining_rate_bp INTEGER' },
  // an-cat-property-kind: movable | immovable, for the MWSTG 31/32 Zeitwert (1/5 or 1/20 per year).
  { table: 'asset_category', column: 'vat_property_kind', ddl: 'vat_property_kind TEXT' },
  // an-ch-saldo: the Saldosteuersatz (bp) of the activity the category's assets served; a sale in a
  // Saldo book takes this rate, not the book's main rate.
  { table: 'asset_category', column: 'saldo_rate_bp', ddl: 'saldo_rate_bp INTEGER' },
  // an-cat-seed / an-ch-tax-allowable: the ESTV Merkblatt A 1995 class and its normal degressive rate
  // (bp on the book value; the linear rate is half). The tax-allowable report reads it as the maximum.
  { table: 'asset_category', column: 'estv_class', ddl: 'estv_class TEXT' },
  { table: 'asset_category', column: 'tax_max_rate_bp', ddl: 'tax_max_rate_bp INTEGER' },

  // an-stamm-in-service: the depreciation start, separate from the purchase date. NULL = the purchase date.
  { table: 'asset', column: 'depreciation_start_date', ddl: 'depreciation_start_date TEXT' },
  // an-stamm-fx: the purchase in its own currency beside the CHF cost (informative, never posts).
  { table: 'asset', column: 'purchase_currency', ddl: 'purchase_currency TEXT' },
  { table: 'asset', column: 'purchase_amount_minor', ddl: 'purchase_amount_minor INTEGER' },
  { table: 'asset', column: 'purchase_fx_rate', ddl: 'purchase_fx_rate TEXT' },
  // an-stamm-cost-center: the asset's own cost centre; NULL = the category default (today's behaviour).
  { table: 'asset', column: 'cost_center_id', ddl: 'cost_center_id TEXT' },
  // an-stamm-supplier: the supplier and the purchase document (a bill, a file).
  { table: 'asset', column: 'supplier_contact_id', ddl: 'supplier_contact_id TEXT' },
  { table: 'asset', column: 'purchase_document_type', ddl: 'purchase_document_type TEXT' },
  { table: 'asset', column: 'purchase_document_id', ddl: 'purchase_document_id TEXT' },
  // assets-3: what a units-of-production asset is counted in (m², km, hours); shown beside the field, books nothing.
  { table: 'asset', column: 'unit_name', ddl: 'unit_name TEXT' },
  // an-stamm-insurance: the value the insurance list reports.
  { table: 'asset', column: 'insurance_value_rappen', ddl: 'insurance_value_rappen INTEGER' },
  // an-ch-vat-zeitwert / an-acq-vat: the input tax claimed on the purchase, and the property kind.
  { table: 'asset', column: 'input_tax_rappen', ddl: 'input_tax_rappen INTEGER' },
  { table: 'asset', column: 'vat_property_kind', ddl: 'vat_property_kind TEXT' },
  // an-ch-private-use: the monthly private share in bp of the purchase price (90 = 0.9 %).
  { table: 'asset', column: 'private_share_bp', ddl: 'private_share_bp INTEGER' },
  // an-ch-leasing: owned (NULL) or leased; a leased asset is listed, never capitalised.
  { table: 'asset', column: 'ownership', ddl: 'ownership TEXT' },
  { table: 'asset', column: 'lease_remaining_rappen', ddl: 'lease_remaining_rappen INTEGER' },
  { table: 'asset', column: 'lease_end_date', ddl: 'lease_end_date TEXT' },
  // an-ch-anhang: OR 959c Abs. 2 Ziff. 9 (pledged, retention of title), 0/1, NULL = no.
  { table: 'asset', column: 'pledged', ddl: 'pledged INTEGER' },
  { table: 'asset', column: 'retention_of_title', ddl: 'retention_of_title INTEGER' },
  // an-ch-ersatz: the sold asset whose stille Reserven this replacement took over.
  { table: 'asset', column: 'replacement_of_asset_id', ddl: 'replacement_of_asset_id TEXT' },

  // an-meth-change (termsBasis.ts): what is behind an asset whose terms are corrected in use. The units made that no run
  // line of its own carries, and the purchase date an opening balance re-dated; stored facts, NULL = none.
  { table: 'asset', column: 'units_made_before', ddl: 'units_made_before INTEGER' },
  { table: 'asset', column: 'life_started_on', ddl: 'life_started_on TEXT' },
  // 1 once the total units were corrected in use: the rest then spreads over the units left. NULL = as before.
  { table: 'asset', column: 'units_corrected', ddl: 'units_corrected INTEGER' },
  // The month (YYYY-MM) the life counts from, fixed by the first correction in use: the rest of a linear asset then
  // spreads over the months left of its life. NULL = never corrected, and the charge reads as before.
  { table: 'asset', column: 'life_from', ddl: 'life_from TEXT' },
  // The first month the asset is charged again, when a change leaves out earlier months that charged nothing.
  { table: 'asset', column: 'charge_from', ddl: 'charge_from TEXT' },
  // US-H02.14: what a later refund took back of the charges of this business year. The opening value a degressive year is
  // charged on counts those charges back in, so it counts this out. NULL = no such refund.
  { table: 'asset', column: 'year_shift_year', ddl: 'year_shift_year TEXT' },
  { table: 'asset', column: 'year_shift_rappen', ddl: 'year_shift_rappen INTEGER' },

  // an-run-yearly / an-ch-nachholung: the months a run and each of its lines cover. NULL on a pre-D241
  // row reads as the one month the run names.
  { table: 'asset_depreciation_run', column: 'period_start', ddl: 'period_start TEXT' },
  { table: 'asset_depreciation_run', column: 'period_end', ddl: 'period_end TEXT' },
  { table: 'asset_depreciation_line', column: 'from_period', ddl: 'from_period TEXT' },
  { table: 'asset_depreciation_line', column: 'months', ddl: 'months INTEGER' },
  // critic 25.11 P1: what each month of a multi-month line charged, JSON `{"YYYY-MM": rappen}`, so the
  // year a month belongs to is read from the month and not from the run's last month. NULL on an older
  // line, which `lineMonthAmounts` spreads evenly over its months.
  { table: 'asset_depreciation_line', column: 'month_amounts', ddl: 'month_amounts TEXT' },
  // The period inputs a line's amount follows beside `units_produced`: the pro-rata rule of its run and the days a
  // person stated for the period's month. NULL on an older line, whose amount stands as booked.
  { table: 'asset_depreciation_line', column: 'pro_rata', ddl: 'pro_rata TEXT' },
  { table: 'asset_depreciation_line', column: 'days_in_service', ddl: 'days_in_service INTEGER' },
  // The estimated total units before and after a method change; NULL on a change from before they were recorded.
  { table: 'asset_method_change', column: 'old_total_estimated_units', ddl: 'old_total_estimated_units INTEGER' },
  { table: 'asset_method_change', column: 'new_total_estimated_units', ddl: 'new_total_estimated_units INTEGER' },
  // The depreciation start before and after a change that states it for an asset taken over (H03.12).
  { table: 'asset_method_change', column: 'old_depreciation_start_date', ddl: 'old_depreciation_start_date TEXT' },
  { table: 'asset_method_change', column: 'new_depreciation_start_date', ddl: 'new_depreciation_start_date TEXT' },
];

/**
 * an-meth-change: a method or useful-life change from a period on, with its reason. Append-only: a change
 * is a row, never an edit; the asset's own columns carry the current values.
 */
export const ASSETS_D241_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS asset_method_change (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  asset_id              TEXT NOT NULL REFERENCES asset(id),
  effective_period      TEXT NOT NULL,
  old_method            TEXT NOT NULL,
  new_method            TEXT NOT NULL,
  old_useful_life_months INTEGER,
  new_useful_life_months INTEGER,
  old_declining_rate_bp INTEGER,
  new_declining_rate_bp INTEGER,
  reason                TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  created_by            TEXT,
  idempotency_key       TEXT
);
CREATE INDEX IF NOT EXISTS asset_method_change_asset ON asset_method_change (workspace_id, asset_id);
CREATE TRIGGER IF NOT EXISTS asset_method_change_no_update
BEFORE UPDATE ON asset_method_change
BEGIN
  SELECT RAISE(ABORT, 'asset_method_change_immutable');
END;
CREATE TRIGGER IF NOT EXISTS asset_method_change_no_delete
BEFORE DELETE ON asset_method_change
BEGIN
  SELECT RAISE(ABORT, 'asset_method_change_immutable');
END;
-- an-ch-private-use (D241): the private share postings, their lines and their reversals, append-only
-- (src/core/assets/privateShare.ts).

CREATE TABLE IF NOT EXISTS asset_private_share_post (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  period            TEXT NOT NULL,
  date              TEXT NOT NULL,
  journal_entry_id  TEXT NOT NULL,
  total_rappen      INTEGER NOT NULL,
  tax_rappen        INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  created_by        TEXT,
  idempotency_key   TEXT
);
CREATE TABLE IF NOT EXISTS asset_private_share_line (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  post_id           TEXT NOT NULL REFERENCES asset_private_share_post(id),
  asset_id          TEXT NOT NULL REFERENCES asset(id),
  month             TEXT NOT NULL,
  gross_rappen      INTEGER NOT NULL,
  tax_rappen        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS asset_private_share_line_asset ON asset_private_share_line (workspace_id, asset_id, month);
CREATE TABLE IF NOT EXISTS asset_private_share_reversal (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  post_id           TEXT NOT NULL UNIQUE REFERENCES asset_private_share_post(id),
  reversal_entry_id TEXT NOT NULL,
  reason            TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  created_by        TEXT
);
CREATE TRIGGER IF NOT EXISTS asset_private_share_post_no_update BEFORE UPDATE ON asset_private_share_post
BEGIN SELECT RAISE(ABORT, 'asset_private_share_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_private_share_post_no_delete BEFORE DELETE ON asset_private_share_post
BEGIN SELECT RAISE(ABORT, 'asset_private_share_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_private_share_line_no_update BEFORE UPDATE ON asset_private_share_line
BEGIN SELECT RAISE(ABORT, 'asset_private_share_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_private_share_line_no_delete BEFORE DELETE ON asset_private_share_line
BEGIN SELECT RAISE(ABORT, 'asset_private_share_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_private_share_reversal_no_update BEFORE UPDATE ON asset_private_share_reversal
BEGIN SELECT RAISE(ABORT, 'asset_private_share_immutable'); END;
CREATE TRIGGER IF NOT EXISTS asset_private_share_reversal_no_delete BEFORE DELETE ON asset_private_share_reversal
BEGIN SELECT RAISE(ABORT, 'asset_private_share_immutable'); END;
`;
