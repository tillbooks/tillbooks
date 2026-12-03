/**
 * D243, cluster R: the `pos` slice's tables (R04, Verkauf am Tresen), concatenated onto `CASH_SCHEMA_SQL` by
 * `../schema.ts`. Plain `CREATE ... IF NOT EXISTS`, every table carries `workspace_id` (§H-TENANT).
 *
 * APPEND-ONLY. A sale, its lines, its tenders and its frozen receipt are money facts and the till roll (OR 958f,
 * GeBüV Art. 3): every table refuses UPDATE and DELETE by trigger, the `src/core/hausbuch/schema.ts` pattern.
 * A refund and a void are NEW `pos_sale` rows that name the sale they refer to; nothing earlier moves. The one
 * row that moves is `pos_receipt_counter`, forward only (its trigger refuses a smaller number), allocated inside
 * the sale's own transaction so a refused sale leaves no gap (ka-rcpt-number).
 */
const appendOnly = (table: string): string => `
CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`;

export const CASH_POS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pos_receipt_counter (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  register_id   TEXT NOT NULL,
  series        TEXT NOT NULL CHECK (series IN ('real', 'training')),
  last_no       INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, register_id, series)
);
CREATE TRIGGER IF NOT EXISTS pos_receipt_counter_forward BEFORE UPDATE ON pos_receipt_counter
WHEN NEW.last_no <= OLD.last_no OR NEW.workspace_id <> OLD.workspace_id OR NEW.register_id <> OLD.register_id OR NEW.series <> OLD.series
BEGIN SELECT RAISE(ABORT, 'pos_receipt_counter only moves forward'); END;
CREATE TRIGGER IF NOT EXISTS pos_receipt_counter_no_delete BEFORE DELETE ON pos_receipt_counter
BEGIN SELECT RAISE(ABORT, 'pos_receipt_counter is append-only'); END;

CREATE TABLE IF NOT EXISTS pos_sale (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  register_id         TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('sale', 'refund', 'void')),
  training            INTEGER NOT NULL DEFAULT 0,
  receipt_no          INTEGER NOT NULL,
  receipt_label       TEXT NOT NULL,
  date                TEXT NOT NULL,
  price_mode          TEXT NOT NULL CHECK (price_mode IN ('gross', 'net')),
  consumption         TEXT,
  contact_id          TEXT,
  buyer_name          TEXT,
  buyer_address       TEXT,
  total_minor         INTEGER NOT NULL,
  tendered_cash_minor INTEGER NOT NULL DEFAULT 0,
  change_minor        INTEGER NOT NULL DEFAULT 0,
  cash_kept_minor     INTEGER NOT NULL DEFAULT 0,
  sale_discount_minor INTEGER NOT NULL DEFAULT 0,
  vat_json            TEXT NOT NULL DEFAULT '[]',
  entry_id            TEXT,
  document_id         TEXT,
  refund_of_sale_id   TEXT,
  void_of_sale_id     TEXT,
  reason              TEXT,
  gwg_json            TEXT,
  warnings_json       TEXT NOT NULL DEFAULT '[]',
  created_at          TEXT NOT NULL,
  created_by          TEXT NOT NULL,
  UNIQUE (workspace_id, register_id, training, receipt_no)
);
CREATE INDEX IF NOT EXISTS pos_sale_by_day ON pos_sale (workspace_id, register_id, date, training);
CREATE INDEX IF NOT EXISTS pos_sale_by_ref ON pos_sale (workspace_id, refund_of_sale_id);
CREATE UNIQUE INDEX IF NOT EXISTS pos_sale_one_void ON pos_sale (workspace_id, void_of_sale_id) WHERE void_of_sale_id IS NOT NULL;
${appendOnly('pos_sale')}

CREATE TABLE IF NOT EXISTS pos_sale_line (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  sale_id             TEXT NOT NULL REFERENCES pos_sale(id),
  position            INTEGER NOT NULL,
  item_id             TEXT,
  description         TEXT NOT NULL,
  quantity_milli      INTEGER NOT NULL,
  unit_price_minor    INTEGER NOT NULL,
  line_discount_minor INTEGER NOT NULL DEFAULT 0,
  sale_discount_minor INTEGER NOT NULL DEFAULT 0,
  amount_minor        INTEGER NOT NULL,
  tax_code            TEXT,
  rate_bp             INTEGER,
  revenue_account_id  TEXT NOT NULL,
  refund_of_line_id   TEXT,
  stock_movement_key  TEXT
);
CREATE INDEX IF NOT EXISTS pos_sale_line_by_sale ON pos_sale_line (workspace_id, sale_id, position);
CREATE INDEX IF NOT EXISTS pos_sale_line_by_ref ON pos_sale_line (workspace_id, refund_of_line_id);
${appendOnly('pos_sale_line')}

CREATE TABLE IF NOT EXISTS pos_sale_tender (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  sale_id       TEXT NOT NULL REFERENCES pos_sale(id),
  position      INTEGER NOT NULL,
  tender        TEXT NOT NULL CHECK (tender IN ('cash', 'card', 'twint', 'voucher')),
  amount_minor  INTEGER NOT NULL,
  account_id    TEXT NOT NULL,
  voucher_no    TEXT
);
CREATE INDEX IF NOT EXISTS pos_sale_tender_by_sale ON pos_sale_tender (workspace_id, sale_id, position);
${appendOnly('pos_sale_tender')}

CREATE TABLE IF NOT EXISTS pos_receipt (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  kind          TEXT NOT NULL CHECK (kind IN ('sale', 'copy', 'payment')),
  sale_id       TEXT,
  payment_id    TEXT,
  copy_of_id    TEXT,
  text          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pos_receipt_by_sale ON pos_receipt (workspace_id, sale_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS pos_receipt_one_per_payment ON pos_receipt (workspace_id, payment_id) WHERE kind = 'payment';
${appendOnly('pos_receipt')}

CREATE TABLE IF NOT EXISTS pos_fiscal_signature (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  sale_id            TEXT NOT NULL,
  fiscal_receipt_id  TEXT NOT NULL,
  signature          TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  UNIQUE (workspace_id, sale_id)
);
${appendOnly('pos_fiscal_signature')}

CREATE TABLE IF NOT EXISTS pos_receipt_email (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  sale_id       TEXT NOT NULL,
  recipient     TEXT NOT NULL,
  outcome       TEXT NOT NULL,
  reason        TEXT,
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL
);
${appendOnly('pos_receipt_email')}
`;
