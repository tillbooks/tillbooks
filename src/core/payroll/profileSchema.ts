/**
 * Q04, Lohnstammdaten: the two append-only tables this capability owns.
 *
 * OWNERSHIP. E02's `employee` and `absence` tables belong to area 10 and are never rewritten here. Every
 * payroll field lives in Q04's own table, keyed by the employee id; the payroll side of an absence lives in
 * a side table keyed by the absence id.
 *
 * `payroll_profile` IS VERSIONED (lo-emp-dated). Each write appends a full snapshot with its `valid_from`;
 * the current profile is the newest version with `valid_from <= today` (ties: the later row). The past
 * stays readable, which is what an EMA mutation and an auditor need. `data` is the snapshot as JSON (the
 * field list is single-sourced in `profileFields.ts`); `personnel_number` is a column so its uniqueness is
 * one indexed query.
 *
 * `payroll_absence_detail` carries the continued-pay and incapacity percentages of an absence (lo-abs-payroll),
 * one row per write, the newest counts.
 *
 * NEW TABLES (not `ADDITIVE_COLUMNS`): they join `SCHEMA_SQL` for the fresh-database path (no generation bump),
 * both carry `workspace_id` (§H-TENANT), and BEFORE triggers make them append-only for every path (§H-AUDIT),
 * the `handoffSchema.ts` precedent. No money column: Q04 posts nothing.
 */

export const PAYROLL_PROFILE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS payroll_profile (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  employee_id       TEXT NOT NULL REFERENCES employee(id),
  valid_from        TEXT NOT NULL,
  personnel_number  TEXT,
  data              TEXT NOT NULL,
  idempotency_key   TEXT,
  actor             TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  working_time      TEXT
);
CREATE INDEX IF NOT EXISTS payroll_profile_by_employee
  ON payroll_profile (workspace_id, employee_id, valid_from DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS payroll_profile_by_number
  ON payroll_profile (workspace_id, personnel_number);

CREATE TABLE IF NOT EXISTS payroll_absence_detail (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  absence_id         TEXT NOT NULL REFERENCES absence(id),
  continued_pay_pct  INTEGER,
  incapacity_pct     INTEGER,
  idempotency_key    TEXT,
  actor              TEXT NOT NULL,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS payroll_absence_detail_by_absence
  ON payroll_absence_detail (workspace_id, absence_id, created_at DESC);

-- §H-AUDIT: a profile version and an absence detail are never edited or deleted. A change is a new row.
CREATE TRIGGER IF NOT EXISTS payroll_profile_no_update
BEFORE UPDATE ON payroll_profile
BEGIN
  SELECT RAISE(ABORT, 'payroll_profile_immutable');
END;

CREATE TRIGGER IF NOT EXISTS payroll_profile_no_delete
BEFORE DELETE ON payroll_profile
BEGIN
  SELECT RAISE(ABORT, 'payroll_profile_immutable');
END;

CREATE TRIGGER IF NOT EXISTS payroll_absence_detail_no_update
BEFORE UPDATE ON payroll_absence_detail
BEGIN
  SELECT RAISE(ABORT, 'payroll_absence_detail_immutable');
END;

CREATE TRIGGER IF NOT EXISTS payroll_absence_detail_no_delete
BEFORE DELETE ON payroll_absence_detail
BEGIN
  SELECT RAISE(ABORT, 'payroll_absence_detail_immutable');
END;
`;
