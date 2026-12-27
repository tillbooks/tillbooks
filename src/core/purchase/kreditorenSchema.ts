/** By itself, because the step to generation 67 takes it off and puts it back. */
export const VENDOR_BILL_CORRECTION_NO_UPDATE_SQL = `CREATE TRIGGER IF NOT EXISTS vendor_bill_correction_no_update
BEFORE UPDATE ON vendor_bill_correction
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_correction_immutable');
END;
`;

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
 * columns freeze once posted; applications and refunds are append-only. vendor_credit_application_release (US-A49.5)
 * takes one set-off back: one row per application and per key, append-only as well.
 *
 * supplier_prepayment, supplier_prepayment_application, supplier_prepayment_refund (A47, kr-cr-prepay): an
 * Anzahlung to a supplier on 1190, its set-offs against bills (each its own Dr 2000 / Cr 1190 entry) and its refunds
 * (`supplierPrepayment.ts`). Append-only; a set-off or refund whose entry is reversed stops counting.
 * supplier_prepayment_application_release (US-A47.5): who took a set-off back, with which key and entry. Append-only.
 * supplier_prepayment_write_off is the third use, a loss; supplier_prepayment_release says who took a refund or a loss back.
 *
 * creditor_bank_profile_change: every IBAN write, before and after, who and when (kr-ven-iban-history).
 * Append-only: no update, no delete.
 *
 * payment_batch: `requested_execution_date` (the date asked for when a weekend or holiday moved it,
 * kr-pay-exec-date) and `debit_conversion_confirmed` (a EUR run from a CHF account, kr-pay-debit-ccy).
 * payment_batch_item: `message` (the AddtlRmtInf snapshot), `open_minor_at_batch` (the bill's open amount
 * when the item was written, so a partial item is visible as one, kr-pay-partial).
 */

/** The one CREATE of the Anzahlung, for a new book and for the rebuild of an older one (`migrations.ts`). */
export const SUPPLIER_PREPAYMENT_TABLE_SQL = `CREATE TABLE IF NOT EXISTS supplier_prepayment (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  contact_id             TEXT NOT NULL REFERENCES contact(id),
  prepayment_date        TEXT NOT NULL,
  amount_minor           INTEGER NOT NULL CHECK (amount_minor > 0),
  currency               TEXT NOT NULL,
  prepayment_account_id  TEXT NOT NULL REFERENCES account(id),
  -- The account a transfer left; an Anzahlungsrechnung (source_bill_id) is paid like every bill and names none.
  bank_account_id        TEXT REFERENCES account(id),
  source_bill_id         TEXT UNIQUE REFERENCES vendor_bill(id),
  fx_rate                TEXT,
  -- The francs the prepayment account took, where they are not the amount: another currency, or an input VAT beside it.
  base_amount_minor      INTEGER,
  purchase_order_id      TEXT,
  text                   TEXT,
  status                 TEXT NOT NULL CHECK (status IN ('posted','void')),
  entry_id               TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  reversal_entry_id      TEXT REFERENCES journal_entry(id),
  void_date              TEXT,
  created_by             TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  CHECK ((bank_account_id IS NULL) <> (source_bill_id IS NULL))
);
`;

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

${VENDOR_BILL_CORRECTION_NO_UPDATE_SQL}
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

-- D341 (bills-credit): the lines of a credit note that names more than one account or VAT code. Free while it is a draft
-- (the posting prices them again), frozen with it.
CREATE TABLE IF NOT EXISTS vendor_credit_line (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  vendor_credit_id  TEXT NOT NULL REFERENCES vendor_credit(id),
  position          INTEGER NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('normal','discount')),
  text              TEXT,
  amount_minor      INTEGER NOT NULL CHECK (amount_minor > 0),
  tax_code          TEXT NOT NULL,
  tax_stated_minor  INTEGER,
  account_id        TEXT NOT NULL REFERENCES account(id),
  cost_center_id    TEXT REFERENCES cost_center(id),
  net_minor         INTEGER NOT NULL,
  tax_minor         INTEGER NOT NULL,
  gross_minor       INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  UNIQUE (vendor_credit_id, position)
);

CREATE TRIGGER IF NOT EXISTS vendor_credit_line_no_update
BEFORE UPDATE ON vendor_credit_line
WHEN (SELECT status FROM vendor_credit WHERE id = OLD.vendor_credit_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_line_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_line_no_insert
BEFORE INSERT ON vendor_credit_line
WHEN (SELECT status FROM vendor_credit WHERE id = NEW.vendor_credit_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_line_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_line_no_delete
BEFORE DELETE ON vendor_credit_line
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_line_immutable');
END;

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

-- US-A49.5: a set-off taken back. The set-off itself stays as written; this row beside it ends it from release_date on.
CREATE TABLE IF NOT EXISTS vendor_credit_application_release (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  application_id   TEXT NOT NULL REFERENCES vendor_credit_application(id),
  release_date     TEXT NOT NULL,
  reason           TEXT,
  idempotency_key  TEXT NOT NULL,
  actor            TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (workspace_id, application_id),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE TRIGGER IF NOT EXISTS vendor_credit_application_release_no_update
BEFORE UPDATE ON vendor_credit_application_release
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_application_release_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_application_release_no_delete
BEFORE DELETE ON vendor_credit_application_release
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_application_release_immutable');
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

-- US-A49.2, the floor under a credit note: what is set off and not released, plus what was paid back and not reversed, is never
-- more than the credit. The verbs refuse it under the write lock; this holds for any writer that loses that guard. A refund
-- counts while its entry is there and stands, so a restore (entries load last, releases before set-offs) never trips it.
CREATE TRIGGER IF NOT EXISTS vendor_credit_application_within_credit
BEFORE INSERT ON vendor_credit_application
WHEN NOT EXISTS (SELECT 1 FROM vendor_credit_application_release own WHERE own.workspace_id = NEW.workspace_id AND own.application_id = NEW.id)
 AND NEW.amount_minor
   + (SELECT COALESCE(SUM(a.amount_minor), 0) FROM vendor_credit_application a
         WHERE a.workspace_id = NEW.workspace_id AND a.credit_id = NEW.credit_id
           AND NOT EXISTS (SELECT 1 FROM vendor_credit_application_release rel WHERE rel.workspace_id = a.workspace_id AND rel.application_id = a.id))
   + (SELECT COALESCE(SUM(r.amount_minor), 0) FROM vendor_credit_refund r
         JOIN journal_entry e ON e.id = r.entry_id AND e.workspace_id = r.workspace_id
        WHERE r.workspace_id = NEW.workspace_id AND r.credit_id = NEW.credit_id
          AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted'))
   > (SELECT c.gross_minor FROM vendor_credit c WHERE c.id = NEW.credit_id AND c.workspace_id = NEW.workspace_id)
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_used_beyond_its_amount');
END;

CREATE TRIGGER IF NOT EXISTS vendor_credit_refund_within_credit
BEFORE INSERT ON vendor_credit_refund
WHEN EXISTS (SELECT 1 FROM journal_entry e WHERE e.id = NEW.entry_id AND e.workspace_id = NEW.workspace_id)
 AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = NEW.workspace_id AND rev.reverses_entry_id = NEW.entry_id AND rev.status = 'posted')
 AND NEW.amount_minor
   + (SELECT COALESCE(SUM(a.amount_minor), 0) FROM vendor_credit_application a
         WHERE a.workspace_id = NEW.workspace_id AND a.credit_id = NEW.credit_id
           AND NOT EXISTS (SELECT 1 FROM vendor_credit_application_release rel WHERE rel.workspace_id = a.workspace_id AND rel.application_id = a.id))
   + (SELECT COALESCE(SUM(r.amount_minor), 0) FROM vendor_credit_refund r
         JOIN journal_entry e ON e.id = r.entry_id AND e.workspace_id = r.workspace_id
        WHERE r.workspace_id = NEW.workspace_id AND r.credit_id = NEW.credit_id
          AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted'))
   > (SELECT c.gross_minor FROM vendor_credit c WHERE c.id = NEW.credit_id AND c.workspace_id = NEW.workspace_id)
BEGIN
  SELECT RAISE(ABORT, 'vendor_credit_used_beyond_its_amount');
END;

${SUPPLIER_PREPAYMENT_TABLE_SQL}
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

-- US-A47.5: a set-off taken back. What ends it is its reversing entry (as after a raw reverse_entry); this row says who and how.
CREATE TABLE IF NOT EXISTS supplier_prepayment_application_release (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  application_id     TEXT NOT NULL REFERENCES supplier_prepayment_application(id),
  release_date       TEXT NOT NULL,
  reversal_entry_id  TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  idempotency_key    TEXT NOT NULL,
  actor              TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  UNIQUE (workspace_id, application_id),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_application_release_no_update
BEFORE UPDATE ON supplier_prepayment_application_release
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_application_release_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_application_release_no_delete
BEFORE DELETE ON supplier_prepayment_application_release
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_application_release_immutable');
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

-- A47: an Anzahlung nobody will deliver against or pay back, booked as a loss. Append-only like its siblings.
CREATE TABLE IF NOT EXISTS supplier_prepayment_write_off (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  prepayment_id       TEXT NOT NULL REFERENCES supplier_prepayment(id),
  amount_minor        INTEGER NOT NULL CHECK (amount_minor > 0),
  write_off_date      TEXT NOT NULL,
  loss_account_id     TEXT NOT NULL REFERENCES account(id),
  carried_base_minor  INTEGER,
  rounding_entry_id   TEXT REFERENCES journal_entry(id),
  entry_id            TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  reason              TEXT,
  actor               TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_write_off_no_update
BEFORE UPDATE ON supplier_prepayment_write_off
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_write_off_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_write_off_no_delete
BEFORE DELETE ON supplier_prepayment_write_off
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_write_off_immutable');
END;

-- A47: who took a use (set-off, refund, write-off) of an Anzahlung back, when and why. The entries' reversals say from
-- which day it no longer counts; this row says no more than the reason and the key.
CREATE TABLE IF NOT EXISTS supplier_prepayment_release (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  use_kind         TEXT NOT NULL CHECK (use_kind IN ('set_off','refund','write_off')),
  use_id           TEXT NOT NULL,
  release_date     TEXT NOT NULL,
  reason           TEXT,
  idempotency_key  TEXT NOT NULL,
  actor            TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (workspace_id, use_id),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_release_no_update
BEFORE UPDATE ON supplier_prepayment_release
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_release_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_release_no_delete
BEFORE DELETE ON supplier_prepayment_release
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_release_immutable');
END;

-- A47 (US-A47.3): marks a supplier bill as an Anzahlungsrechnung. Its cost side is the prepayment account; posting it
-- writes the supplier_prepayment row. The VAT the paper prints is kept here also where it is not claimed.
CREATE TABLE IF NOT EXISTS vendor_bill_prepayment (
  vendor_bill_id     TEXT PRIMARY KEY REFERENCES vendor_bill(id),
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  purchase_order_id  TEXT,
  input_vat          TEXT NOT NULL CHECK (input_vat IN ('on_final_bill','on_prepayment_invoice')),
  printed_code       TEXT,
  printed_vat_minor  INTEGER NOT NULL DEFAULT 0 CHECK (printed_vat_minor >= 0),
  override_reason    TEXT,
  created_by         TEXT NOT NULL,
  created_at         TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS vendor_bill_prepayment_frozen
BEFORE UPDATE ON vendor_bill_prepayment
WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_prepayment_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_bill_prepayment_no_delete
BEFORE DELETE ON vendor_bill_prepayment
WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_prepayment_immutable');
END;

-- A47: what one use took from each leg (a VAT code with the account of its input VAT), in the currency of the Anzahlung.
-- tax_minor less kept_minor was given back. Only the uses of an Anzahlung with input VAT have rows.
CREATE TABLE IF NOT EXISTS supplier_prepayment_leg (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  prepayment_id   TEXT NOT NULL REFERENCES supplier_prepayment(id),
  use_id          TEXT NOT NULL,
  tax_code        TEXT,
  vat_account_id  TEXT REFERENCES account(id),
  base_minor      INTEGER NOT NULL CHECK (base_minor >= 0),
  tax_minor       INTEGER NOT NULL CHECK (tax_minor >= 0),
  kept_minor      INTEGER NOT NULL CHECK (kept_minor BETWEEN 0 AND tax_minor),
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS supplier_prepayment_leg_by_use ON supplier_prepayment_leg (workspace_id, use_id);
CREATE INDEX IF NOT EXISTS supplier_prepayment_leg_by_prepayment ON supplier_prepayment_leg (workspace_id, prepayment_id);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_leg_no_update
BEFORE UPDATE ON supplier_prepayment_leg
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_leg_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_leg_no_delete
BEFORE DELETE ON supplier_prepayment_leg
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_leg_immutable');
END;

-- A47: the last Rappen on the prepayment account that a credit note on a foreign Anzahlungsrechnung left when it emptied it.
-- The void of the credit note reverses the entry.
CREATE TABLE IF NOT EXISTS supplier_prepayment_credit_rounding (
  vendor_credit_id  TEXT PRIMARY KEY REFERENCES vendor_credit(id),
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  prepayment_id     TEXT NOT NULL REFERENCES supplier_prepayment(id),
  entry_id          TEXT NOT NULL UNIQUE REFERENCES journal_entry(id),
  created_at        TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_credit_rounding_no_update
BEFORE UPDATE ON supplier_prepayment_credit_rounding
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_credit_rounding_immutable');
END;

CREATE TRIGGER IF NOT EXISTS supplier_prepayment_credit_rounding_no_delete
BEFORE DELETE ON supplier_prepayment_credit_rounding
BEGIN
  SELECT RAISE(ABORT, 'supplier_prepayment_credit_rounding_immutable');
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

-- D342 (buy-proof): the papers a supplier owes before it is paid. A paper is asked for once per supplier; what arrives
-- is one append-only receipt each, and a bill let through although a paper is owed is one append-only waiver.
CREATE TABLE IF NOT EXISTS vendor_paper (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  contact_id   TEXT NOT NULL REFERENCES contact(id),
  name         TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  dropped_at   TEXT,
  dropped_by   TEXT
);

CREATE INDEX IF NOT EXISTS vendor_paper_by_contact ON vendor_paper (workspace_id, contact_id);

CREATE TABLE IF NOT EXISTS vendor_paper_receipt (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  paper_id     TEXT NOT NULL REFERENCES vendor_paper(id),
  received_on  TEXT NOT NULL,
  valid_until  TEXT,
  note         TEXT,
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_paper_receipt_by_paper ON vendor_paper_receipt (workspace_id, paper_id);

CREATE TRIGGER IF NOT EXISTS vendor_paper_receipt_no_update
BEFORE UPDATE ON vendor_paper_receipt
BEGIN
  SELECT RAISE(ABORT, 'vendor_paper_receipt_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_paper_receipt_no_delete
BEFORE DELETE ON vendor_paper_receipt
BEGIN
  SELECT RAISE(ABORT, 'vendor_paper_receipt_immutable');
END;

CREATE TABLE IF NOT EXISTS vendor_paper_waiver (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id TEXT NOT NULL REFERENCES vendor_bill(id),
  reason         TEXT NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_paper_waiver_by_bill ON vendor_paper_waiver (workspace_id, vendor_bill_id);

CREATE TRIGGER IF NOT EXISTS vendor_paper_waiver_no_update
BEFORE UPDATE ON vendor_paper_waiver
BEGIN
  SELECT RAISE(ABORT, 'vendor_paper_waiver_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_paper_waiver_no_delete
BEFORE DELETE ON vendor_paper_waiver
BEGIN
  SELECT RAISE(ABORT, 'vendor_paper_waiver_immutable');
END;

-- D172 (26.12.2026): one payment booked on a bill in spite of its hold, with who and why. Append-only.
CREATE TABLE IF NOT EXISTS vendor_bill_hold_override (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id TEXT NOT NULL REFERENCES vendor_bill(id),
  payment_id     TEXT NOT NULL,
  hold_code      TEXT NOT NULL,
  hold_reason    TEXT NOT NULL,
  reason         TEXT NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_bill_hold_override_by_bill ON vendor_bill_hold_override (workspace_id, vendor_bill_id);

-- One record per payment and bill: the same key sent twice at once records the override once.
CREATE UNIQUE INDEX IF NOT EXISTS vendor_bill_hold_override_once ON vendor_bill_hold_override (workspace_id, vendor_bill_id, payment_id);

CREATE TRIGGER IF NOT EXISTS vendor_bill_hold_override_no_update
BEFORE UPDATE ON vendor_bill_hold_override
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_hold_override_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_bill_hold_override_no_delete
BEFORE DELETE ON vendor_bill_hold_override
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_hold_override_immutable');
END;

-- D342 (bills-parts): the parts a booked bill is due in, append-only. The latest row holds; '[]' means no parts any more.
-- parts_json: [{ "dueDate": "YYYY-MM-DD", "amountMinor": n }], ascending, together the payable of the bill.
CREATE TABLE IF NOT EXISTS vendor_bill_parts (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id TEXT NOT NULL REFERENCES vendor_bill(id),
  parts_json     TEXT NOT NULL,
  reason         TEXT,
  changed_on     TEXT NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_bill_parts_by_bill ON vendor_bill_parts (workspace_id, vendor_bill_id);

CREATE TRIGGER IF NOT EXISTS vendor_bill_parts_no_update
BEFORE UPDATE ON vendor_bill_parts
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_parts_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_bill_parts_no_delete
BEFORE DELETE ON vendor_bill_parts
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_parts_immutable');
END;

-- D341 (bills-due): every change of a booked bill's due date, append-only. changed_on is the book's day of the
-- change, so a list of a past day shows the date that was agreed then (dueDateOn).
CREATE TABLE IF NOT EXISTS vendor_bill_due_change (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  vendor_bill_id TEXT NOT NULL REFERENCES vendor_bill(id),
  old_due_date   TEXT,
  new_due_date   TEXT NOT NULL,
  reason         TEXT,
  changed_on     TEXT NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vendor_bill_due_change_by_bill ON vendor_bill_due_change (workspace_id, vendor_bill_id);

CREATE TRIGGER IF NOT EXISTS vendor_bill_due_change_no_update
BEFORE UPDATE ON vendor_bill_due_change
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_due_change_immutable');
END;

CREATE TRIGGER IF NOT EXISTS vendor_bill_due_change_no_delete
BEFORE DELETE ON vendor_bill_due_change
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_due_change_immutable');
END;

-- The due date of a booked bill moves only together with its line in the log, and never on a void bill.
CREATE TRIGGER IF NOT EXISTS vendor_bill_due_date_logged
BEFORE UPDATE OF due_date ON vendor_bill
WHEN OLD.status <> 'draft'
 AND IFNULL(OLD.due_date, '') <> IFNULL(NEW.due_date, '')
 AND (OLD.status = 'void' OR NOT EXISTS (
   SELECT 1 FROM vendor_bill_due_change c
    WHERE c.rowid = (SELECT MAX(rowid) FROM vendor_bill_due_change
                      WHERE workspace_id = OLD.workspace_id AND vendor_bill_id = OLD.id)
      AND IFNULL(c.old_due_date, '') = IFNULL(OLD.due_date, '')
      AND c.new_due_date = NEW.due_date))
BEGIN
  SELECT RAISE(ABORT, 'vendor_bill_immutable');
END;
`;

/** Run at every open: the freeze a book had before D341, which held the due date too. A no-op once it is gone. */
export const KREDITOREN_ADDITIVE_INDEXES: readonly { name: string; ddl: string }[] = [
  { name: 'vendor_bill_no_accounting_update (retired)', ddl: 'DROP TRIGGER IF EXISTS vendor_bill_no_accounting_update' },
  {
    // D340: a booked bill is replaced once, so a race can never open two copies of one bill.
    name: 'vendor_bill_replaced_once',
    ddl: 'CREATE UNIQUE INDEX IF NOT EXISTS vendor_bill_replaced_once ON vendor_bill (workspace_id, replaces_bill_id) WHERE replaces_bill_id IS NOT NULL',
  },
  {
    // D340: what a booked bill replaces, and that its VAT is the paper's, are facts of the booking.
    name: 'vendor_bill_d340_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS vendor_bill_d340_frozen BEFORE UPDATE OF replaces_bill_id, tax_stated_minor ON vendor_bill
      WHEN OLD.status <> 'draft' AND (OLD.replaces_bill_id IS NOT NEW.replaces_bill_id OR OLD.tax_stated_minor IS NOT NEW.tax_stated_minor)
      BEGIN SELECT RAISE(ABORT, 'vendor_bill_immutable'); END`,
  },
  {
    name: 'vendor_bill_line_d340_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS vendor_bill_line_d340_frozen BEFORE UPDATE OF tax_stated_minor ON vendor_bill_line
      WHEN (SELECT status FROM vendor_bill WHERE id = OLD.vendor_bill_id) <> 'draft' AND OLD.tax_stated_minor IS NOT NEW.tax_stated_minor
      BEGIN SELECT RAISE(ABORT, 'vendor_bill_line_posted_immutable'); END`,
  },
  {
    // D342 (bills-nobill): that nobody billed it is a fact of the booking.
    name: 'vendor_bill_d342_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS vendor_bill_d342_frozen BEFORE UPDATE OF without_bill ON vendor_bill
      WHEN OLD.status <> 'draft' AND OLD.without_bill IS NOT NEW.without_bill
      BEGIN SELECT RAISE(ABORT, 'vendor_bill_immutable'); END`,
  },
  {
    // D341 (bills-credit): what a write-off took off a carried-over bill is written with that write-off, and stands.
    name: 'vendor_bill_written_off_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS vendor_bill_written_off_frozen BEFORE UPDATE OF written_off_minor ON vendor_bill
      WHEN OLD.written_off_minor IS NOT NEW.written_off_minor AND NOT (OLD.status = 'posted' AND NEW.status = 'void' AND OLD.written_off_minor IS NULL)
      BEGIN SELECT RAISE(ABORT, 'vendor_bill_immutable'); END`,
  },
  {
    // D341 (bills-credit): what a booked credit was worth in the book currency is a fact of the booking.
    name: 'vendor_credit_d341_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS vendor_credit_d341_frozen BEFORE UPDATE OF corrects_bill_id, tax_stated_minor, amount_is_gross, fx_rate, base_net_minor, base_tax_minor, base_gross_minor ON vendor_credit
      WHEN OLD.status <> 'draft' AND (OLD.corrects_bill_id IS NOT NEW.corrects_bill_id OR OLD.tax_stated_minor IS NOT NEW.tax_stated_minor OR OLD.amount_is_gross IS NOT NEW.amount_is_gross OR OLD.fx_rate IS NOT NEW.fx_rate OR OLD.base_net_minor IS NOT NEW.base_net_minor
        OR OLD.base_tax_minor IS NOT NEW.base_tax_minor OR OLD.base_gross_minor IS NOT NEW.base_gross_minor)
      BEGIN SELECT RAISE(ABORT, 'vendor_credit_posted_immutable'); END`,
  },
  {
    // A47: the rate an Anzahlung was paid at and its francs are facts of the booking.
    name: 'supplier_prepayment_base_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS supplier_prepayment_base_frozen BEFORE UPDATE OF currency, bank_account_id, fx_rate, base_amount_minor ON supplier_prepayment
      WHEN OLD.currency IS NOT NEW.currency OR OLD.bank_account_id IS NOT NEW.bank_account_id OR OLD.fx_rate IS NOT NEW.fx_rate OR OLD.base_amount_minor IS NOT NEW.base_amount_minor
      BEGIN SELECT RAISE(ABORT, 'supplier_prepayment_immutable'); END`,
  },
  {
    // A47 (US-A47.3): which bill an Anzahlung came from never changes.
    name: 'supplier_prepayment_source_frozen',
    ddl: `CREATE TRIGGER IF NOT EXISTS supplier_prepayment_source_frozen BEFORE UPDATE OF source_bill_id ON supplier_prepayment
      WHEN OLD.source_bill_id IS NOT NEW.source_bill_id
      BEGIN SELECT RAISE(ABORT, 'supplier_prepayment_immutable'); END`,
  },
  {
    name: 'vendor_credit_application_by_run',
    ddl: 'CREATE INDEX IF NOT EXISTS vendor_credit_application_by_run ON vendor_credit_application (workspace_id, batch_id) WHERE batch_id IS NOT NULL',
  },
];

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
  // D340 (bills-fix): the booked bill this one replaces (correct_vendor_bill).
  { table: 'vendor_bill', column: 'replaces_bill_id', ddl: 'replaces_bill_id TEXT REFERENCES vendor_bill(id)' },
  // D340 point 3 (bills-vat): the VAT as the paper prints it, where a person or an agent took it over.
  { table: 'vendor_bill', column: 'tax_stated_minor', ddl: 'tax_stated_minor INTEGER' },
  // D341 (bills-credit): what the write-off of a carried-over bill took off it, in the bill's own currency. NULL on a
  // write-off from before, which could only stand beside payments.
  { table: 'vendor_bill', column: 'written_off_minor', ddl: 'written_off_minor INTEGER' },
  // D342 point 6 (bills-nobill): 1 for something to pay that no supplier billed.
  { table: 'vendor_bill', column: 'without_bill', ddl: 'without_bill INTEGER NOT NULL DEFAULT 0' },
  { table: 'vendor_bill_line', column: 'tax_stated_minor', ddl: 'tax_stated_minor INTEGER' },
  // D341 (bills-credit): a credit in another currency than the book's, and what each set-off and refund released in the
  // book currency. Null on a credit in the book currency, where the amount is its own base.
  { table: 'vendor_credit', column: 'amount_is_gross', ddl: 'amount_is_gross INTEGER NOT NULL DEFAULT 1' },
  { table: 'vendor_credit', column: 'tax_stated_minor', ddl: 'tax_stated_minor INTEGER' },
  { table: 'vendor_credit', column: 'fx_rate', ddl: 'fx_rate TEXT' },
  { table: 'vendor_credit', column: 'base_net_minor', ddl: 'base_net_minor INTEGER' },
  { table: 'vendor_credit', column: 'base_tax_minor', ddl: 'base_tax_minor INTEGER' },
  { table: 'vendor_credit', column: 'base_gross_minor', ddl: 'base_gross_minor INTEGER' },
  { table: 'vendor_credit_application', column: 'bill_base_minor', ddl: 'bill_base_minor INTEGER' },
  { table: 'vendor_credit_application', column: 'credit_base_minor', ddl: 'credit_base_minor INTEGER' },
  { table: 'vendor_credit_application', column: 'entry_id', ddl: 'entry_id TEXT REFERENCES journal_entry(id)' },
  { table: 'vendor_credit_refund', column: 'credit_base_minor', ddl: 'credit_base_minor INTEGER' },
  // A47: an Anzahlung in another currency than the book's: the rate it was paid at and the francs 1190 took with it, and
  // the francs each set-off and refund took off 1190 and 2000, with the entries of their differences. Null in the book currency.
  { table: 'supplier_prepayment', column: 'fx_rate', ddl: 'fx_rate TEXT' },
  // The bill an Anzahlung came from. The rebuild `prepaymentFromBill` lets `bank_account_id` be empty beside it.
  { table: 'supplier_prepayment', column: 'source_bill_id', ddl: 'source_bill_id TEXT REFERENCES vendor_bill(id)' },
  { table: 'supplier_prepayment', column: 'base_amount_minor', ddl: 'base_amount_minor INTEGER' },
  { table: 'supplier_prepayment_application', column: 'bill_base_minor', ddl: 'bill_base_minor INTEGER' },
  { table: 'supplier_prepayment_application', column: 'carried_base_minor', ddl: 'carried_base_minor INTEGER' },
  { table: 'supplier_prepayment_application', column: 'difference_entry_id', ddl: 'difference_entry_id TEXT REFERENCES journal_entry(id)' },
  { table: 'supplier_prepayment_application', column: 'rounding_entry_id', ddl: 'rounding_entry_id TEXT REFERENCES journal_entry(id)' },
  // A47 (US-A47.3): whether the bill shows the whole or only the rest, what was chosen for the input VAT the bill does not
  // claim, and the input VAT each use gave back. Null on a use from before.
  { table: 'supplier_prepayment_application', column: 'bill_shows', ddl: "bill_shows TEXT CHECK (bill_shows IS NULL OR bill_shows IN ('full','rest'))" },
  { table: 'supplier_prepayment_application', column: 'vat_choice', ddl: "vat_choice TEXT CHECK (vat_choice IS NULL OR vat_choice IN ('give_back','keep'))" },
  { table: 'supplier_prepayment_application', column: 'tax_minor', ddl: 'tax_minor INTEGER' },
  // Of tax_minor, what the bill had not claimed and was given back all the same, by choice.
  { table: 'supplier_prepayment_application', column: 'surplus_minor', ddl: 'surplus_minor INTEGER' },
  { table: 'supplier_prepayment_refund', column: 'tax_minor', ddl: 'tax_minor INTEGER' },
  { table: 'supplier_prepayment_write_off', column: 'vat_choice', ddl: "vat_choice TEXT CHECK (vat_choice IS NULL OR vat_choice IN ('give_back','keep'))" },
  { table: 'supplier_prepayment_write_off', column: 'tax_minor', ddl: 'tax_minor INTEGER' },
  { table: 'supplier_prepayment_refund', column: 'carried_base_minor', ddl: 'carried_base_minor INTEGER' },
  { table: 'supplier_prepayment_refund', column: 'difference_entry_id', ddl: 'difference_entry_id TEXT REFERENCES journal_entry(id)' },
  { table: 'supplier_prepayment_refund', column: 'rounding_entry_id', ddl: 'rounding_entry_id TEXT REFERENCES journal_entry(id)' },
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
  // US-A18.23: what the run says of its suppliers' open credit notes, as it counted when the run was made (null: older).
  { table: 'payment_batch', column: 'open_credits', ddl: 'open_credits TEXT' },
  // US-A18.24: the run a set-off was made for (null: by hand). Deferred, because the set-offs are written before the run's row.
  { table: 'vendor_credit_application', column: 'batch_id', ddl: 'batch_id TEXT REFERENCES payment_batch(id) DEFERRABLE INITIALLY DEFERRED' },
  // US-A18.24: the set-offs whose credit number stands in the item's free text (JSON); an amount somebody typed; the Skonto a
  // credit left no transfer for (JSON, one entry per bill); when the credits were judged, which a run rebuilt from another
  // takes from it (its set-offs are copied, not planned again); who stated that the suppliers have the payment advice, and when.
  { table: 'payment_batch_item', column: 'credits_in_text', ddl: 'credits_in_text TEXT' },
  { table: 'payment_batch_item', column: 'amount_typed', ddl: 'amount_typed INTEGER NOT NULL DEFAULT 0' },
  { table: 'payment_batch', column: 'skonto_not_taken', ddl: 'skonto_not_taken TEXT' },
  { table: 'payment_batch', column: 'credits_judged_at', ddl: 'credits_judged_at TEXT' },
  { table: 'payment_batch', column: 'advice_sent_by', ddl: 'advice_sent_by TEXT' },
  { table: 'payment_batch', column: 'advice_sent_at', ddl: 'advice_sent_at TEXT' },
  // A48 (kr-pay-skonto): the net Skonto an item's payment takes (the file pays amount_minor, already reduced).
  { table: 'payment_batch_item', column: 'skonto_minor', ddl: 'skonto_minor INTEGER NOT NULL DEFAULT 0' },
  { table: 'payment_batch_item', column: 'skonto_reason', ddl: 'skonto_reason TEXT' },
  // kr-pay-date-per-bill: the item's own execution date (null: the run's).
  { table: 'payment_batch_item', column: 'execution_date', ddl: 'execution_date TEXT' },
  // kr-rec-catchup: the periods that wait for a person (JSON {pause: [...], backlog: [...]}), and what the last run could not
  // make (JSON [{period, error, day}]). NULL: nothing waits beyond the last pause, nothing was refused.
  { table: 'bill_series', column: 'waiting_periods', ddl: 'waiting_periods TEXT' },
  { table: 'bill_series', column: 'refused_periods', ddl: 'refused_periods TEXT' },
];
