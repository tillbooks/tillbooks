/**
 * B00 US-B00.2: phases and milestones. A phase is a planning row under one project; a milestone is a
 * phase carrying `milestone_on`, and `done_at` records the moment it was marked reached.
 *
 * Every phase write resolves the phase THROUGH its project row (never trusting a project id from
 * input) and rejects on a `closed` project with `project_closed`: closed masters are frozen except
 * for the gated reopen (US-B00.5). Budgets are planning aids: a phase sum exceeding the project
 * budget answers `ok` with a `phase_budgets_exceed_project` warning, never a block (spec §2
 * boundary; the project budget is the envelope, the phases are the plan).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { tillTables } from '../store/schemaShape.js';
import { readProject } from './projects.js';
import type { ProjectRow } from './projects.js';
import { mapPhase, budgetMinutesOf } from './shared.js';
import { budgetMinutesFromHours } from './record.js';
import { customerLeavesRecord } from '../sales/customerRecordWas.js';
import { workDayOf } from '../time/day.js';
import type { PhaseRow } from './shared.js';

export type { PhaseRow } from './shared.js';

function readPhase(ctx: WorkspaceContext, phaseId: string): PhaseRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM project_phase WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, phaseId) as PhaseRow | undefined;
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDay(value: unknown): value is string {
  return typeof value === 'string' && ISO_DAY_RE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** The Σ-phase-budgets warning (spec §2, US-B00.2 boundary): advisory, never a block. */
function budgetWarnings(ctx: WorkspaceContext, project: ProjectRow): string[] {
  // US-B00.14: a phase budget holds what was agreed first, so it is compared with the first budget.
  if (project.budget_minor <= 0) return [];
  const sum = ctx.store.db
    .prepare('SELECT COALESCE(SUM(budget_minor), 0) AS total FROM project_phase WHERE workspace_id = ? AND project_id = ?')
    .get(ctx.workspaceId, project.id) as { total: number };
  return sum.total > project.budget_minor ? ['phase_budgets_exceed_project'] : [];
}

export interface AddPhaseInput {
  projectId?: string;
  name?: string;
  sort?: number;
  budgetMinor?: number;
  budgetHours?: number;
  milestoneOn?: string;
  /** D239 pj-bill-milestone: the phase's fee in Rappen, billed when its milestone is done. */
  feeMinor?: number | null;
  idempotencyKey?: string;
}

/** D239: a fee is a non-negative integer of Rappen or null (none). */
function badFee(fee: unknown): boolean {
  return fee !== undefined && fee !== null && (!Number.isInteger(fee) || (fee as number) < 0);
}

export function addPhase(ctx: WorkspaceContext, input: AddPhaseInput): Result {
  if (typeof input.projectId !== 'string' || input.projectId.length === 0) {
    return err('invalid_input', { field: 'projectId' });
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0) return err('invalid_input', { field: 'name' });

  const sort = input.sort ?? 0;
  if (!Number.isInteger(sort)) return err('invalid_input', { field: 'sort' });
  const budgetMinor = input.budgetMinor ?? 0;
  if (!Number.isInteger(budgetMinor) || budgetMinor < 0) return err('invalid_input', { field: 'budgetMinor' });
  // D239 pj-bud-hours, pj-proj-package: decimal hours to the minute.
  const budgetMinutes = budgetMinutesFromHours(input.budgetHours ?? 0);
  if (budgetMinutes === null) return err('invalid_input', { field: 'budgetHours' });
  const budgetHours = Math.floor(budgetMinutes / 60);
  if (badFee(input.feeMinor)) return err('invalid_input', { field: 'feeMinor' });
  if (input.milestoneOn !== undefined && !isIsoDay(input.milestoneOn)) {
    return err('invalid_input', { field: 'milestoneOn' });
  }

  // The STATE-dependent checks live inside `run` so a replayed key answers the stored result even
  // when the project has since moved (the setProjectStatus reasoning, applied family-wide).
  const run = (): Result => {
    const project = readProject(ctx, input.projectId as string);
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });

    const id = ctx.ids.next('project_phase');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO project_phase (
           id, workspace_id, project_id, name, sort, budget_minor, budget_hours,
           milestone_on, done_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(id, ctx.workspaceId, project.id, name, sort, budgetMinor, budgetHours, input.milestoneOn ?? null, now, now);
    ctx.store.db
      .prepare('UPDATE project_phase SET budget_minutes = ?, fee_minor = ? WHERE workspace_id = ? AND id = ?')
      .run(budgetMinutes, input.feeMinor ?? null, ctx.workspaceId, id);
    return ok({ phase: mapPhase(readPhase(ctx, id) as PhaseRow), warnings: budgetWarnings(ctx, project) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_phase_add', run);
  }
  return run();
}

export interface PhasePatch {
  name?: string;
  sort?: number;
  budgetMinor?: number;
  budgetHours?: number;
  milestoneOn?: string | null;
  feeMinor?: number | null;
}

export function updatePhase(
  ctx: WorkspaceContext,
  input: { phaseId: string; patch?: PhasePatch; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const current = readPhase(ctx, input.phaseId);
    if (current === undefined) return err('phase_not_found', { phaseId: input.phaseId });
    const project = readProject(ctx, current.project_id) as ProjectRow;
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });

    const patch = input.patch ?? {};
    const name = patch.name !== undefined ? patch.name.trim() : current.name;
    if (name.length === 0) return err('invalid_input', { field: 'name' });
    const sort = patch.sort ?? current.sort;
    if (!Number.isInteger(sort)) return err('invalid_input', { field: 'sort' });
    const budgetMinor = patch.budgetMinor ?? current.budget_minor;
    if (!Number.isInteger(budgetMinor) || budgetMinor < 0) return err('invalid_input', { field: 'budgetMinor' });
    let budgetMinutes = budgetMinutesOf(current);
    if (patch.budgetHours !== undefined) {
      const m = budgetMinutesFromHours(patch.budgetHours);
      if (m === null) return err('invalid_input', { field: 'budgetHours' });
      budgetMinutes = m;
    }
    const budgetHours = Math.floor(budgetMinutes / 60);
    if (badFee(patch.feeMinor)) return err('invalid_input', { field: 'feeMinor' });
    const feeMinor = patch.feeMinor !== undefined ? patch.feeMinor : (current.fee_minor ?? null);
    const milestoneOn = patch.milestoneOn !== undefined ? patch.milestoneOn : current.milestone_on;
    if (milestoneOn !== null && !isIsoDay(milestoneOn)) return err('invalid_input', { field: 'milestoneOn' });

    ctx.store.db
      .prepare(
        `UPDATE project_phase SET name = ?, sort = ?, budget_minor = ?, budget_hours = ?,
           milestone_on = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`,
      )
      .run(name, sort, budgetMinor, budgetHours, milestoneOn, ctx.clock.now(), ctx.workspaceId, current.id);
    ctx.store.db
      .prepare('UPDATE project_phase SET budget_minutes = ?, fee_minor = ? WHERE workspace_id = ? AND id = ?')
      .run(budgetMinutes, feeMinor, ctx.workspaceId, current.id);
    return ok({ phase: mapPhase(readPhase(ctx, current.id) as PhaseRow), warnings: budgetWarnings(ctx, project) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_phase_update', run);
  }
  return run();
}

export function phaseDone(
  ctx: WorkspaceContext,
  input: { phaseId: string; doneAt?: string; idempotencyKey?: string },
): Result {
  if (input.doneAt !== undefined && !isIsoDay(input.doneAt)) return err('invalid_input', { field: 'doneAt' });

  const run = (): Result => {
    const current = readPhase(ctx, input.phaseId);
    if (current === undefined) return err('phase_not_found', { phaseId: input.phaseId });
    const project = readProject(ctx, current.project_id) as ProjectRow;
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });

    // "Mark this reached" is a state assertion: an already-done phase answers ok with the recorded
    // date untouched (`alreadyDone: true`), never a second stamp that would rewrite when it happened.
    if (current.done_at !== null) {
      return ok({ phase: mapPhase(current), alreadyDone: true });
    }
    // D239 pj-te-timezone: today is the book's day (`time.zone`), not the UTC day.
    const doneAt = input.doneAt ?? workDayOf(ctx, ctx.clock.now());
    ctx.store.db
      .prepare('UPDATE project_phase SET done_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(doneAt, ctx.clock.now(), ctx.workspaceId, current.id);
    return ok({ phase: mapPhase(readPhase(ctx, current.id) as PhaseRow), alreadyDone: false });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_phase_done', run);
  }
  return run();
}

/**
 * D239 pj-proj-phase-edit: delete a phase. A phase that time, a fee line or a bill names is history and refuses
 * `phase_referenced` (counted), so nothing is stranded; a closed project refuses `project_closed`.
 */
export function deletePhase(ctx: WorkspaceContext, input: { phaseId: string; idempotencyKey?: string }): Result {
  const run = (): Result => {
    const current = readPhase(ctx, input.phaseId);
    if (current === undefined) return err('phase_not_found', { phaseId: input.phaseId });
    const project = readProject(ctx, current.project_id) as ProjectRow;
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    const refs = phaseReferences(ctx, current.id);
    if (refs.length > 0) {
      return err('phase_referenced', {
        phaseId: current.id,
        refs,
        message: 'Auf dieser Phase liegt schon Zeit oder ein Honorar: sie bleibt.',
      });
    }
    customerLeavesRecord(ctx, 'project_phase', current.id);
    ctx.store.db.prepare('DELETE FROM project_phase WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, current.id);
    return ok({ phaseId: current.id, deleted: true });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_phase_delete', () => ctx.store.tx(run));
  }
  return ctx.store.tx(run);
}

/** Every table with a `phase_id` column that names this phase (tenant-scoped where the table carries one). */
function phaseReferences(ctx: WorkspaceContext, phaseId: string): { ref: string; count: number }[] {
  const db = ctx.store.db;
  const tables = tillTables(db).map((name) => ({ name }));
  const out: { ref: string; count: number }[] = [];
  for (const { name } of tables) {
    if (name === 'project_phase') continue;
    const cols = (db.pragma(`table_info(${JSON.stringify(name)})`) as { name: string }[]).map((c) => c.name);
    if (!cols.includes('phase_id')) continue;
    const scoped = cols.includes('workspace_id');
    const sql = `SELECT COUNT(*) AS n FROM ${JSON.stringify(name)} WHERE phase_id = ?${scoped ? ' AND workspace_id = ?' : ''}`;
    const row = (scoped ? db.prepare(sql).get(phaseId, ctx.workspaceId) : db.prepare(sql).get(phaseId)) as { n: number };
    if (row.n > 0) out.push({ ref: name, count: row.n });
  }
  return out;
}

/**
 * D239 pj-proj-phase-edit: put a project's phases in the given order (sort 10, 20, 30, ...). The list must name every
 * phase of the project exactly once (`phase_order_mismatch` otherwise), so a stale screen never drops one.
 */
export function reorderPhases(ctx: WorkspaceContext, input: { projectId: string; phaseIds?: string[]; idempotencyKey?: string }): Result {
  const ids = Array.isArray(input.phaseIds) ? input.phaseIds : null;
  if (ids === null || ids.some((x) => typeof x !== 'string')) return err('invalid_input', { field: 'phaseIds' });
  const run = (): Result => {
    const project = readProject(ctx, input.projectId);
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    if (project.status === 'closed') return err('project_closed', { projectId: project.id });
    const have = (ctx.store.db.prepare('SELECT id FROM project_phase WHERE workspace_id = ? AND project_id = ?').all(ctx.workspaceId, project.id) as { id: string }[]).map(
      (r) => r.id,
    );
    const same = have.length === ids.length && new Set(ids).size === ids.length && ids.every((x) => have.includes(x));
    if (!same) return err('phase_order_mismatch', { projectId: project.id, expected: have.length, given: ids.length });
    const now = ctx.clock.now();
    ids.forEach((id, i) => {
      ctx.store.db.prepare('UPDATE project_phase SET sort = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run((i + 1) * 10, now, ctx.workspaceId, id);
    });
    const phases = ctx.store.db
      .prepare('SELECT * FROM project_phase WHERE workspace_id = ? AND project_id = ? ORDER BY sort, name')
      .all(ctx.workspaceId, project.id) as PhaseRow[];
    return ok({ projectId: project.id, phases: phases.map(mapPhase) });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'project_phase_reorder', () => ctx.store.tx(run));
  }
  return ctx.store.tx(run);
}
