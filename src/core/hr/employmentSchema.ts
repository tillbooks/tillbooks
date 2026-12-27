/**
 * The employments of a person (Q04, L5 slice A; `docs/planning/lane-rulings/lohn-l5/paper-5/settlement-paper-5.md` §1.1).
 *
 * One row per change of the two dates of the employee record, in the order it was made (`seq`), never updated or
 * deleted. A row is either a change of the dates (`starts_on`, `ends_on`, with the word `employment_change` that says
 * what it means, or NULL) or the whole list of employments a person gave (`list_json`, with `changes_json`); a list row
 * carries the dates of its newest employment, so the newest row always holds the dates of the record. What the rows mean
 * is worked out in one place, `employments.ts`. `entered_on` is the Swiss day it was entered, NULL where nobody knows it
 * (the dates a book already held when it was upgraded). Written in the transaction that writes `employee.starts_on` and `ends_on`.
 */
export const EMPLOYMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS employee_employment_entry (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  employee_id       TEXT NOT NULL REFERENCES employee(id),
  seq               INTEGER NOT NULL CHECK (seq > 0),
  entered_on        TEXT,
  starts_on         TEXT NOT NULL,
  ends_on           TEXT,
  employment_change TEXT CHECK (employment_change IS NULL OR employment_change IN ('corrected', 'new', 'called_off')),
  list_json         TEXT,
  changes_json      TEXT,
  entered_by        TEXT,
  entered_at        TEXT NOT NULL,
  UNIQUE (workspace_id, employee_id, seq),
  CHECK (list_json IS NULL OR employment_change IS NULL),
  CHECK ((list_json IS NULL) = (changes_json IS NULL))
);

CREATE TRIGGER IF NOT EXISTS employee_employment_entry_no_update
BEFORE UPDATE ON employee_employment_entry
BEGIN
  SELECT RAISE(ABORT, 'employee_employment_entry_append_only');
END;

CREATE TRIGGER IF NOT EXISTS employee_employment_entry_no_delete
BEFORE DELETE ON employee_employment_entry
BEGIN
  SELECT RAISE(ABORT, 'employee_employment_entry_append_only');
END;
`;
