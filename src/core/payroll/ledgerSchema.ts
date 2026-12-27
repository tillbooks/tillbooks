/**
 * Q01 (Lohn im Hauptbuch, D242): the side tables the wage journal and the payroll settlements keep.
 *
 * Every table is AGGREGATE bookkeeping about a posting, never a person's pay (the A34 minimisation rule,
 * `handoffSchema.ts`): which provider file is the posting's Beleg, which wage month it books, which project a
 * wage line belongs to (a reporting dimension, exactly like `vendor_bill.project_id`), and which insurer or tax
 * office statement a settlement posted. The amounts live on the A02 entry (P3).
 *
 * NEW TABLES, joined into `PAYROLL_HANDOFF_SCHEMA_SQL` (and so into SCHEMA_SQL, IF NOT EXISTS): no
 * SCHEMA_GENERATION move, no column added to the A34 tables. `workspace_id` on every row (§H-TENANT).
 *
 * APPEND-ONLY, enforced by BEFORE triggers (§H-AUDIT), like the A34 tables: a posting is corrected by its
 * reversing entry, never by rewriting what was recorded about it.
 */

export const PAYROLL_LEDGER_SCHEMA_SQL = `
-- lo-use-file-gate (Fix): the provider's wage file, linked at upload to this record so E00 reads it back
-- only under the personnel right (files.ts, payroll.wage_file_gate). One row per stored file.
CREATE TABLE IF NOT EXISTS payroll_wage_files (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  file_id       TEXT NOT NULL REFERENCES stored_file(id),
  sha256        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_wage_files_by_file ON payroll_wage_files (workspace_id, file_id);

-- lo-use-wage-month, lo-use-source-beleg: per wage journal posting, the wage month it books (NULL means the
-- month of entry_date, the A34 rule) and the provider file that is its Beleg.
CREATE TABLE IF NOT EXISTS wage_journal_post_detail (
  wage_journal_post_id TEXT PRIMARY KEY REFERENCES wage_journal_posts(id),
  workspace_id         TEXT NOT NULL REFERENCES workspace(id),
  wage_month           TEXT,
  source_file_id       TEXT REFERENCES stored_file(id),
  entry_description    TEXT,
  created_at           TEXT NOT NULL
);

-- lo-use-project: the project of a wage line (journal_line has no project column; B03 reads project cost
-- from tagged records, this is the wage journal's tag). The line's net debit in Rappen, never per person.
CREATE TABLE IF NOT EXISTS wage_journal_line_project (
  id                   TEXT PRIMARY KEY,
  workspace_id         TEXT NOT NULL REFERENCES workspace(id),
  wage_journal_post_id TEXT NOT NULL REFERENCES wage_journal_posts(id),
  line_index           INTEGER NOT NULL,
  project_id           TEXT NOT NULL REFERENCES project(id),
  account_id           TEXT NOT NULL REFERENCES account(id),
  debit_minor          INTEGER NOT NULL DEFAULT 0,
  credit_minor         INTEGER NOT NULL DEFAULT 0,
  entry_date           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wage_journal_line_project_by_project
  ON wage_journal_line_project (workspace_id, project_id);

-- lo-use-settlement and its siblings: one row per posted payroll settlement (an insurer's bill or year-end
-- statement, the Quellensteuer remittance or correction, an EO / Taggeld or Kurzarbeit refund).
CREATE TABLE IF NOT EXISTS payroll_settlements (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  kind              TEXT NOT NULL CHECK (kind IN ('insurer_bill','insurer_final','qst_remittance','qst_correction','eo_refund','kae_refund')),
  insurer           TEXT,
  contact_id        TEXT REFERENCES contact(id),
  period            TEXT,
  posted_entry_id   TEXT NOT NULL REFERENCES journal_entry(id),
  entry_date        TEXT NOT NULL,
  statement_file_id TEXT REFERENCES stored_file(id),
  actor             TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_settlements_by_workspace ON payroll_settlements (workspace_id, entry_date);

-- D296 (A24 US-A24.9, code critic 19.12.2026 F1, F2): under \`payroll.gl_detail = summary\` a caller's text that must
-- stay audited leaves the entry text (read_books reads the entry) and is MOVED here, never dropped: a wage journal
-- reversal's reason, and a settlement's own description. Read back through the payroll read verbs under the payroll
-- field map (\`fieldMap.ts\`): a caller without \`hr.payroll\` reads it withheld. Written only under \`summary\`; under
-- \`per_person\` the text rides the entry as before.
CREATE TABLE IF NOT EXISTS wage_journal_reversal_detail (
  reversal_entry_id    TEXT PRIMARY KEY REFERENCES journal_entry(id),
  workspace_id         TEXT NOT NULL REFERENCES workspace(id),
  wage_journal_post_id TEXT NOT NULL REFERENCES wage_journal_posts(id),
  reason               TEXT NOT NULL,
  actor                TEXT NOT NULL,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS wage_journal_reversal_detail_by_post ON wage_journal_reversal_detail (workspace_id, wage_journal_post_id);

CREATE TABLE IF NOT EXISTS payroll_settlement_detail (
  payroll_settlement_id TEXT PRIMARY KEY REFERENCES payroll_settlements(id),
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  description           TEXT NOT NULL,
  actor                 TEXT NOT NULL,
  created_at            TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS payroll_wage_files_no_update BEFORE UPDATE ON payroll_wage_files
BEGIN SELECT RAISE(ABORT, 'payroll_wage_file_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_wage_files_no_delete BEFORE DELETE ON payroll_wage_files
BEGIN SELECT RAISE(ABORT, 'payroll_wage_file_immutable'); END;
CREATE TRIGGER IF NOT EXISTS wage_journal_post_detail_no_update BEFORE UPDATE ON wage_journal_post_detail
BEGIN SELECT RAISE(ABORT, 'wage_journal_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS wage_journal_post_detail_no_delete BEFORE DELETE ON wage_journal_post_detail
BEGIN SELECT RAISE(ABORT, 'wage_journal_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS wage_journal_line_project_no_update BEFORE UPDATE ON wage_journal_line_project
BEGIN SELECT RAISE(ABORT, 'wage_journal_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS wage_journal_line_project_no_delete BEFORE DELETE ON wage_journal_line_project
BEGIN SELECT RAISE(ABORT, 'wage_journal_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_settlements_no_update BEFORE UPDATE ON payroll_settlements
BEGIN SELECT RAISE(ABORT, 'payroll_settlement_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_settlements_no_delete BEFORE DELETE ON payroll_settlements
BEGIN SELECT RAISE(ABORT, 'payroll_settlement_immutable'); END;
CREATE TRIGGER IF NOT EXISTS wage_journal_reversal_detail_no_update BEFORE UPDATE ON wage_journal_reversal_detail
BEGIN SELECT RAISE(ABORT, 'wage_journal_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS wage_journal_reversal_detail_no_delete BEFORE DELETE ON wage_journal_reversal_detail
BEGIN SELECT RAISE(ABORT, 'wage_journal_post_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_settlement_detail_no_update BEFORE UPDATE ON payroll_settlement_detail
BEGIN SELECT RAISE(ABORT, 'payroll_settlement_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_settlement_detail_no_delete BEFORE DELETE ON payroll_settlement_detail
BEGIN SELECT RAISE(ABORT, 'payroll_settlement_immutable'); END;

-- Q03 (D242): the payroll accruals (13th salary, holidays), each an A38 accrual pair; the declared bases.

CREATE TABLE IF NOT EXISTS payroll_accrual_bases (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  wage_month    TEXT NOT NULL,
  basis_minor   INTEGER NOT NULL CHECK (basis_minor >= 0),
  actor         TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_accrual_bases_by_month ON payroll_accrual_bases (workspace_id, wage_month);

CREATE TABLE IF NOT EXISTS payroll_accruals (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  kind          TEXT NOT NULL CHECK (kind IN ('thirteenth','holiday')),
  period        TEXT NOT NULL,
  accrual_id    TEXT NOT NULL REFERENCES accrual(id),
  entry_id      TEXT NOT NULL REFERENCES journal_entry(id),
  amount_minor  INTEGER NOT NULL,
  actor         TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_accruals_by_period ON payroll_accruals (workspace_id, kind, period);

CREATE TRIGGER IF NOT EXISTS payroll_accrual_bases_no_update BEFORE UPDATE ON payroll_accrual_bases
BEGIN SELECT RAISE(ABORT, 'payroll_accrual_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_accrual_bases_no_delete BEFORE DELETE ON payroll_accrual_bases
BEGIN SELECT RAISE(ABORT, 'payroll_accrual_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_accruals_no_update BEFORE UPDATE ON payroll_accruals
BEGIN SELECT RAISE(ABORT, 'payroll_accrual_immutable'); END;
CREATE TRIGGER IF NOT EXISTS payroll_accruals_no_delete BEFORE DELETE ON payroll_accruals
BEGIN SELECT RAISE(ABORT, 'payroll_accrual_immutable'); END;
`;
