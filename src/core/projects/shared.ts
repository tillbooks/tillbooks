/**
 * B00's shared internals: the phase row shape and its one mapper, in a dependency-free leaf module
 * so `projects.ts` (which embeds phases in `getProject`) and `phases.ts` (which writes them) both
 * import DOWN and the module graph stays acyclic (the A25 `shared.ts` pattern).
 */

export interface PhaseRow {
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  sort: number;
  budget_minor: number;
  budget_hours: number;
  milestone_on: string | null;
  done_at: string | null;
  created_at: string;
  updated_at: string;
  /** D239 (pj-bill-milestone): the phase's fee in Rappen; NULL is none. */
  fee_minor?: number | null;
  /** D239 (pj-bud-hours, pj-proj-package): the phase's hours to the minute; NULL reads `budget_hours * 60`. */
  budget_minutes?: number | null;
}

/**
 * D239 (pj-bud-hours): the hours budget of a project or phase in MINUTES, the one reader every budget figure uses
 * (7.5 hours is 450). A row from before the column holds whole hours only, so NULL reads `budget_hours * 60`.
 */
export function budgetMinutesOf(row: { budget_minutes?: number | null; budget_hours: number }): number {
  return typeof row.budget_minutes === 'number' ? row.budget_minutes : row.budget_hours * 60;
}

/** Decimal hours from minutes, two places at most (450 is 7.5), the shape every verb answers `budgetHours` in. */
export function hoursOfMinutes(minutes: number): number {
  return Math.round((minutes / 60) * 100) / 100;
}

export function mapPhase(row: PhaseRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    name: row.name,
    sort: row.sort,
    budgetMinor: row.budget_minor,
    budgetHours: hoursOfMinutes(budgetMinutesOf(row)),
    budgetMinutes: budgetMinutesOf(row),
    feeMinor: row.fee_minor ?? null,
    milestoneOn: row.milestone_on,
    doneAt: row.done_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
