/**
 * D239 (area 09), the planning inputs of a project budget and of a person's capacity: the two writes and their
 * reads. Planning rows, no money: nothing here posts, and a figure is never stored, only the decision a person
 * made (a monthly budget, a split, an alert share, a cap, a weekly capacity). Both writes are ABSOLUTE setters
 * (the second call with the same input writes the same state) and still take an idempotency key, so a retried
 * agent call is a replay, never a second change (§H-IDEMPOTENT). §H-TENANT on every statement.
 *
 * Every value is a workspace setting with a sensible default (D172); a project row here is the per-project
 * override the gap map names (L4 fields `budgetPeriod`, `budgetIncludesCosts`, `budgetBy`, the alert share and the
 * cap per project). NULL in a column means "follow the workspace setting".
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, err } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';

export const BUDGET_PERIODS = ['total', 'month'] as const;
export type BudgetPeriod = (typeof BUDGET_PERIODS)[number];
export const BUDGET_SPLITS = ['off', 'activity', 'person'] as const;
export type BudgetSplit = (typeof BUDGET_SPLITS)[number];
export const BUDGET_CAPS = ['off', 'warn', 'block'] as const;
export type BudgetCap = (typeof BUDGET_CAPS)[number];
export const BUDGET_BASES = ['bill', 'cost'] as const;

interface PolicyRow {
  period: string | null;
  includes_costs: string | null;
  split_by: string | null;
  alert_bp: number | null;
  cap: string | null;
  updated_at: string;
  updated_by: string;
}

export interface SplitRow {
  dimension: string;
  ref_id: string;
  budget_minutes: number;
  budget_minor: number;
}

/** The effective budget policy of one project: its own answer where it gave one, else the workspace setting. */
export interface BudgetPolicy {
  basis: 'bill' | 'cost';
  countsOpen: boolean;
  period: BudgetPeriod;
  includesCosts: boolean;
  splitBy: BudgetSplit;
  /** Basis points of the budget at which `project.budget_reached` fires; 0 is off. */
  alertBp: number;
  cap: BudgetCap;
  /** Which fields the project set itself (the rest follow the workspace). */
  own: string[];
}

function policyRow(ctx: WorkspaceContext, projectId: string): PolicyRow | undefined {
  return ctx.store.db
    .prepare('SELECT period, includes_costs, split_by, alert_bp, cap, updated_at, updated_by FROM project_budget_policy WHERE workspace_id = ? AND project_id = ?')
    .get(ctx.workspaceId, projectId) as PolicyRow | undefined;
}

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return (values as readonly unknown[]).includes(value) ? (value as T) : fallback;
}

export function budgetPolicyOf(ctx: WorkspaceContext, projectId: string): BudgetPolicy {
  const row = policyRow(ctx, projectId);
  const own: string[] = [];
  const pick = <T>(field: string, mine: T | null | undefined, fallback: T): T => {
    if (mine === null || mine === undefined) return fallback;
    own.push(field);
    return mine;
  };
  const period = pick('period', row?.period as BudgetPeriod | null | undefined, oneOf(BUDGET_PERIODS, getSetting<string>(ctx, 'projects.budget_period'), 'total'));
  const includes = pick('includesCosts', row?.includes_costs ?? null, getSetting<string>(ctx, 'projects.budget_includes_costs'));
  const splitBy = pick('splitBy', row?.split_by as BudgetSplit | null | undefined, oneOf(BUDGET_SPLITS, getSetting<string>(ctx, 'projects.budget_split'), 'off'));
  const alertBp = pick('alertBp', row?.alert_bp ?? null, getSetting<number>(ctx, 'projects.budget_alert_bp'));
  const cap = pick('cap', row?.cap as BudgetCap | null | undefined, oneOf(BUDGET_CAPS, getSetting<string>(ctx, 'projects.budget_cap'), 'off'));
  return {
    basis: getSetting<string>(ctx, 'projects.budget_basis') === 'cost' ? 'cost' : 'bill',
    countsOpen: getSetting<string>(ctx, 'projects.budget_counts_open') !== 'off',
    period: oneOf(BUDGET_PERIODS, period, 'total'),
    includesCosts: includes !== 'off',
    splitBy: oneOf(BUDGET_SPLITS, splitBy, 'off'),
    alertBp,
    cap: oneOf(BUDGET_CAPS, cap, 'off'),
    own,
  };
}

/** The project's split rows for one dimension. */
export function budgetSplitsOf(ctx: WorkspaceContext, projectId: string, dimension: string): SplitRow[] {
  return ctx.store.db
    .prepare('SELECT dimension, ref_id, budget_minutes, budget_minor FROM project_budget_split WHERE workspace_id = ? AND project_id = ? AND dimension = ? ORDER BY ref_id')
    .all(ctx.workspaceId, projectId, dimension) as SplitRow[];
}

export interface SplitInput {
  ref?: unknown;
  budgetHours?: unknown;
  budgetMinutes?: unknown;
  budgetMinor?: unknown;
}

export interface BudgetPlanSetInput {
  projectId?: string;
  period?: string | null;
  includesCosts?: boolean | null;
  splitBy?: string | null;
  alertBp?: number | null;
  cap?: string | null;
  splits?: SplitInput[];
  idempotencyKey?: string;
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** Minutes from `budgetMinutes`, or from decimal `budgetHours` (7.5 is 450), rounded once to the minute. */
function minutesOf(split: SplitInput): number | null {
  if (split.budgetMinutes !== undefined) return isInt(split.budgetMinutes, 0, 10_000_000) ? split.budgetMinutes : null;
  if (split.budgetHours === undefined) return 0;
  if (typeof split.budgetHours !== 'number' || !Number.isFinite(split.budgetHours) || split.budgetHours < 0) return null;
  return Math.round(split.budgetHours * 60);
}

/**
 * `costing_budget_plan_set`: one project's budget decisions. A field left out stays as it is; `null` follows the
 * workspace setting again. `splits` replaces the whole list of the project's split dimension (the one `splitBy`
 * names after this call); an empty list clears it.
 */
export function budgetPlanSet(ctx: WorkspaceContext, input: BudgetPlanSetInput): Result {
  if (typeof input.projectId !== 'string' || input.projectId.length === 0) return err('invalid_input', { field: 'projectId' });
  if (input.period !== undefined && input.period !== null && !(BUDGET_PERIODS as readonly string[]).includes(input.period)) {
    return err('invalid_input', { field: 'period', known: BUDGET_PERIODS });
  }
  if (input.includesCosts !== undefined && input.includesCosts !== null && typeof input.includesCosts !== 'boolean') {
    return err('invalid_input', { field: 'includesCosts' });
  }
  if (input.splitBy !== undefined && input.splitBy !== null && !(BUDGET_SPLITS as readonly string[]).includes(input.splitBy)) {
    return err('invalid_input', { field: 'splitBy', known: BUDGET_SPLITS });
  }
  if (input.alertBp !== undefined && input.alertBp !== null && !isInt(input.alertBp, 0, 100_000)) {
    return err('invalid_input', { field: 'alertBp' });
  }
  if (input.cap !== undefined && input.cap !== null && !(BUDGET_CAPS as readonly string[]).includes(input.cap)) {
    return err('invalid_input', { field: 'cap', known: BUDGET_CAPS });
  }
  const splits: { ref: string; minutes: number; minor: number }[] = [];
  if (input.splits !== undefined) {
    if (!Array.isArray(input.splits)) return err('invalid_input', { field: 'splits' });
    const seen = new Set<string>();
    for (const [i, s] of input.splits.entries()) {
      if (typeof s?.ref !== 'string' || s.ref.length === 0) return err('invalid_input', { field: `splits[${i}].ref` });
      if (seen.has(s.ref)) return err('invalid_input', { field: `splits[${i}].ref`, reason: 'duplicate' });
      seen.add(s.ref);
      const minutes = minutesOf(s);
      if (minutes === null) return err('invalid_input', { field: `splits[${i}].budgetHours` });
      const minor = s.budgetMinor ?? 0;
      if (!isInt(minor, 0, Number.MAX_SAFE_INTEGER)) return err('invalid_input', { field: `splits[${i}].budgetMinor` });
      splits.push({ ref: s.ref, minutes, minor });
    }
  }

  const run = (): Result => {
    const project = ctx.store.db
      .prepare('SELECT id FROM project WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.projectId) as { id: string } | undefined;
    if (project === undefined) return err('project_not_found', { projectId: input.projectId });
    const before = policyRow(ctx, project.id);
    const next = {
      period: input.period === undefined ? (before?.period ?? null) : input.period,
      includes_costs: input.includesCosts === undefined ? (before?.includes_costs ?? null) : input.includesCosts === null ? null : input.includesCosts ? 'on' : 'off',
      split_by: input.splitBy === undefined ? (before?.split_by ?? null) : input.splitBy,
      alert_bp: input.alertBp === undefined ? (before?.alert_bp ?? null) : input.alertBp,
      cap: input.cap === undefined ? (before?.cap ?? null) : input.cap,
    };
    // Every refusal is decided before the first write, so a refused call leaves nothing behind.
    const dimension = oneOf(BUDGET_SPLITS, next.split_by ?? getSetting<string>(ctx, 'projects.budget_split'), 'off');
    if (input.splits !== undefined && dimension === 'off') {
      return err('invalid_input', { field: 'splits', reason: 'split_off', hint: 'set splitBy to activity or person first' });
    }
    const now = ctx.clock.now();
    ctx.store.db.prepare('DELETE FROM project_budget_policy WHERE workspace_id = ? AND project_id = ?').run(ctx.workspaceId, project.id);
    ctx.store.db
      .prepare(
        `INSERT INTO project_budget_policy (workspace_id, project_id, period, includes_costs, split_by, alert_bp, cap, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.workspaceId, project.id, next.period, next.includes_costs, next.split_by, next.alert_bp, next.cap, now, ctx.actor);
    if (input.splits !== undefined) {
      ctx.store.db
        .prepare('DELETE FROM project_budget_split WHERE workspace_id = ? AND project_id = ? AND dimension = ?')
        .run(ctx.workspaceId, project.id, dimension);
      const insert = ctx.store.db.prepare(
        `INSERT INTO project_budget_split (workspace_id, project_id, dimension, ref_id, budget_minutes, budget_minor, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of splits) insert.run(ctx.workspaceId, project.id, dimension, s.ref, s.minutes, s.minor, now);
    }
    const policy = budgetPolicyOf(ctx, project.id);
    return ok({
      projectId: project.id,
      policy,
      splits: policy.splitBy === 'off' ? [] : budgetSplitsOf(ctx, project.id, policy.splitBy).map(mapSplit),
    });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'costing_budget_plan_set', run);
  }
  return ctx.store.tx(run);
}

export function mapSplit(row: SplitRow) {
  return {
    dimension: row.dimension,
    ref: row.ref_id,
    budgetMinutes: row.budget_minutes,
    budgetHours: Math.round((row.budget_minutes / 60) * 100) / 100,
    budgetMinor: row.budget_minor,
  };
}

// --- pj-plan-capacity ------------------------------------------------------------------------------------------

/** A person's weekly capacity in minutes: their own row, else `projects.weekly_capacity_minutes` (2520, 42 h). */
export function weeklyCapacityOf(ctx: WorkspaceContext, userId: string): { weeklyMinutes: number; own: boolean } {
  const row = ctx.store.db
    .prepare('SELECT weekly_minutes FROM person_capacity WHERE workspace_id = ? AND user_id = ?')
    .get(ctx.workspaceId, userId) as { weekly_minutes: number } | undefined;
  if (row !== undefined) return { weeklyMinutes: row.weekly_minutes, own: true };
  return { weeklyMinutes: getSetting<number>(ctx, 'projects.weekly_capacity_minutes'), own: false };
}

/** `costing_capacity_set`: one person's weekly capacity (`weeklyMinutes`, or decimal `weeklyHours`); null resets. */
export function capacitySet(
  ctx: WorkspaceContext,
  input: { userId?: string; weeklyMinutes?: number | null; weeklyHours?: number | null; idempotencyKey?: string },
): Result {
  if (typeof input.userId !== 'string' || input.userId.length === 0) return err('invalid_input', { field: 'userId' });
  let minutes: number | null;
  if (input.weeklyMinutes !== undefined) {
    if (input.weeklyMinutes !== null && !isInt(input.weeklyMinutes, 0, 10_080)) return err('invalid_input', { field: 'weeklyMinutes' });
    minutes = input.weeklyMinutes;
  } else if (input.weeklyHours !== undefined) {
    if (input.weeklyHours !== null && (typeof input.weeklyHours !== 'number' || !Number.isFinite(input.weeklyHours) || input.weeklyHours < 0 || input.weeklyHours > 168)) {
      return err('invalid_input', { field: 'weeklyHours' });
    }
    minutes = input.weeklyHours === null ? null : Math.round(input.weeklyHours * 60);
  } else {
    return err('invalid_input', { field: 'weeklyMinutes' });
  }
  const run = (): Result => {
    ctx.store.db.prepare('DELETE FROM person_capacity WHERE workspace_id = ? AND user_id = ?').run(ctx.workspaceId, input.userId);
    if (minutes !== null) {
      ctx.store.db
        .prepare('INSERT INTO person_capacity (workspace_id, user_id, weekly_minutes, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
        .run(ctx.workspaceId, input.userId, minutes, ctx.clock.now(), ctx.actor);
    }
    const now = weeklyCapacityOf(ctx, input.userId as string);
    return ok({ userId: input.userId, weeklyMinutes: now.weeklyMinutes, weeklyHours: Math.round((now.weeklyMinutes / 60) * 100) / 100, own: now.own });
  };
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'costing_capacity_set', run);
  }
  return run();
}

/** `costing_capacity_list`: every person with time or a capacity row, with their weekly capacity. */
export function capacityList(ctx: WorkspaceContext): Result {
  const users = ctx.store.db
    .prepare(
      `SELECT user_id FROM person_capacity WHERE workspace_id = ?
       UNION SELECT DISTINCT user_id FROM time_entry WHERE workspace_id = ?
       ORDER BY user_id`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as { user_id: string }[];
  return ok({
    defaultWeeklyMinutes: getSetting<number>(ctx, 'projects.weekly_capacity_minutes'),
    people: users.map((u) => {
      const c = weeklyCapacityOf(ctx, u.user_id);
      return { userId: u.user_id, weeklyMinutes: c.weeklyMinutes, weeklyHours: Math.round((c.weeklyMinutes / 60) * 100) / 100, own: c.own };
    }),
  });
}
