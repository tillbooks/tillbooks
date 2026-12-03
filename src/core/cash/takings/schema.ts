/**
 * D243, cluster R: the `takings` slice's tables, concatenated onto `CASH_SCHEMA_SQL` by `../schema.ts`.
 * Plain `CREATE ... IF NOT EXISTS`, every table carries `workspace_id` (§H-TENANT).
 *
 * R03 the Tagesumsatz: `cash_takings` is one posted day (or span) of a Kasse, `cash_takings_line` its gross per
 * VAT code with the net and tax TILL computed, `cash_takings_tender` what paid it (cash, card, TWINT, voucher;
 * a foreign-currency cash tender with its foreign amount and rate, MWSTV Art. 45). R05: `cash_voucher_sale` one
 * sold voucher (its number only: the Gutschein-Register with remaining value is parked).
 *
 * ALL FOUR ARE APPEND-ONLY (money facts): a wrong day is corrected by reversing its entry (`reverse_entry`) and
 * posting a new one; the reports read the entry's status, never an edited row. The triggers make an edit or a
 * delete abort.
 */
export const CASH_TAKINGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cash_takings (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  register_id        TEXT NOT NULL,
  day                TEXT NOT NULL,
  day_to             TEXT NOT NULL,
  entry_id           TEXT NOT NULL REFERENCES journal_entry(id),
  gross_minor        INTEGER NOT NULL,
  net_minor          INTEGER NOT NULL,
  tax_minor          INTEGER NOT NULL,
  text               TEXT,
  span_reason        TEXT,
  z_report_file_id   TEXT,
  fx_rate            TEXT,
  idempotency_key    TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  created_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_takings_one_per_key ON cash_takings (workspace_id, idempotency_key);
CREATE INDEX IF NOT EXISTS cash_takings_by_day ON cash_takings (workspace_id, register_id, day);

CREATE TABLE IF NOT EXISTS cash_takings_line (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  takings_id         TEXT NOT NULL REFERENCES cash_takings(id),
  position           INTEGER NOT NULL,
  tax_code           TEXT,
  rate_bp            INTEGER NOT NULL,
  gross_minor        INTEGER NOT NULL,
  net_minor          INTEGER NOT NULL,
  tax_minor          INTEGER NOT NULL,
  revenue_account_id TEXT NOT NULL REFERENCES account(id)
);
CREATE INDEX IF NOT EXISTS cash_takings_line_by_takings ON cash_takings_line (workspace_id, takings_id);

CREATE TABLE IF NOT EXISTS cash_takings_tender (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  takings_id         TEXT NOT NULL REFERENCES cash_takings(id),
  position           INTEGER NOT NULL,
  tender             TEXT NOT NULL CHECK (tender IN ('cash', 'card', 'twint', 'voucher')),
  amount_minor       INTEGER NOT NULL,
  account_id         TEXT NOT NULL REFERENCES account(id),
  currency           TEXT NOT NULL,
  foreign_minor      INTEGER,
  voucher_number     TEXT
);
CREATE INDEX IF NOT EXISTS cash_takings_tender_by_takings ON cash_takings_tender (workspace_id, takings_id);

CREATE TABLE IF NOT EXISTS cash_voucher_sale (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  register_id        TEXT NOT NULL,
  day                TEXT NOT NULL,
  number             TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('value', 'service')),
  amount_minor       INTEGER NOT NULL,
  tender             TEXT NOT NULL CHECK (tender IN ('cash', 'card', 'twint')),
  tax_code           TEXT,
  tax_minor          INTEGER NOT NULL DEFAULT 0,
  entry_id           TEXT NOT NULL REFERENCES journal_entry(id),
  text               TEXT,
  idempotency_key    TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  created_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_voucher_sale_one_per_key ON cash_voucher_sale (workspace_id, idempotency_key);
CREATE INDEX IF NOT EXISTS cash_voucher_sale_by_number ON cash_voucher_sale (workspace_id, number);

CREATE TRIGGER IF NOT EXISTS cash_takings_no_update BEFORE UPDATE ON cash_takings
  BEGIN SELECT RAISE(ABORT, 'cash_takings is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_takings_no_delete BEFORE DELETE ON cash_takings
  BEGIN SELECT RAISE(ABORT, 'cash_takings is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_takings_line_no_update BEFORE UPDATE ON cash_takings_line
  BEGIN SELECT RAISE(ABORT, 'cash_takings_line is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_takings_line_no_delete BEFORE DELETE ON cash_takings_line
  BEGIN SELECT RAISE(ABORT, 'cash_takings_line is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_takings_tender_no_update BEFORE UPDATE ON cash_takings_tender
  BEGIN SELECT RAISE(ABORT, 'cash_takings_tender is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_takings_tender_no_delete BEFORE DELETE ON cash_takings_tender
  BEGIN SELECT RAISE(ABORT, 'cash_takings_tender is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_voucher_sale_no_update BEFORE UPDATE ON cash_voucher_sale
  BEGIN SELECT RAISE(ABORT, 'cash_voucher_sale is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_voucher_sale_no_delete BEFORE DELETE ON cash_voucher_sale
  BEGIN SELECT RAISE(ABORT, 'cash_voucher_sale is append-only'); END;
`;
