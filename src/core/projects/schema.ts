/**
 * B00's two tables, kept in B00's own module and concatenated onto `SCHEMA_SQL` at the store, the
 * pattern A14/A19/A24/G00/C00/E00 established: a capability's DDL sits beside the code that writes
 * it, so concurrent capability branches never all edit one long string in `store/schema.ts`.
 *
 * NO CHECK CONSTRAINT on `status`, matching the §D0 convention: the enum lives at the single §H-ENUM
 * source (`enums.ts`), validated at the verb boundary, so the transition table stays in exactly one
 * place. A CHECK here would be a second enumeration point, which §6b forbids.
 *
 * Money columns are integer Rappen (P2): `budget_minor` is the budget in the project's own currency,
 * and for a non-base currency `budget_base_minor` + `fx_rate` snapshot the §H-FX conversion made at
 * creation (or at the budget/currency edit that re-snapshotted it). Base-currency projects leave
 * both NULL: a stored base figure equal to the transaction figure would be a second copy that could
 * drift.
 *
 * `parent_id` is a self-FK with NO cascade: the engine refuses deleting a parent that has children
 * (`has_children`), and the cycle guard lives in the verb, where it can name the offending id.
 */

export const PROJECTS_SCHEMA_SQL = `
-- B00: the project master. status is draft|active|on_hold|closed (validated in enums.ts, never a
-- CHECK). code is the human handle, unique per workspace (enforced by index, raced by the engine's
-- own read so the rejection is a stable code_taken rather than a driver throw).
CREATE TABLE IF NOT EXISTS project (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  code              TEXT NOT NULL,
  name              TEXT NOT NULL,
  contact_id        TEXT NOT NULL REFERENCES contact(id),
  status            TEXT NOT NULL DEFAULT 'draft',
  currency          TEXT NOT NULL,
  budget_minor      INTEGER NOT NULL DEFAULT 0,
  budget_hours      INTEGER NOT NULL DEFAULT 0,
  budget_base_minor INTEGER,
  fx_rate           TEXT,
  starts_on         TEXT,
  ends_on           TEXT,
  parent_id         TEXT REFERENCES project(id),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS project_code_per_workspace
ON project (workspace_id, code);

-- B00: phases and their milestones. A milestone is a phase with milestone_on set; done_at records
-- when it was marked reached. Budgets are planning aids (a phase sum exceeding the project budget
-- warns, never blocks).
CREATE TABLE IF NOT EXISTS project_phase (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  project_id    TEXT NOT NULL REFERENCES project(id),
  name          TEXT NOT NULL,
  sort          INTEGER NOT NULL DEFAULT 0,
  budget_minor  INTEGER NOT NULL DEFAULT 0,
  budget_hours  INTEGER NOT NULL DEFAULT 0,
  milestone_on  TEXT,
  done_at       TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS project_phase_by_project
ON project_phase (workspace_id, project_id, sort);
`;

/**
 * D239 (area 09, B00): the project record's new fields, ADDITIVE so an existing book widens in place. Every one is
 * NULL (or 0) on a row from before, and NULL reads as today's behaviour:
 * - `billing_method` (pj-proj-billing-method): `hourly`, `fixed` or `none`; NULL is `projects.default_billing_method`
 *   at creation, and B02 reads NULL as `hourly`. `fixed_fee_minor` (pj-proj-fixed-fee): the agreed fee in Rappen.
 * - `kind` (pj-proj-internal): `client` or `internal`; NULL is `client`. An internal project is never billed.
 * - `budget_minutes` (pj-bud-hours): the hours budget to the minute (7.5 h is 450); NULL reads `budget_hours * 60`.
 * - `manager_user_id` (pj-proj-manager), `description` (pj-proj-notes), `customer_reference` (pj-proj-reference),
 *   `contact_person_id` (pj-task-contact-person), `is_template` (pj-proj-template), `source_quote_id`
 *   (pj-proj-from-quote), `cost_center_id` (pj-use-posting).
 * - `project_phase.fee_minor` (pj-bill-milestone): the phase's fee, billed at its milestone; `budget_minutes`: the
 *   phase's estimate to the minute (pj-proj-package).
 */
export const PROJECT_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'project', column: 'billing_method', ddl: 'billing_method TEXT' },
  { table: 'project', column: 'fixed_fee_minor', ddl: 'fixed_fee_minor INTEGER' },
  // US-B00.15 (projekte-2): the Kostendach of a project billed by the hour, net, in its currency; NULL is none.
  { table: 'project', column: 'ceiling_minor', ddl: 'ceiling_minor INTEGER' },
  { table: 'project', column: 'kind', ddl: 'kind TEXT' },
  { table: 'project', column: 'budget_minutes', ddl: 'budget_minutes INTEGER' },
  { table: 'project', column: 'manager_user_id', ddl: 'manager_user_id TEXT' },
  { table: 'project', column: 'description', ddl: 'description TEXT' },
  { table: 'project', column: 'customer_reference', ddl: 'customer_reference TEXT' },
  { table: 'project', column: 'contact_person_id', ddl: 'contact_person_id TEXT' },
  { table: 'project', column: 'is_template', ddl: 'is_template INTEGER NOT NULL DEFAULT 0' },
  { table: 'project', column: 'source_quote_id', ddl: 'source_quote_id TEXT' },
  { table: 'project', column: 'cost_center_id', ddl: 'cost_center_id TEXT' },
  { table: 'project_phase', column: 'fee_minor', ddl: 'fee_minor INTEGER' },
  { table: 'project_phase', column: 'budget_minutes', ddl: 'budget_minutes INTEGER' },
];

/**
 * D239 (area 09, B00): who works on a project and which activities it allows (pj-task-team, pj-task-scope,
 * pj-task-assign). Planning rows, no money: a member row and an activity row are inserted and deleted, never updated.
 */
export const PROJECT_TEAM_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS project_member (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  project_id    TEXT NOT NULL REFERENCES project(id),
  user_id       TEXT NOT NULL,
  added_at      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, user_id)
);
CREATE TABLE IF NOT EXISTS project_activity (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  project_id    TEXT NOT NULL REFERENCES project(id),
  item_id       TEXT NOT NULL,
  billable      INTEGER NOT NULL DEFAULT 1,
  added_at      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, item_id)
);
-- D239 pj-perm-reopen: who reopened a closed project, when and why. Append-only.
CREATE TABLE IF NOT EXISTS project_reopen_log (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  project_id    TEXT NOT NULL REFERENCES project(id),
  reason        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS project_reopen_log_no_update BEFORE UPDATE ON project_reopen_log
BEGIN SELECT RAISE(ABORT, 'project_reopen_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS project_reopen_log_no_delete BEFORE DELETE ON project_reopen_log
BEGIN SELECT RAISE(ABORT, 'project_reopen_log is append-only'); END;
-- US-B00.13 (M-P3): what a project's budget was and what it became, one row per change (JSON {field:[from,to]}).
-- Append-only; it goes only with a draft project that is deleted as a whole.
CREATE TABLE IF NOT EXISTS project_budget_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  project_id    TEXT NOT NULL REFERENCES project(id),
  changes       TEXT NOT NULL,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_budget_change_by_project ON project_budget_change (workspace_id, project_id, at);
CREATE TRIGGER IF NOT EXISTS project_budget_change_no_update BEFORE UPDATE ON project_budget_change
BEGIN SELECT RAISE(ABORT, 'project_budget_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS project_budget_change_no_delete BEFORE DELETE ON project_budget_change
WHEN EXISTS (SELECT 1 FROM project p WHERE p.id = OLD.project_id AND p.status <> 'draft')
BEGIN SELECT RAISE(ABORT, 'project_budget_change is append-only'); END;
-- US-B00.14 (projekte-3): extra work agreed later, beside the first budget. A row is never edited: it is taken back
-- once, with a reason, and stays. Amount net in the project's currency. It goes only with a deleted draft project.
CREATE TABLE IF NOT EXISTS project_addition (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  project_id       TEXT NOT NULL REFERENCES project(id),
  phase_id         TEXT REFERENCES project_phase(id),
  title            TEXT NOT NULL,
  reason           TEXT,
  agreed_on        TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  minutes          INTEGER NOT NULL,
  raises_ceiling   INTEGER NOT NULL,
  document_id      TEXT,
  created_at       TEXT NOT NULL,
  created_by       TEXT NOT NULL,
  withdrawn_at     TEXT,
  withdrawn_by     TEXT,
  withdrawn_reason TEXT
);
CREATE INDEX IF NOT EXISTS project_addition_by_project ON project_addition (workspace_id, project_id, agreed_on);
CREATE TRIGGER IF NOT EXISTS project_addition_only_withdrawn BEFORE UPDATE ON project_addition
WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL
  OR NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.project_id IS NOT OLD.project_id OR NEW.phase_id IS NOT OLD.phase_id
  OR NEW.title IS NOT OLD.title OR NEW.reason IS NOT OLD.reason OR NEW.agreed_on IS NOT OLD.agreed_on OR NEW.amount_minor IS NOT OLD.amount_minor
  OR NEW.minutes IS NOT OLD.minutes OR NEW.raises_ceiling IS NOT OLD.raises_ceiling OR NEW.document_id IS NOT OLD.document_id
  OR NEW.created_at IS NOT OLD.created_at OR NEW.created_by IS NOT OLD.created_by
BEGIN SELECT RAISE(ABORT, 'project_addition is only taken back, never edited'); END;
CREATE TRIGGER IF NOT EXISTS project_addition_no_delete BEFORE DELETE ON project_addition
WHEN EXISTS (SELECT 1 FROM project p WHERE p.id = OLD.project_id AND p.status <> 'draft')
BEGIN SELECT RAISE(ABORT, 'project_addition is append-only'); END;

-- US-B00.16: what is still to come on a project or a phase, said on one day. The newest counts, none is edited.
CREATE TABLE IF NOT EXISTS project_estimate (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  project_id        TEXT NOT NULL REFERENCES project(id),
  phase_id          TEXT REFERENCES project_phase(id),
  estimated_on      TEXT NOT NULL,
  minutes           INTEGER,
  hourly_minor      INTEGER,
  cost_minor        INTEGER,
  -- The cost beside the time that stood on the project when cost_minor was typed.
  other_then_minor  INTEGER,
  note              TEXT,
  cleared           INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  created_by        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_estimate_by_project ON project_estimate (workspace_id, project_id, estimated_on);
CREATE TRIGGER IF NOT EXISTS project_estimate_no_update BEFORE UPDATE ON project_estimate
BEGIN SELECT RAISE(ABORT, 'project_estimate is never edited, a newer one counts'); END;
CREATE TRIGGER IF NOT EXISTS project_estimate_no_delete BEFORE DELETE ON project_estimate
WHEN EXISTS (SELECT 1 FROM project p WHERE p.id = OLD.project_id AND p.status <> 'draft')
BEGIN SELECT RAISE(ABORT, 'project_estimate is append-only'); END;
`;
