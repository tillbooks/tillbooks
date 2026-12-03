/**
 * Q02, Nettolöhne auszahlen: the tables of the one slice that brings a person's pay into TILL (behind the
 * A24 right `hr.payroll`, revDSG Art. 6 minimisation). E02's `employee` table stays as it is: everything
 * here is keyed by `employee_id` and lives in Q02's own tables (the cluster's ownership rule, Q00).
 *
 *  - `payroll_payout_profiles`: where a person's net pay goes (the salary IBAN, an optional second account
 *    with a share, an optional Lohnpfändung payee). VERSIONED: every change is a new row; the current
 *    profile is the newest version. Nothing is ever edited, so a garnishment change is always traceable.
 *  - `payroll_net_pay_runs` / `payroll_net_pay_items`: one run per payroll month, its transfers, the
 *    frozen pain.001 references (the A18 discipline: stamped once, never re-derived) and the A02 entry.
 *  - `payroll_advances` / `payroll_advance_offsets`: a paid salary advance and the net-pay runs that
 *    offset it. Open = amount minus the offsets.
 *  - `payroll_slips`: the provider's payslips and Lohnausweise filed per person, a corrected one as a new
 *    row that supersedes the first (both kept, lo-ye-la-correct).
 *
 * NEW TABLES joined into `SCHEMA_SQL` (CREATE ... IF NOT EXISTS), no migration generation. Every row
 * carries `workspace_id` (§H-TENANT). APPEND-ONLY BY TRIGGER (§H-AUDIT, OR 958f, lo-perm-retention): no
 * row is updated or deleted through any path. A run is taken back by reversing its entry (the A34 chain
 * rule), never by touching a row.
 */

const appendOnly = (table: string): string => `
CREATE TRIGGER IF NOT EXISTS ${table}_no_update
BEFORE UPDATE ON ${table}
BEGIN
  SELECT RAISE(ABORT, 'payroll_payout_immutable');
END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete
BEFORE DELETE ON ${table}
BEGIN
  SELECT RAISE(ABORT, 'payroll_payout_immutable');
END;`;

export const PAYROLL_PAYOUT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS payroll_payout_profiles (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  employee_id           TEXT NOT NULL REFERENCES employee(id),
  version               INTEGER NOT NULL,
  iban                  TEXT NOT NULL,
  personnel_ref         TEXT,
  split_iban            TEXT,
  split_share_bp        INTEGER CHECK (split_share_bp IS NULL OR (split_share_bp BETWEEN 1 AND 9999)),
  garnish_payee_name    TEXT,
  garnish_iban          TEXT,
  garnish_amount_minor  INTEGER CHECK (garnish_amount_minor IS NULL OR garnish_amount_minor > 0),
  garnish_share_bp      INTEGER CHECK (garnish_share_bp IS NULL OR (garnish_share_bp BETWEEN 1 AND 10000)),
  garnish_reference     TEXT,
  reason                TEXT,
  actor                 TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  UNIQUE (workspace_id, employee_id, version)
);
CREATE INDEX IF NOT EXISTS payroll_payout_profiles_by_ref
  ON payroll_payout_profiles (workspace_id, personnel_ref);

CREATE TABLE IF NOT EXISTS payroll_net_pay_runs (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  run_month           TEXT NOT NULL,
  bank_account_id     TEXT NOT NULL REFERENCES bank_account(id),
  execution_date      TEXT NOT NULL,
  execution_reason    TEXT,
  -- Critic 25.11: the audited reason of a supplementary run, kept here (read under hr.payroll), never in the
  -- journal entry text, which read_books reads.
  supplementary_reason TEXT,
  currency            TEXT NOT NULL,
  total_net_minor     INTEGER NOT NULL,
  total_offset_minor  INTEGER NOT NULL,
  total_spesen_minor  INTEGER NOT NULL DEFAULT 0 CHECK (total_spesen_minor >= 0),
  file_total_minor    INTEGER NOT NULL,
  nb_of_txs           INTEGER NOT NULL,
  msg_id              TEXT NOT NULL,
  pmt_inf_id          TEXT NOT NULL,
  debtor_name         TEXT NOT NULL,
  debtor_iban         TEXT NOT NULL,
  cre_dt_tm           TEXT NOT NULL,
  entry_id            TEXT NOT NULL REFERENCES journal_entry(id),
  pain_file_id        TEXT NOT NULL REFERENCES stored_file(id),
  list_file_id        TEXT REFERENCES stored_file(id),
  source_sha256       TEXT,
  idempotency_key     TEXT NOT NULL,
  actor               TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  CHECK (file_total_minor = total_net_minor - total_offset_minor + total_spesen_minor),
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS payroll_net_pay_runs_by_month
  ON payroll_net_pay_runs (workspace_id, run_month);

CREATE TABLE IF NOT EXISTS payroll_net_pay_items (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  run_id          TEXT NOT NULL REFERENCES payroll_net_pay_runs(id),
  seq             INTEGER NOT NULL,
  employee_id     TEXT NOT NULL REFERENCES employee(id),
  kind            TEXT NOT NULL CHECK (kind IN ('net','split','garnish','spesen')),
  net_minor       INTEGER NOT NULL,
  creditor_name   TEXT NOT NULL,
  creditor_iban   TEXT NOT NULL,
  amount_minor    INTEGER NOT NULL CHECK (amount_minor > 0),
  reference       TEXT,
  instr_id        TEXT NOT NULL,
  end_to_end_id   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (workspace_id, run_id, seq)
);

CREATE TABLE IF NOT EXISTS payroll_advances (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  employee_id      TEXT NOT NULL REFERENCES employee(id),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  paid_on          TEXT NOT NULL,
  bank_account_id  TEXT NOT NULL REFERENCES bank_account(id),
  creditor_iban    TEXT NOT NULL,
  msg_id           TEXT NOT NULL,
  entry_id         TEXT NOT NULL REFERENCES journal_entry(id),
  pain_file_id     TEXT NOT NULL REFERENCES stored_file(id),
  idempotency_key  TEXT NOT NULL,
  actor            TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS payroll_advance_offsets (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  advance_id    TEXT NOT NULL REFERENCES payroll_advances(id),
  run_id        TEXT NOT NULL REFERENCES payroll_net_pay_runs(id),
  amount_minor  INTEGER NOT NULL CHECK (amount_minor > 0),
  created_at    TEXT NOT NULL
);

-- Q03 lo-use-spesen-salary: an approved Spesen claim the run paid as its own transfer, settled through area
-- 10's own reimbursement (A14 payment on 2260). The claim reopens when that payment is reversed (area 10's
-- seam), never through this row. UNIQUE per payment: a claim reopened and paid by a later run is a new row.
CREATE TABLE IF NOT EXISTS payroll_net_pay_claims (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  run_id        TEXT NOT NULL REFERENCES payroll_net_pay_runs(id),
  item_id       TEXT NOT NULL REFERENCES payroll_net_pay_items(id),
  claim_id      TEXT NOT NULL REFERENCES expense_claim(id),
  payment_id    TEXT REFERENCES payment(id),
  amount_minor  INTEGER NOT NULL CHECK (amount_minor > 0),
  created_at    TEXT NOT NULL,
  UNIQUE (workspace_id, payment_id)
);
CREATE INDEX IF NOT EXISTS payroll_net_pay_claims_by_run
  ON payroll_net_pay_claims (workspace_id, run_id);

CREATE TABLE IF NOT EXISTS payroll_slips (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  employee_id    TEXT NOT NULL REFERENCES employee(id),
  kind           TEXT NOT NULL CHECK (kind IN ('payslip','lohnausweis')),
  period         TEXT NOT NULL,
  file_id        TEXT NOT NULL REFERENCES stored_file(id),
  supersedes_id  TEXT REFERENCES payroll_slips(id),
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_slips_by_employee
  ON payroll_slips (workspace_id, employee_id, kind, period);
${appendOnly('payroll_payout_profiles')}
${appendOnly('payroll_net_pay_runs')}
${appendOnly('payroll_net_pay_items')}
${appendOnly('payroll_advances')}
${appendOnly('payroll_advance_offsets')}
${appendOnly('payroll_net_pay_claims')}
${appendOnly('payroll_slips')}
`;
