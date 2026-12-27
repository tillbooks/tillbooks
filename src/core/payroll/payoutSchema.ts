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

/**
 * The run kinds of a claim-only run (R-L25 as re-cut by R-L38): the claim-only run is HAND-OFF ONLY, so it is `regular`
 * or `supplementary` (a regular run under the per-call supplementary override, exactly when `supplementary_reason` is
 * set). An in-house run always writes its own `payroll_net_pay_runs` row (L7) and never touches this table.
 */
export const CLAIM_RUN_KINDS = ['regular', 'supplementary'] as const;
/** The kinds the net-pay month guard counts (`standingRuns`, `alreadyPaid`): every net-pay run on develop is one. */
export const MONTH_GUARD_RUN_KINDS = ['regular', 'supplementary'] as const;
const sqlList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(',');

/** The table a net-pay run is stored in. The L4 migration rebuilds an older book's table from this same text (R-L40). */
export const NET_PAY_RUNS_TABLE_SQL = `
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
  -- Lohn L4 (US-Q02.13): what the run paid back of an overpaid claim (payroll.claim_overpaid = pay_with_next_run).
  total_refund_minor  INTEGER NOT NULL DEFAULT 0 CHECK (total_refund_minor >= 0),
  file_total_minor    INTEGER NOT NULL,
  nb_of_txs           INTEGER NOT NULL,
  -- Lohn L4 (R-L94): a run whose every wage was kept for an advance or a claim wires nothing. It has no payment file and
  -- no reference of one; every other run has them all (the CHECKs below).
  msg_id              TEXT,
  pmt_inf_id          TEXT,
  debtor_name         TEXT NOT NULL,
  debtor_iban         TEXT NOT NULL,
  cre_dt_tm           TEXT,
  entry_id            TEXT NOT NULL REFERENCES journal_entry(id),
  pain_file_id        TEXT REFERENCES stored_file(id),
  list_file_id        TEXT REFERENCES stored_file(id),
  source_sha256       TEXT,
  idempotency_key     TEXT NOT NULL,
  actor               TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  CHECK (file_total_minor = total_net_minor - total_offset_minor + total_spesen_minor + total_refund_minor),
  CHECK ((nb_of_txs = 0) = (pain_file_id IS NULL)),
  CHECK (nb_of_txs > 0 OR (file_total_minor = 0 AND msg_id IS NULL AND pmt_inf_id IS NULL AND cre_dt_tm IS NULL)),
  CHECK (nb_of_txs = 0 OR (msg_id IS NOT NULL AND pmt_inf_id IS NOT NULL AND cre_dt_tm IS NOT NULL)),
  UNIQUE (workspace_id, idempotency_key)
);`;

/** The settlements of a claim. The L4 migration rebuilds an older book's table from this same text (R-L40, R-L66). */
export const NET_CLAIM_MOVES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS payroll_net_claim_moves (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  claim_id              TEXT NOT NULL REFERENCES payroll_net_claims(id),
  kind                  TEXT NOT NULL CHECK (kind IN ('paid_in','written_off','offset_by_run','provider_carried','refunded','set_off','set_off_undo')),
  amount_minor          INTEGER NOT NULL CHECK (amount_minor > 0),
  -- NULL exactly for a set-off and its undo (Lohn L4, R-L29): they post nothing.
  entry_id              TEXT REFERENCES journal_entry(id),
  run_id                TEXT REFERENCES payroll_net_pay_runs(id),
  wage_journal_post_id  TEXT REFERENCES wage_journal_posts(id),
  journal_line_id       TEXT,
  bank_txn_id           TEXT,
  payer_confirmed       INTEGER NOT NULL DEFAULT 0 CHECK (payer_confirmed IN (0, 1)),
  reason                TEXT,
  actor                 TEXT NOT NULL,
  idempotency_key       TEXT,
  created_at            TEXT NOT NULL,
  -- Lohn L4 (US-Q02.13): the claim whose owed amount a set-off uses, the set-off an undo takes back (UNIQUE: once),
  -- the day either counts from, and the day the person was told (OR 124 Abs. 1).
  from_claim_id         TEXT REFERENCES payroll_net_claims(id),
  undoes_move_id        TEXT UNIQUE REFERENCES payroll_net_claim_moves(id),
  move_date             TEXT,
  declared_on           TEXT,
  -- Lohn L4 (R-L89): the account the move is booked on. NULL on a row from before: it is read from its entry.
  account_id            TEXT REFERENCES account(id),
  CHECK ((kind IN ('set_off','set_off_undo')) = (entry_id IS NULL)),
  CHECK ((kind IN ('set_off','set_off_undo')) = (move_date IS NOT NULL)),
  CHECK ((kind = 'set_off') = (from_claim_id IS NOT NULL)),
  CHECK ((kind = 'set_off') = (declared_on IS NOT NULL)),
  CHECK ((kind = 'set_off_undo') = (undoes_move_id IS NOT NULL)),
  CHECK (from_claim_id IS NULL OR from_claim_id <> claim_id)
);`;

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

${NET_PAY_RUNS_TABLE_SQL}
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
  -- US-Q02.21: the transfer the bank sent back which this one pays again, and the entry its money came back with.
  resends_item_id TEXT REFERENCES payroll_net_pay_items(id),
  returned_entry_id TEXT REFERENCES journal_entry(id),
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
-- D281 (loh-run-release): a net-pay run prepared under payroll.run_release_by_other = on, and its release by another
-- person. Both append-only: a request is open while no release row names it; the release row names the run it made.
CREATE TABLE IF NOT EXISTS payroll_net_pay_requests (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  run_month        TEXT NOT NULL,
  bank_account_id  TEXT NOT NULL,
  input_json       TEXT NOT NULL,
  plan_sha256      TEXT NOT NULL,
  total_net_minor  INTEGER NOT NULL,
  file_total_minor INTEGER NOT NULL,
  idempotency_key  TEXT NOT NULL,
  actor            TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_net_pay_requests_by_month
  ON payroll_net_pay_requests (workspace_id, run_month);
CREATE TABLE IF NOT EXISTS payroll_net_pay_releases (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  request_id    TEXT NOT NULL REFERENCES payroll_net_pay_requests(id),
  -- NULL for a withdrawal (kind 'withdraw'): the prepared run was taken back and never paid; or for the release of a
  -- claim-only run (kind 'release', R-L25), whose payroll_net_claim_runs row names the request in request_id.
  run_id        TEXT REFERENCES payroll_net_pay_runs(id),
  actor         TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'release' CHECK (kind IN ('release', 'withdraw')),
  created_at    TEXT NOT NULL,
  UNIQUE (workspace_id, request_id)
);
-- Lohn US-Q02.9 (D282 points 10, 12 to 14, slice L1c, r8): a negative net under payroll.negative_net = carry_forward is
-- a CLAIM on the person, posted as two lines of a run's own entry (1140 debit, 2260 credit): a net-pay run's, or a
-- claim-only run's when the list wires nothing (payroll.claim_only_list = post, R-L21). ONE claim head per person and
-- month; it holds no amount and no state, and its kind is read from the exit date. The state is read from the ledger
-- over the standing lines and moves (each standing while its entry is live now, isLiveNow, ledger/reversalChain.ts):
-- claimed = the lines; the person's money = paid_in + offset_by_run + provider_carried - refunded; owed = max(0, money
-- - claimed); open = max(0, claimed - money - written off); excess write-off = max(0, written off - max(0, claimed -
-- money)) (R-L20).
CREATE TABLE IF NOT EXISTS payroll_net_claims (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  employee_id   TEXT NOT NULL REFERENCES employee(id),
  claim_month   TEXT NOT NULL,
  rf_reference  TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (workspace_id, employee_id, claim_month),
  UNIQUE (workspace_id, rf_reference)
);
CREATE INDEX IF NOT EXISTS payroll_net_claims_by_month
  ON payroll_net_claims (workspace_id, claim_month);
-- The claim-only run (R-L21, R-L25): a list with no transfer but a negative net posts ONE entry «Nettolöhne YYYY-MM»
-- holding only the two claim lines. No pain file, no bank line, no item; it stands while its entry is live now and
-- counts as a run of its month. request_id names the prepared request a release made it from (D281). Hand-off only
-- (R-L38): an in-house run writes its own payroll_net_pay_runs row, so this table has no source and no in-house link.
CREATE TABLE IF NOT EXISTS payroll_net_claim_runs (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  run_month             TEXT NOT NULL,
  entry_id              TEXT NOT NULL REFERENCES journal_entry(id),
  run_kind              TEXT NOT NULL DEFAULT 'regular' CHECK (run_kind IN (${sqlList(CLAIM_RUN_KINDS)})),
  supplementary_reason  TEXT,
  request_id            TEXT REFERENCES payroll_net_pay_requests(id),
  idempotency_key       TEXT NOT NULL,
  actor                 TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  CHECK ((run_kind = 'supplementary') = (supplementary_reason IS NOT NULL)),
  UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS payroll_net_claim_runs_by_month
  ON payroll_net_claim_runs (workspace_id, run_month);
-- Per run and person: the negative net the run carried in its own entry (run_entry_id). EXACTLY ONE of run_id (a
-- net-pay run) and claim_run_id (a claim-only run) names the run.
CREATE TABLE IF NOT EXISTS payroll_net_claim_lines (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  claim_id      TEXT NOT NULL REFERENCES payroll_net_claims(id),
  employee_id   TEXT NOT NULL REFERENCES employee(id),
  line_kind     TEXT NOT NULL DEFAULT 'negative_net' CHECK (line_kind IN ('negative_net','catchup')),
  run_id        TEXT REFERENCES payroll_net_pay_runs(id),
  claim_run_id  TEXT REFERENCES payroll_net_claim_runs(id),
  run_entry_id  TEXT NOT NULL REFERENCES journal_entry(id),
  net_minor     INTEGER NOT NULL CHECK (net_minor < 0),
  created_at    TEXT NOT NULL,
  CHECK ((run_id IS NULL) <> (claim_run_id IS NULL)),
  UNIQUE (workspace_id, run_id, employee_id),
  UNIQUE (workspace_id, claim_run_id, employee_id)
);
CREATE INDEX IF NOT EXISTS payroll_net_claim_lines_by_claim
  ON payroll_net_claim_lines (workspace_id, claim_id);
-- The settlements of a claim, each tied to the entry that carries its 1140 line (provider_carried: the provider's wage
-- journal entry and its line). offset_by_run is written only by a run (L4).
${NET_CLAIM_MOVES_TABLE_SQL}
CREATE INDEX IF NOT EXISTS payroll_net_claim_moves_by_claim
  ON payroll_net_claim_moves (workspace_id, claim_id);
CREATE INDEX IF NOT EXISTS payroll_net_claim_moves_by_entry
  ON payroll_net_claim_moves (workspace_id, entry_id);
${appendOnly('payroll_net_claims')}
${appendOnly('payroll_net_claim_runs')}
${appendOnly('payroll_net_claim_lines')}
${appendOnly('payroll_net_claim_moves')}
${appendOnly('payroll_payout_profiles')}
${appendOnly('payroll_net_pay_runs')}
${appendOnly('payroll_net_pay_items')}
${appendOnly('payroll_advances')}
${appendOnly('payroll_advance_offsets')}
${appendOnly('payroll_net_pay_claims')}
${appendOnly('payroll_slips')}
${appendOnly('payroll_net_pay_requests')}
${appendOnly('payroll_net_pay_releases')}
`;
