/**
 * Area 07 Kreditoren und Zahlungen (D237): the DDL the benchmark rows add to A17 and A18, kept in its own
 * module (the module-owned DDL pattern), concatenated onto `SCHEMA_SQL` and widened onto older files by
 * `KREDITOREN_ADDITIVE_COLUMNS`. DDL only; schema generation 30 carries the one data step (the U3 pin of
 * `vendors.iban_change_confirm` for books that exist when they migrate).
 *
 * vendor_bill (none of these is an accounting column, so none is in `vendor_bill_no_accounting_update`):
 *  - `payment_reference_kind`, `payment_reference`: the QR-bill's own reference (QRR or SCOR) as the capture
 *    read it, or as a person corrected it (kr-use-capture-ref, kr-use-ref-edit). NULL on a bill written before:
 *    A18 then classifies `vendor_reference` as it always did.
 *  - `payment_message`: the QR-bill's message, sent as `Strd/AddtlRmtInf` beside a structured reference.
 *  - `hold_reason`, `held_by`, `held_at`: a Zahlungssperre on the bill (kr-pay-hold-bill).
 *  - `title`, `note`, `owner_actor`: the head fields kr-head-note and kr-head-owner.
 *
 * creditor_bank_profile:
 *  - `pending_iban`, `pending_is_qr_iban`, `pending_by`, `pending_at`, `pending_source`: an IBAN change that
 *    waits for a person (kr-ven-iban-approve, kr-use-capture-iban). The paying IBAN stays `iban` until then.
 *  - `confirmed`: 0 for a new supplier's first IBAN under `vendors.new_iban_confirm` (kr-ven-new-confirm).
 *  - `direct_debit`: the supplier collects by LSV+ or CH-DD, so its bills stay out of a run (kr-pay-direct-debit).
 *  - `payment_hold_reason`: a Zahlungssperre on the supplier (kr-pay-hold-vendor).
 *
 * vendor_bill_correction: a correction of a POSTED bill without a storno (kr-use-reclass, kr-use-vat-correct),
 * one row per correction entry, the bill's effective coding being its latest row (`billCorrections.ts`).
 * Append-only: no update, no delete.
 *
 * vendor_credit, vendor_credit_application, vendor_credit_refund (A49, kr-cr-credit, kr-cr-apply, kr-cr-refund): a
 * supplier credit note, its set-offs against bills and its refunds (`vendorCredit.ts`). The credit's accounting
 * columns freeze once posted; applications and refunds are append-only.
 *
 * supplier_prepayment, supplier_prepayment_application, supplier_prepayment_refund (A47, kr-cr-prepay): an
 * Anzahlung to a supplier on 1190, its set-offs against bills (each its own Dr 2000 / Cr 1190 entry) and its refunds
 * (`supplierPrepayment.ts`). Append-only; a set-off or refund whose entry is reversed stops counting.
 *
 * creditor_bank_profile_change: every IBAN write, before and after, who and when (kr-ven-iban-history).
 * Append-only: no update, no delete.
 *
 * payment_batch: `requested_execution_date` (the date asked for when a weekend or holiday moved it,
 * kr-pay-exec-date) and `debit_conversion_confirmed` (a EUR run from a CHF account, kr-pay-debit-ccy).
 * payment_batch_item: `message` (the AddtlRmtInf snapshot), `open_minor_at_batch` (the bill's open amount
 * when the item was written, so a partial item is visible as one, kr-pay-partial).
 */

export const KREDITOREN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creditor_bank_profile_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  contact_id    TEXT NOT NULL REFERENCES contact(id),
  old_iban      TEXT,
  new_iban      TEXT,
  -- applied: the paying IBAN changed. proposed: it waits for a person. confirmed: a person released a
  -- proposal. rejected: a person turned it down. created: the first IBAN of a supplier.
  outcome       TEXT NOT NULL CHECK (outcome IN ('created','applied','proposed','confirmed','rejected')),
  -- person: typed by a person. agent: a governed seat. capture: read off a QR-bill.
  source        TEXT NOT NULL CHECK (source IN ('person','agent','capture')),
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS creditor_bank_profile_change_by_vendor
ON creditor_bank_profile_change (workspace_id, contact_id, at);

CREATE TRIGGER IF NOT EXISTS creditor_bank_profile_change_no_update
BEFORE UPDATE ON creditor_bank_profile_change
BEGIN
  SELECT RAISE(ABORT, 'creditor_bank_profile_change_immutable');
END;

CREATE TRIGGER IF NOT EXISTS creditor_bank_profile_change_no_delete
BEFORE DELETE ON creditor_bank_profile_change
BEGIN
  SELECT RAISE(ABORT, 'creditor_bank_profile_change_immutable');
END;

CREATE TABLE IF NOT EXISTS vendor_bill_correction (
  id                      TEXT PRIMARY KEY,
  workspace_id            TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id          TEXT NOT NULL REFERENCES vendor_bill(id),
  kind                    TEXT NOT NULL CHECK (kind IN ('reclass','vat')),
  entry_id                TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  old_expense_account_id  TEXT NOT NULL,
  new_expense_account_id  TEXT NOT NULL,
  old_cost_center_id      TEXT,
  new_cost_center_id      TEXT,
  old_tax_code            TEXT,
  new_tax_code            TEXT,
  new_net_minor           INTEGER NOT NULL,
  new_tax_minor           INTEGER NOT NULL,
  new_base_net_minor      INTEGER,
  new_base_tax_minor      INTEGER,
  reason                  TEXT,
  actor                   TEXT NOT NULL,
  at                      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_bill_correction_by_bill
ON vendor_bill_correction (workspace_id, vendor_bill_id, at);

CREATE TRIGGER IF NOT EXISTS vendor_bill_correction_no_update
BEFORE UPDATE ON vendor_bill_correction
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_correction_immutable');
END;

CREATE TABLE IF NOT EXISTS vendor_credit (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  contact_id          TEXT NOT NULL REFERENCES contact(id),
  credit_date         TEXT NOT NULL,
  vendor_reference    TEXT,
  corrects_bill_id    TEXT REFERENCES vendor_bill(id),
  currency            TEXT NOT NULL,
  net_minor           INTEGER NOT NULL,
  tax_code            TEXT,
  tax_amount_minor    INTEGER NOT NULL,
  gross_minor         INTEGER NOT NULL CHECK (gross_minor > 0),
  expense_account_id  TEXT NOT NULL REFERENCES account(id),
  text                TEXT,
  status              TEXT NOT NULL CHECK (status IN ('draft','posted','void')),
  entry_id            TEXT REFERENCES journal_entry(id),
  reversal_entry_id   TEXT REFERENCES journal_entry(id),
  void_date           TEXT,
  void_reason         TEXT,
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  posted_at           TEXT
);

CREATE INDEX IF NOT EXISTS vendor_credit_by_vendor ON vendor_credit (workspace_id, contact_id, credit_date);

CREATE TRIGGER IF NOT EXISTS vendor_credit_no_accounting_update
BEFORE UPDATE ON vendor_credit
WHEN OLD.status <> 'draft'
 AND (OLD.workspace_id <> NEW.workspace_id OR OLD.contact_id <> NEW.contact_id OR OLD.credit_date <> NEW.credit_date
   OR OLD.currency <> NEW.currency OR OLD.net_minor <> NEW.net_minor OR IFNULL(OLD.tax_code, '') <> IFNULL(NEW.tax_code, '')
   OR OLD.tax_amount_minor <> NEW.tax_amount_minor OR OLD.gross_minor <> NEW.gross_minor
   OR OLD.expense_account_id <> NEW.expense_account_id OR IFNULL(OLD.entry_id, '') <> IFNULL(NEW.entry_id, '')
   OR (OLD.status = 'void' AND NEW.status <> 'void'))
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_no_delete
BEFORE DELETE ON vendor_credit
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_no_delete');
END;

CREATE TABLE IF NOT EXISTS vendor_credit_application (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  credit_id         TEXT NOT NULL REFERENCES vendor_credit(id),
  vendor_bill_id    TEXT NOT NULL REFERENCES vendor_bill(id),
  amount_minor      INTEGER NOT NULL CHECK (amount_minor > 0),
  application_date  TEXT NOT NULL,
  actor             TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_credit_application_by_bill ON vendor_credit_application (workspace_id, vendor_bill_id);
CREATE INDEX IF NOT EXISTS vendor_credit_application_by_credit ON vendor_credit_application (workspace_id, credit_id);

CREATE TRIGGER IF NOT EXISTS vendor_credit_application_no_update
BEFORE UPDATE ON vendor_credit_application
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_application_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_application_no_delete
BEFORE DELETE ON vendor_credit_application
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_application_immutable');
END;

CREATE TABLE IF NOT EXISTS vendor_credit_refund (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  credit_id     TEXT NOT NULL REFERENCES vendor_credit(id),
  amount_minor  INTEGER NOT NULL CHECK (amount_minor > 0),
  refund_date   TEXT NOT NULL,
  entry_id      TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  actor         TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS vendor_credit_refund_no_update
BEFORE UPDATE ON vendor_credit_refund
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_refund_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_refund_no_delete
BEFORE DELETE ON vendor_credit_refund
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_refund_immutable');
END;

CREATE TABLE IF NOT EXISTS supplier_prepayment (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  contact_id             TEXT NOT NULL REFERENCES contact(id),
  prepayment_date        TEXT NOT NULL,
  amount_minor           INTEGER NOT NULL CHECK (amount_minor > 0),
  currency               TEXT NOT NULL,
  prepayment_account_id  TEXT NOT NULL REFERENCES account(id),
  bank_account_id        TEXT NOT NULL REFERENCES account(id),
  purchase_order_id      TEXT,
  text                   TEXT,
  status                 TEXT NOT NULL CHECK (status IN ('posted','void')),
  entry_id               TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  reversal_entry_id      TEXT REFERENCES journal_entry(id),
  void_date              TEXT,
  created_by             TEXT NOT NULL,
  created_at             TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS supplier_prepayment_by_vendor ON supplier_prepayment (workspace_id, contact_id, prepayment_date);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_frozen
BEFORE UPDATE ON supplier_prepayment
WHEN OLD.workspace_id <> NEW.workspace_id OR OLD.contact_id <> NEW.contact_id OR OLD.amount_minor <> NEW.amount_minor
  OR OLD.prepayment_date <> NEW.prepayment_date OR OLD.entry_id <> NEW.entry_id OR OLD.prepayment_account_id <> NEW.prepayment_account_id
  OR (OLD.status = 'void' AND NEW.status <> 'void')
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_no_delete
BEFORE DELETE ON supplier_prepayment
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_immutable');
END;

CREATE TABLE IF NOT EXISTS supplier_prepayment_application (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  prepayment_id     TEXT NOT NULL REFERENCES supplier_prepayment(id),
  vendor_bill_id    TEXT NOT NULL REFERENCES vendor_bill(id),
  amount_minor      INTEGER NOT NULL CHECK (amount_minor > 0),
  application_date  TEXT NOT NULL,
  entry_id          TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  actor             TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS supplier_prepayment_application_by_bill ON supplier_prepayment_application (workspace_id, vendor_bill_id);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_application_no_update
BEFORE UPDATE ON supplier_prepayment_application
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_application_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_application_no_delete
BEFORE DELETE ON supplier_prepayment_application
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_application_immutable');
END;

CREATE TABLE IF NOT EXISTS supplier_prepayment_refund (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  prepayment_id  TEXT NOT NULL REFERENCES supplier_prepayment(id),
  amount_minor   INTEGER NOT NULL CHECK (amount_minor > 0),
  refund_date    TEXT NOT NULL,
  entry_id       TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_refund_no_update
BEFORE UPDATE ON supplier_prepayment_refund
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_refund_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_refund_no_delete
BEFORE DELETE ON supplier_prepayment_refund
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_refund_immutable');
END;

CREATE TABLE IF NOT EXISTS payment_status_report (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  batch_id         TEXT NOT NULL REFERENCES payment_batch(id),
  -- The report's own MsgId (or, without one, its run and statuses): the same report read twice is refused.
  report_ref       TEXT NOT NULL,
  original_msg_id  TEXT NOT NULL,
  group_status     TEXT,
  statuses_json    TEXT NOT NULL,
  actions_json     TEXT NOT NULL,
  actor            TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (workspace_id, report_ref)
);

CREATE TRIGGER IF NOT EXISTS payment_status_report_no_update
BEFORE UPDATE ON payment_status_report
BEGIN
  SELECT RAISE(ABORT, 'payment_status_report_immutable');
END;

CREATE TRIGGER IF NOT EXISTS payment_status_report_no_delete
BEFORE DELETE ON payment_status_report
BEGIN
  SELECT RAISE(ABORT, 'payment_status_report_immutable');
END;

CREATE TABLE IF NOT EXISTS bill_series (
  id                      TEXT PRIMARY KEY,
  workspace_id            TEXT NOT NULL REFERENCES workspace(id),
  contact_id              TEXT NOT NULL REFERENCES contact(id),
  title                   TEXT NOT NULL,
  amount_minor            INTEGER NOT NULL CHECK (amount_minor > 0),
  currency                TEXT NOT NULL,
  tax_code                TEXT NOT NULL,
  expense_account_id      TEXT NOT NULL REFERENCES account(id),
  cost_center_id          TEXT,
  cadence                 TEXT NOT NULL CHECK (cadence IN ('monthly','quarterly','yearly')),
  day_of_month            INTEGER NOT NULL CHECK (day_of_month BETWEEN 1 AND 28),
  due_days                INTEGER NOT NULL,
  start_date              TEXT NOT NULL,
  end_date                TEXT,
  payment_reference_kind  TEXT,
  payment_reference       TEXT,
  status                  TEXT NOT NULL CHECK (status IN ('active','paused','ended')),
  paused_from             TEXT,
  resumed_on              TEXT,
  created_by              TEXT NOT NULL,
  created_at              TEXT NOT NULL
);

-- One row per period of a series, written once: the floor that keeps a period from being billed twice.
CREATE TABLE IF NOT EXISTS bill_series_period (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  series_id       TEXT NOT NULL REFERENCES bill_series(id),
  period          TEXT NOT NULL,
  outcome         TEXT NOT NULL CHECK (outcome IN ('drafted','posted','skipped')),
  vendor_bill_id  TEXT REFERENCES vendor_bill(id),
  actor           TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (workspace_id, series_id, period)
);

CREATE TRIGGER IF NOT EXISTS bill_series_period_no_update
BEFORE UPDATE ON bill_series_period
BEGIN
  SELECT RAISE(ABORT, 'bill_series_period_immutable');
END;

CREATE TRIGGER IF NOT EXISTS bill_series_period_no_delete
BEFORE DELETE ON bill_series_period
BEGIN
  SELECT RAISE(ABORT, 'bill_series_period_immutable');
END;

CREATE TABLE IF NOT EXISTS vendor_bill_line (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id    TEXT NOT NULL REFERENCES vendor_bill(id),
  position          INTEGER NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('normal','discount')),
  text              TEXT,
  quantity          REAL,
  unit_price_minor  INTEGER,
  amount_minor      INTEGER NOT NULL CHECK (amount_minor > 0),
  tax_code          TEXT NOT NULL,
  account_id        TEXT NOT NULL REFERENCES account(id),
  cost_center_id    TEXT,
  project_id        TEXT,
  item_id           TEXT,
  net_minor         INTEGER NOT NULL,
  tax_minor         INTEGER NOT NULL,
  gross_minor       INTEGER NOT NULL,
  -- A45 US-A45.3: area 06 Einkauf's match, stored through link_bill_line (not an accounting column).
  po_line_id        TEXT,
  receipt_line_id   TEXT,
  -- A45 US-A45.5: the line's split over cost centres (JSON), priced part by part.
  splits_json       TEXT,
  created_at        TEXT NOT NULL,
  UNIQUE (workspace_id, vendor_bill_id, position)
);

CREATE INDEX IF NOT EXISTS vendor_bill_line_by_bill ON vendor_bill_line (workspace_id, vendor_bill_id);

-- A posted bill's lines are frozen like its head; only Einkauf's match links may move.
CREATE TRIGGER IF NOT EXISTS vendor_bill_line_frozen
BEFORE UPDATE ON vendor_bill_line
WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft'
 AND (OLD.amount_minor <> NEW.amount_minor OR OLD.tax_code <> NEW.tax_code OR OLD.account_id <> NEW.account_id
   OR OLD.net_minor <> NEW.net_minor OR OLD.tax_minor <> NEW.tax_minor OR OLD.gross_minor <> NEW.gross_minor
   OR OLD.kind <> NEW.kind OR OLD.vendor_bill_id <> NEW.vendor_bill_id OR IFNULL(OLD.cost_center_id, '') <> IFNULL(NEW.cost_center_id, ''))
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_line_posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_bill_line_no_delete_posted
BEFORE DELETE ON vendor_bill_line
WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_line_posted_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_bill_correction_no_delete
BEFORE DELETE ON vendor_bill_correction
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_correction_immutable');
END;

-- D237 / A45 US-A45.6 (kr-line-retention): the Garantierückbehalt a bill withholds, set on the draft and frozen
-- once the bill leaves draft (the posting credited it to the retention account).
CREATE TABLE IF NOT EXISTS bill_retention (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id TEXT NOT NULL REFERENCES vendor_bill(id),
  amount_minor   INTEGER NOT NULL CHECK (amount_minor > 0),
  rate_bp        INTEGER,
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  UNIQUE (workspace_id, vendor_bill_id)
);

CREATE TRIGGER IF NOT EXISTS bill_retention_frozen
BEFORE UPDATE ON bill_retention
WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'bill_retention_frozen');
END;

CREATE TRIGGER IF NOT EXISTS bill_retention_no_delete_posted
BEFORE DELETE ON bill_retention
WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'bill_retention_frozen');
END;

-- A release: the retention moved to 2000 as its own posted bill (the open item A18 pays). Append-only; a voided
-- release bill frees the retention for a new release.
CREATE TABLE IF NOT EXISTS bill_retention_release (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  source_bill_id  TEXT NOT NULL REFERENCES vendor_bill(id),
  release_bill_id TEXT NOT NULL UNIQUE REFERENCES vendor_bill(id),
  amount_minor    INTEGER NOT NULL CHECK (amount_minor > 0),
  actor           TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS bill_retention_release_by_source ON bill_retention_release (workspace_id, source_bill_id);

CREATE TRIGGER IF NOT EXISTS bill_retention_release_no_update
BEFORE UPDATE ON bill_retention_release
BEGIN
  SELECT RAISE(ABORT, 'bill_retention_release_immutable');
END;

CREATE TRIGGER IF NOT EXISTS bill_retention_release_no_delete
BEFORE DELETE ON bill_retention_release
BEGIN
  SELECT RAISE(ABORT, 'bill_retention_release_immutable');
END;
`;

export const KREDITOREN_ADDITIVE_COLUMNS: ReadonlyArray<{ table: string; column: string; ddl: string }> = [
  { table: 'vendor_bill', column: 'payment_reference_kind', ddl: 'payment_reference_kind TEXT' },
  { table: 'vendor_bill', column: 'payment_reference', ddl: 'payment_reference TEXT' },
  { table: 'vendor_bill', column: 'payment_message', ddl: 'payment_message TEXT' },
  { table: 'vendor_bill', column: 'hold_reason', ddl: 'hold_reason TEXT' },
  { table: 'vendor_bill', column: 'held_by', ddl: 'held_by TEXT' },
  { table: 'vendor_bill', column: 'held_at', ddl: 'held_at TEXT' },
  { table: 'vendor_bill', column: 'title', ddl: 'title TEXT' },
  { table: 'vendor_bill', column: 'note', ddl: 'note TEXT' },
  { table: 'vendor_bill', column: 'owner_actor', ddl: 'owner_actor TEXT' },
  // kr-appr-threshold, kr-appr-reject: the approval by a second person, and a send-back with its reason.
  { table: 'vendor_bill', column: 'received_date', ddl: 'received_date TEXT' },
  { table: 'vendor_bill', column: 'approved_by', ddl: 'approved_by TEXT' },
  { table: 'vendor_bill', column: 'approved_at', ddl: 'approved_at TEXT' },
  { table: 'vendor_bill', column: 'rejected_reason', ddl: 'rejected_reason TEXT' },
  { table: 'vendor_bill', column: 'rejected_by', ddl: 'rejected_by TEXT' },
  { table: 'vendor_bill', column: 'rejected_at', ddl: 'rejected_at TEXT' },
  { table: 'creditor_bank_profile', column: 'pending_iban', ddl: 'pending_iban TEXT' },
  { table: 'creditor_bank_profile', column: 'pending_is_qr_iban', ddl: 'pending_is_qr_iban INTEGER' },
  { table: 'creditor_bank_profile', column: 'pending_by', ddl: 'pending_by TEXT' },
  { table: 'creditor_bank_profile', column: 'pending_at', ddl: 'pending_at TEXT' },
  { table: 'creditor_bank_profile', column: 'pending_source', ddl: 'pending_source TEXT' },
  { table: 'creditor_bank_profile', column: 'confirmed', ddl: 'confirmed INTEGER NOT NULL DEFAULT 1' },
  { table: 'creditor_bank_profile', column: 'direct_debit', ddl: 'direct_debit INTEGER NOT NULL DEFAULT 0' },
  { table: 'creditor_bank_profile', column: 'payment_hold_reason', ddl: 'payment_hold_reason TEXT' },
  { table: 'payment_batch', column: 'requested_execution_date', ddl: 'requested_execution_date TEXT' },
  { table: 'payment_batch', column: 'debit_conversion_confirmed', ddl: 'debit_conversion_confirmed INTEGER NOT NULL DEFAULT 0' },
  { table: 'payment_batch_item', column: 'message', ddl: 'message TEXT' },
  { table: 'payment_batch_item', column: 'open_minor_at_batch', ddl: 'open_minor_at_batch INTEGER' },
  // kr-ch-address, kr-pay-batch-booking, kr-pay-charges: frozen file options, NULL renders as before D237.
  { table: 'payment_batch_item', column: 'creditor_address', ddl: 'creditor_address TEXT' },
  { table: 'payment_batch', column: 'batch_booking', ddl: 'batch_booking INTEGER' },
  // kr-appr-release: who released a run above the threshold, and when.
  { table: 'payment_batch', column: 'released_by', ddl: 'released_by TEXT' },
  { table: 'payment_batch', column: 'released_at', ddl: 'released_at TEXT' },
  { table: 'payment_batch', column: 'charge_bearer', ddl: 'charge_bearer TEXT' },
  // A48 (kr-pay-skonto): the net Skonto an item's payment takes (the file pays amount_minor, already reduced).
  { table: 'payment_batch_item', column: 'skonto_minor', ddl: 'skonto_minor INTEGER NOT NULL DEFAULT 0' },
  { table: 'payment_batch_item', column: 'skonto_reason', ddl: 'skonto_reason TEXT' },
  // kr-pay-date-per-bill: the item's own execution date (null: the run's).
  { table: 'payment_batch_item', column: 'execution_date', ddl: 'execution_date TEXT' },
];
