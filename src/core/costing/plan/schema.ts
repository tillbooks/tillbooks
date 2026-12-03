/**
 * D239 (area 09), the PLANNING inputs of a project's budget and of a person's capacity: three small tables beside
 * the code that writes them (`./plan.ts`), spread into `SCHEMA_SQL` at the store in one line. They hold what a person
 * DECIDES (a budget per month, per activity or person, an alert share, a cap, a weekly capacity). The B03 read model
 * one directory up still owns no table and writes nothing: these rows are inputs it reads, like the budget on B00's
 * `project` row.
 *
 * No money posts from here and no figure is cached. `budget_minor` on a split is in the PROJECT's currency, like the
 * project and phase budgets, and is converted for the comparison with the project's own §H-FX snapshot.
 *
 * No foreign key on `project_id`: B00's draft delete must not trip over a planning row, and the verbs check the
 * project exists in this tenant. NULL in a policy column means "follow the workspace setting" (D172).
 */

export const COSTING_PLAN_SCHEMA_SQL = `
-- D239 pj-bud-monthly, pj-bud-expenses, pj-bud-split, pj-bud-alert, pj-bud-cap: one project's own answers. NULL
-- follows the workspace setting (projects.budget_period, projects.budget_includes_costs, projects.budget_split,
-- projects.budget_alert_bp, projects.budget_cap).
CREATE TABLE IF NOT EXISTS project_budget_policy (
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  project_id      TEXT NOT NULL,
  period          TEXT,
  includes_costs  TEXT,
  split_by        TEXT,
  alert_bp        INTEGER,
  cap             TEXT,
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id)
);

-- D239 pj-bud-split: a budget per activity (a D00 service item) or per person (a member id) on one project.
CREATE TABLE IF NOT EXISTS project_budget_split (
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  project_id      TEXT NOT NULL,
  dimension       TEXT NOT NULL,
  ref_id          TEXT NOT NULL,
  budget_minutes  INTEGER NOT NULL DEFAULT 0,
  budget_minor    INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, project_id, dimension, ref_id)
);

-- D239 pj-plan-capacity: a person's weekly capacity in minutes. No row: projects.weekly_capacity_minutes.
CREATE TABLE IF NOT EXISTS person_capacity (
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  user_id         TEXT NOT NULL,
  weekly_minutes  INTEGER NOT NULL,
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
`;
