/**
 * E02's four tables, in E02's own module (the A17/A14/D01 pattern: a capability's DDL sits beside
 * the code that writes it and is concatenated onto `SCHEMA_SQL` at the store, so concurrent
 * capability branches never all edit one long string).
 *
 * `employee.ahv_nr` STORES THE AHV NUMBER GATED, NOT ENCRYPTED IN THE OSS CORE. AHVG Art. 50e and
 * revDSG Art. 6 govern it; the enforceable protections the engine ships are the `hr.sensitive`
 * access gate, masking everywhere else, and never exporting it (`employees.ts`). Field-level
 * encryption with real key management is a host/cloud-tier concern (the same OSS-core-stops-here
 * posture as pain.001 transmission): the OSS core never stores it in a queryable index and never
 * returns it without `hr.sensitive`. `actor_ref` links an employee to the member id whose calls are
 * that employee's own, which is what the self-scoping read filter resolves against.
 *
 * `expense_claim.total_base_minor` is a SNAPSHOT taken at submit (the sum of line base amounts), the
 * figure the posting must equal and the payment must clear. `posted_entry_id` is set once and frozen
 * by a trigger; the claim is corrected only by a reversing entry plus a fresh claim (§H-AUDIT), never
 * by editing a posted one. `expense_line` carries the §H-FX trio (txn amount, base amount, rate) and
 * the §H-VAT-TRACE (code, base, tax) as VALUES resolved once by A05 at line time.
 */

import { HR_PEOPLE_ADDITIVE_COLUMNS } from './peopleSchema.js';

/** D240 (area 10): the additive columns of the CLAIM half (`expense_claim`, `expense_line`). */
export const HR_CLAIM_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // US-E02.7: the payee fixed at approval (sp-use-snap-payee), who approved and the reason a person gave when
  // the claimant was unlinked or was themselves (e21, sp-rep-sole).
  { table: 'expense_claim', column: 'payee_contact_id', ddl: 'payee_contact_id TEXT' },
  { table: 'expense_claim', column: 'approved_by', ddl: 'approved_by TEXT' },
  { table: 'expense_claim', column: 'approval_reason', ddl: 'approval_reason TEXT' },
  { table: 'expense_claim', column: 'cancelled_at', ddl: 'cancelled_at TEXT' },
  { table: 'expense_claim', column: 'rejected_at', ddl: 'rejected_at TEXT' },
  { table: 'expense_claim', column: 'return_reason', ddl: 'return_reason TEXT' },
  { table: 'expense_claim', column: 'returned_at', ddl: 'returned_at TEXT' },
  { table: 'expense_claim', column: 'period', ddl: 'period TEXT' },
  { table: 'expense_claim', column: 'number', ddl: 'number TEXT' },
  { table: 'expense_claim', column: 'payout_mode', ddl: 'payout_mode TEXT' },
  { table: 'expense_claim', column: 'advance_offset_minor', ddl: 'advance_offset_minor INTEGER' },
  // US-E02.10 (sp-pay-owner-account, e19): the owner's claim credited to their current account, and why.
  { table: 'expense_claim', column: 'settlement_entry_id', ddl: 'settlement_entry_id TEXT' },
  { table: 'expense_claim', column: 'payout_reason', ddl: 'payout_reason TEXT' },
  // Critic 25.11 P2 (sp-rep-four-eyes): the claimant's login, stamped at submit, so four-eyes never reads
  // only the roster's live link (hr.manage may move it). Null on a claim submitted before it.
  // US-E02.14: how a person's debt from this claim comes back, and the account it stands on; null while there is none.
  { table: 'expense_claim', column: 'debt_way', ddl: 'debt_way TEXT' },
  { table: 'expense_claim', column: 'debt_account_id', ddl: 'debt_account_id TEXT REFERENCES account(id)' },
  { table: 'expense_claim', column: 'claimant_actor', ddl: 'claimant_actor TEXT' },
  // US-E02.8: the line's merchant, unit (km, meal), own note, invitation, card, class and warnings.
  // US-E02.8 (M-S4): what the category's maximum counts, one line or one person's day.
  { table: 'expense_category', column: 'cap_per', ddl: "cap_per TEXT NOT NULL DEFAULT 'line'" },
  { table: 'expense_line', column: 'merchant', ddl: 'merchant TEXT' },
  { table: 'expense_line', column: 'merchant_vat_no', ddl: 'merchant_vat_no TEXT' },
  { table: 'expense_line', column: 'quantity_milli', ddl: 'quantity_milli INTEGER' },
  { table: 'expense_line', column: 'unit_price_minor', ddl: 'unit_price_minor INTEGER' },
  { table: 'expense_line', column: 'own_note', ddl: 'own_note TEXT' },
  { table: 'expense_line', column: 'billable', ddl: 'billable INTEGER NOT NULL DEFAULT 0' },
  { table: 'expense_line', column: 'paid_by', ddl: "paid_by TEXT NOT NULL DEFAULT 'employee'" },
  { table: 'expense_line', column: 'guests', ddl: 'guests TEXT' },
  { table: 'expense_line', column: 'venue', ddl: 'venue TEXT' },
  { table: 'expense_line', column: 'purpose', ddl: 'purpose TEXT' },
  { table: 'expense_line', column: 'lohnausweis_class', ddl: 'lohnausweis_class TEXT' },
  { table: 'expense_line', column: 'tax_manual', ddl: 'tax_manual INTEGER NOT NULL DEFAULT 0' },
  { table: 'expense_line', column: 'warnings_json', ddl: 'warnings_json TEXT' },
  // Critic 25.11 P5 (sp-km-rate): why a line names a unit price other than its category's (the audited override).
  { table: 'expense_line', column: 'unit_price_reason', ddl: 'unit_price_reason TEXT' },
];

/**
 * D240: the E02 triggers and indexes that NAME an additive column, so they run after the columns exist
 * (spread into the store's `ADDITIVE_INDEXES`, the `AUTOBOOK_ADDITIVE_DDL` precedent).
 */
export const HR_ADDITIVE_DDL: readonly { name: string; ddl: string }[] = [
  // sp-pay-owner-account: the owner-account settlement a claim names is set once, like its posting.
  {
    name: 'expense_claim_settlement_entry_immutable',
    ddl: `CREATE TRIGGER IF NOT EXISTS expense_claim_settlement_entry_immutable
BEFORE UPDATE ON expense_claim
WHEN OLD.settlement_entry_id IS NOT NULL
 AND IFNULL(OLD.settlement_entry_id, '') <> IFNULL(NEW.settlement_entry_id, '')
BEGIN
  SELECT RAISE(ABORT, 'expense_claim_settlement_entry_immutable');
END`,
  },
];

/** Every E02 additive column, wired into the store's `ADDITIVE_COLUMNS`. */
export const HR_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  ...HR_CLAIM_ADDITIVE_COLUMNS,
  ...HR_PEOPLE_ADDITIVE_COLUMNS,
];

export const HR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS employee (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  contact_id      TEXT REFERENCES contact(id),
  actor_ref       TEXT,
  first_name      TEXT NOT NULL,
  last_name       TEXT NOT NULL,
  ahv_nr          TEXT,
  employment_pct  INTEGER NOT NULL,
  starts_on       TEXT NOT NULL,
  ends_on         TEXT,
  archived        INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  created_by      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS employee_by_workspace ON employee (workspace_id, last_name, first_name);
CREATE INDEX IF NOT EXISTS employee_by_actor ON employee (workspace_id, actor_ref);
CREATE UNIQUE INDEX IF NOT EXISTS employee_idempotency
  ON employee (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS absence (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  employee_id     TEXT NOT NULL REFERENCES employee(id),
  kind            TEXT NOT NULL,
  from_date       TEXT NOT NULL,
  to_date         TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'recorded',
  notes           TEXT,
  idempotency_key TEXT,
  created_by      TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS absence_by_employee ON absence (workspace_id, employee_id, from_date);
CREATE UNIQUE INDEX IF NOT EXISTS absence_idempotency
  ON absence (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS expense_claim (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  employee_id       TEXT NOT NULL REFERENCES employee(id),
  title             TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'draft',
  currency          TEXT NOT NULL DEFAULT 'CHF',
  total_base_minor  INTEGER,
  posted_entry_id   TEXT REFERENCES journal_entry(id),
  reversal_entry_id TEXT REFERENCES journal_entry(id),
  payment_id        TEXT REFERENCES payment(id),
  reject_reason     TEXT,
  idempotency_key   TEXT,
  created_by        TEXT,
  created_at        TEXT NOT NULL,
  submitted_at      TEXT,
  approved_at       TEXT,
  reimbursed_at     TEXT
);
CREATE INDEX IF NOT EXISTS expense_claim_by_employee ON expense_claim (workspace_id, employee_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS expense_claim_idempotency
  ON expense_claim (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS expense_line (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  claim_id            TEXT NOT NULL REFERENCES expense_claim(id),
  expense_date        TEXT NOT NULL,
  category            TEXT NOT NULL,
  description         TEXT,
  amount_minor        INTEGER NOT NULL,
  currency            TEXT NOT NULL DEFAULT 'CHF',
  amount_base_minor   INTEGER NOT NULL,
  fx_rate             TEXT,
  tax_code            TEXT,
  tax_base_minor      INTEGER,
  tax_amount_minor    INTEGER,
  expense_account_id  TEXT REFERENCES account(id),
  cost_center_id      TEXT REFERENCES cost_center(id),
  receipt_document_id TEXT REFERENCES stored_file(id),
  project_id          TEXT REFERENCES project(id),
  idempotency_key     TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS expense_line_by_claim ON expense_line (workspace_id, claim_id);
CREATE INDEX IF NOT EXISTS expense_line_by_day ON expense_line (workspace_id, expense_date, category);
CREATE UNIQUE INDEX IF NOT EXISTS expense_line_idempotency
  ON expense_line (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- §H-AUDIT: a claim is never deleted. A draft is cancelled (a status flip that leaves the record),
-- a posted claim is corrected by a reversing entry plus a fresh claim.
CREATE TRIGGER IF NOT EXISTS expense_claim_no_delete
BEFORE DELETE ON expense_claim
BEGIN
  SELECT RAISE(ABORT, 'expense_claim_immutable');
END;

-- The posting id is set ONCE at approve and can never move: a claim whose posted_entry_id changed
-- would point at an entry that is not the one it booked, the exact substitution the read-back guard
-- in claims.ts exists to prevent, made impossible at the storage layer too.
CREATE TRIGGER IF NOT EXISTS expense_claim_posted_entry_immutable
BEFORE UPDATE ON expense_claim
WHEN OLD.posted_entry_id IS NOT NULL
 AND IFNULL(OLD.posted_entry_id, '') <> IFNULL(NEW.posted_entry_id, '')
BEGIN
  SELECT RAISE(ABORT, 'expense_claim_posted_entry_immutable');
END;

-- A terminal state is terminal, with ONE system exception: reversing the reimbursement PAYMENT (A14
-- reverse_payment) reopens the 2260 employee-payable liability, so the claim must walk back
-- reimbursed -> approved to match it (the state the reopened liability is in: posted, not yet paid).
-- That single walk-back is permitted here; every OTHER move off a terminal state is refused, so
-- rejected and cancelled stay fully one-way and reimbursed can go nowhere but approved. The revert
-- itself is written only by hr/reimbursementReversal.ts, called inside reverse_payment's own tx.
CREATE TRIGGER IF NOT EXISTS expense_claim_terminal_is_one_way
BEFORE UPDATE OF status ON expense_claim
WHEN OLD.status IN ('reimbursed', 'rejected', 'cancelled')
 AND NEW.status <> OLD.status
 AND NOT (OLD.status = 'reimbursed' AND NEW.status = 'approved')
BEGIN
  SELECT RAISE(ABORT, 'expense_claim_terminal_is_one_way');
END;

-- D168: a REVERSED claim is terminal with no exception at all (the trigger above predates the state and
-- is not rewritten, so a book opened before D168 gains the seal too), and the mirror it names is set
-- once: a claim whose reversal_entry_id moved would point at an entry that is not its Storno.
CREATE TRIGGER IF NOT EXISTS expense_claim_reversed_is_terminal
BEFORE UPDATE OF status ON expense_claim
WHEN OLD.status = 'reversed' AND NEW.status <> OLD.status
BEGIN
  SELECT RAISE(ABORT, 'expense_claim_reversed_is_terminal');
END;

CREATE TRIGGER IF NOT EXISTS expense_claim_reversal_entry_immutable
BEFORE UPDATE ON expense_claim
WHEN OLD.reversal_entry_id IS NOT NULL
 AND IFNULL(OLD.reversal_entry_id, '') <> IFNULL(NEW.reversal_entry_id, '')
BEGIN
  SELECT RAISE(ABORT, 'expense_claim_reversal_entry_immutable');
END;

-- A line is never deleted and never edited once its claim has left draft: the figures a submitted or
-- posted claim was built on are frozen. Draft edits go through the engine's own upsert.
CREATE TRIGGER IF NOT EXISTS expense_line_frozen_after_draft
BEFORE UPDATE ON expense_line
WHEN (SELECT status FROM expense_claim WHERE id = OLD.claim_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'expense_line_frozen');
END;

-- D240 US-E02.8 (sp-cat-list): the category master. A book with no row uses the five built-in categories
-- (enums.ts); a new book is seeded with the Swiss list. Never deleted: archived.
CREATE TABLE IF NOT EXISTS expense_category (
  id                TEXT NOT NULL,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  label             TEXT NOT NULL,
  account_number    TEXT NOT NULL,
  default_tax_code  TEXT,
  unit              TEXT NOT NULL DEFAULT 'amount',
  unit_price_minor  INTEGER,
  cap_minor         INTEGER,
  requires          TEXT,
  lohnausweis_class TEXT NOT NULL DEFAULT '13.1.1',
  archived          INTEGER NOT NULL DEFAULT 0,
  sort              INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
-- A category a line names is never deleted (it is switched off, archived). One no line names yet may go:
-- the G04 restore wipes a fresh workspace's seeded scaffold, the Swiss list included, before it loads.
CREATE TRIGGER IF NOT EXISTS expense_category_no_delete
BEFORE DELETE ON expense_category
WHEN EXISTS (SELECT 1 FROM expense_line l WHERE l.workspace_id = OLD.workspace_id AND l.category = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'expense_category_immutable');
END;

-- D240 US-E02.11 (sp-use-billed-link): a billable line is billed at most once; a cancelled invoice releases it.
CREATE TABLE IF NOT EXISTS expense_line_billing (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  line_id         TEXT NOT NULL REFERENCES expense_line(id),
  document_id     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'billed',
  created_by      TEXT,
  created_at      TEXT NOT NULL,
  released_at     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS expense_line_billed_once
  ON expense_line_billing (workspace_id, line_id) WHERE status = 'billed';

CREATE TRIGGER IF NOT EXISTS expense_line_no_delete_after_draft
BEFORE DELETE ON expense_line
WHEN (SELECT status FROM expense_claim WHERE id = OLD.claim_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'expense_line_frozen');
END;
`;

/**
 * D240 US-E02.10 (sp-pay-advance): advances and their offsets, append-only (`advances.ts`). New tables, so a
 * fresh CREATE carries the full shape and no additive column is needed.
 */
export const HR_ADVANCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS expense_advance (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  employee_id      TEXT NOT NULL REFERENCES employee(id),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  payment_id       TEXT NOT NULL,
  paid_on          TEXT NOT NULL,
  note             TEXT,
  idempotency_key  TEXT NOT NULL,
  created_by       TEXT,
  created_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS expense_advance_idem ON expense_advance (workspace_id, idempotency_key);
CREATE INDEX IF NOT EXISTS expense_advance_by_employee ON expense_advance (workspace_id, employee_id);

CREATE TABLE IF NOT EXISTS expense_advance_offset (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  advance_id       TEXT NOT NULL REFERENCES expense_advance(id),
  claim_id         TEXT NOT NULL REFERENCES expense_claim(id),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  created_at       TEXT NOT NULL,
  released_at      TEXT
);
CREATE INDEX IF NOT EXISTS expense_advance_offset_by_advance ON expense_advance_offset (workspace_id, advance_id);
CREATE INDEX IF NOT EXISTS expense_advance_offset_by_claim ON expense_advance_offset (workspace_id, claim_id);

-- US-E02.14: what brought a person's debt back (personDebts.ts), append-only: the claim whose reimbursement kept it
-- back, or the entry of the money paid in. A row changes once, when a reversed reimbursement releases it.
CREATE TABLE IF NOT EXISTS expense_debt_settlement (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  debt_claim_id    TEXT NOT NULL REFERENCES expense_claim(id),
  kind             TEXT NOT NULL CHECK (kind IN ('claim', 'paid_in')),
  claim_id         TEXT REFERENCES expense_claim(id),
  entry_id         TEXT REFERENCES journal_entry(id),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  released_at      TEXT,
  CHECK ((kind = 'claim') = (claim_id IS NOT NULL) AND (kind = 'paid_in') = (entry_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS expense_debt_settlement_by_debt ON expense_debt_settlement (workspace_id, debt_claim_id);
CREATE INDEX IF NOT EXISTS expense_debt_settlement_by_claim ON expense_debt_settlement (workspace_id, claim_id);
CREATE TRIGGER IF NOT EXISTS expense_debt_settlement_no_delete
BEFORE DELETE ON expense_debt_settlement
BEGIN
  SELECT RAISE(ABORT, 'expense_debt_settlement_immutable');
END;
CREATE TRIGGER IF NOT EXISTS expense_debt_settlement_release_once
BEFORE UPDATE ON expense_debt_settlement
WHEN OLD.released_at IS NOT NULL OR OLD.kind <> 'claim' OR NEW.kind <> OLD.kind OR NEW.amount_minor <> OLD.amount_minor
  OR NEW.debt_claim_id <> OLD.debt_claim_id OR NEW.claim_id IS NOT OLD.claim_id OR NEW.workspace_id <> OLD.workspace_id
BEGIN
  SELECT RAISE(ABORT, 'expense_debt_settlement_immutable');
END;

-- An advance and its offsets are evidence: never deleted, an advance never edited. An offset changes once,
-- when a reversed reimbursement releases it.
CREATE TRIGGER IF NOT EXISTS expense_advance_immutable
BEFORE UPDATE ON expense_advance
BEGIN
  SELECT RAISE(ABORT, 'expense_advance_immutable');
END;
CREATE TRIGGER IF NOT EXISTS expense_advance_no_delete
BEFORE DELETE ON expense_advance
BEGIN
  SELECT RAISE(ABORT, 'expense_advance_immutable');
END;
CREATE TRIGGER IF NOT EXISTS expense_advance_offset_no_delete
BEFORE DELETE ON expense_advance_offset
BEGIN
  SELECT RAISE(ABORT, 'expense_advance_offset_immutable');
END;
CREATE TRIGGER IF NOT EXISTS expense_advance_offset_release_once
BEFORE UPDATE ON expense_advance_offset
WHEN OLD.released_at IS NOT NULL OR NEW.amount_minor <> OLD.amount_minor OR NEW.advance_id <> OLD.advance_id OR NEW.claim_id <> OLD.claim_id
BEGIN
  SELECT RAISE(ABORT, 'expense_advance_offset_immutable');
END;
`;
