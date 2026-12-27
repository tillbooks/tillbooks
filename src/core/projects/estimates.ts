/**
 * B00 US-B00.16 (projekte-4): WHAT IS STILL TO COME. A project lead types «12 hours more», and the budget readers answer
 * what the project costs in the end (`costing/forecast.ts`).
 *
 * An estimate is one sentence about one day: from the end of `estimatedOn` so many hours, or so much other cost, or both,
 * are still to come, for the whole project or for one phase. Hours and cost are two statements: the newest one about each
 * counts, so a word about the material never wipes the hours. None is ever edited or deleted, so «what did we think in
 * March» stays readable; `clear` says that there is no estimate any more.
 *
 * Costs are net, in the workspace BASE currency, as every budget actual is. Planning rows: nothing here posts. §H-TENANT on
 * every statement.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { hoursOfMinutes } from './shared.js';

export interface EstimateRow {
  id: string;
  project_id: string;
  phase_id: string | null;
  estimated_on: string;
  /** Minutes still to come after that day; null when nothing was said about hours. */
  minutes: number | null;
  /** Value of one of these hours in base Rappen, where the person stated one. */
  hourly_minor: number | null;
  /** Other cost still to come, base Rappen; null when nothing was said about it. */
  cost_minor: number | null;
  /** The cost beside the time that stood on the project when `cost_minor` was typed, base Rappen (`costing/forecast.ts`). */
  other_then_minor: number | null;
  note: string | null;
  cleared: number;
  created_at: string;
  created_by: string;
}

export function mapEstimate(row: EstimateRow) {
  return {
    id: row.id,
    projectId: row.project_id,
    phaseId: row.phase_id,
    estimatedOn: row.estimated_on,
    ...(row.cleared === 1
      ? { cleared: true }
      : { hours: row.minutes === null ? null : hoursOfMinutes(row.minutes), minutes: row.minutes, hourlyMinor: row.hourly_minor, costMinor: row.cost_minor }),
    note: row.note,
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

/** Every estimate of a project, the newest first. */
export function estimateRows(ctx: WorkspaceContext, projectId: string): EstimateRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM project_estimate WHERE workspace_id = ? AND project_id = ? ORDER BY estimated_on DESC, created_at DESC, rowid DESC')
    .all(ctx.workspaceId, projectId) as EstimateRow[];
}

/**
 * The estimate of the hours or of the cost that counts on `through` (null: today), for the whole project (`phaseId` null) or
 * for one phase: the newest that says something about it, unless a later one cleared them.
 */
export function estimateIn(rows: readonly EstimateRow[], about: 'minutes' | 'cost_minor', phaseId: string | null, through: string | null): EstimateRow | null {
  const newest = rows.find((r) => r.phase_id === phaseId && (through === null || r.estimated_on <= through) && (r.cleared === 1 || r[about] !== null));
  return newest === undefined || newest.cleared === 1 ? null : newest;
}

export interface SetEstimateInput {
  projectId?: string;
  phaseId?: string;
  /** Decimal hours still to come, to the minute (7.5). */
  hours?: number;
  hourlyMinor?: number;
  costMinor?: number;
  estimatedOn?: string;
  note?: string;
  clear?: boolean;
  idempotencyKey?: string;
}

const MAX_HOURS = 1_000_000;
const amount = (value: unknown): boolean => value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);

/**
 * Say what is still to come. `otherCostNow` answers the cost beside the time that stands on the project now (the costing
 * module hands it in, which reads this one).
 */
export function setEstimate(ctx: WorkspaceContext, input: SetEstimateInput, otherCostNow: (projectId: string) => Result<{ minor: number }>): Result {
  const clear = input.clear === true;
  if (input.clear !== undefined && typeof input.clear !== 'boolean') return err('invalid_input', { field: 'clear' });
  let minutes: number | null = null;
  if (input.hours !== undefined) {
    minutes = typeof input.hours === 'number' && Number.isFinite(input.hours) ? Math.round(input.hours * 60) : Number.NaN;
    if (!(minutes >= 0 && input.hours <= MAX_HOURS && Math.abs(minutes - input.hours * 60) < 1e-6)) return err('invalid_input', { field: 'hours' });
  }
  if (!amount(input.costMinor)) return err('invalid_input', { field: 'costMinor' });
  if (!amount(input.hourlyMinor) || (input.hourlyMinor !== undefined && minutes === null)) return err('invalid_input', { field: 'hourlyMinor', reason: 'the value of one of the hours stated in hours' });
  if (clear ? minutes !== null || input.costMinor !== undefined : minutes === null && input.costMinor === undefined) {
    return err('invalid_input', { field: 'hours', reason: 'say the hours, the cost or both that are still to come (0 for none), or clear: true alone' });
  }
  if (input.phaseId !== undefined && input.costMinor !== undefined) {
    return err('invalid_input', { field: 'costMinor', reason: 'a phase has hours only: bills and expenses name the project, not its phase' });
  }
  const today = bookToday(ctx);
  const on = input.estimatedOn ?? today;
  if (typeof on !== 'string' || !isCalendarDay(on) || on > today) return err('invalid_input', { field: 'estimatedOn' });

  const run = (): Result => {
    const project = ctx.store.db.prepare('SELECT id, status FROM project WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.projectId) as { id: string; status: string } | undefined;
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    if (input.phaseId !== undefined) {
      const phase = ctx.store.db.prepare('SELECT done_at FROM project_phase WHERE workspace_id = ? AND project_id = ? AND id = ?').get(ctx.workspaceId, project.id, input.phaseId) as { done_at: string | null } | undefined;
      if (phase === undefined) return err('phase_not_found', { phaseId: input.phaseId, projectId: project.id });
      if (phase.done_at !== null && !clear) return err('phase_done', { phaseId: input.phaseId, reason: 'a done phase has nothing more to come' });
    }
    const before = estimateRows(ctx, project.id).find((r) => r.phase_id === (input.phaseId ?? null));
    if (clear && (before === undefined || before.cleared === 1)) return err('estimate_not_found', { projectId: project.id, phaseId: input.phaseId ?? null });
    if (before !== undefined && on < before.estimated_on) {
      return err('estimate_out_of_order', { field: 'estimatedOn', newest: before.estimated_on, reason: 'a newer estimate stands; estimates are said in the order of their days' });
    }
    let then: number | null = null;
    if (input.costMinor !== undefined) {
      const now = otherCostNow(project.id);
      if (!now.ok) return now;
      then = now.minor;
    }
    const id = ctx.ids.next('project_estimate');
    const at = ctx.clock.now();
    const note = typeof input.note === 'string' && input.note.trim().length > 0 ? input.note.trim() : null;
    ctx.store.db
      .prepare(
        `INSERT INTO project_estimate (id, workspace_id, project_id, phase_id, estimated_on, minutes, hourly_minor, cost_minor, other_then_minor, note, cleared, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, project.id, input.phaseId ?? null, on, minutes, input.hourlyMinor ?? null, input.costMinor ?? null, then, note, clear ? 1 : 0, at, ctx.actor);
    ctx.audit.record({ entityKind: 'project', entityId: project.id, action: clear ? 'estimate_clear' : 'estimate_set', actor: ctx.actor, at });
    const row = estimateRows(ctx, project.id).find((r) => r.id === id) as EstimateRow;
    return ok({ estimate: mapEstimate(row), currency: baseCurrencyOf(ctx) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_estimate_set', () => ctx.store.tx(run));
  }
  return ctx.store.tx(run);
}
