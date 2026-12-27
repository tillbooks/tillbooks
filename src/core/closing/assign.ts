/**
 * `closing_assign` and its reader (G22 §11.5): a member of the book and a date for one step of one month or year.
 *
 * It plans work and nothing else: no lock, no posting, no step's state follows from it. A field left out stays as it
 * is, `null` takes it away. A person stays with a step from month to month while `closing.keep_person` is on: a month
 * with no answer of its own reads the newest earlier month's, the person only, and only while that person may still act.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { membersForNaming, type MemberView } from '../access/index.js';
import { requireDate, requireString } from '../ledger/inputGuards.js';
import { getSetting } from '../settings/settings.js';

export interface ClosingAssignment {
  readonly userId: string | null;
  readonly name: string | null;
  readonly kind: 'human' | 'agent' | null;
  /** The person comes from an earlier month, nobody named them for this one. */
  readonly carried: boolean;
  /** The step's own date; null when the period's date stands. */
  readonly dueAt: string | null;
}

interface AssignmentRow {
  period: string;
  user_id: string | null;
  due_at: string | null;
}

const isMonth = (period: string): boolean => period.length === 7;

/** §H-TENANT, both reads. The newest row wins: `rowid` orders two changes of one clock tick. */
function ownRow(ctx: WorkspaceContext, period: string, stepId: string): AssignmentRow | undefined {
  return ctx.store.db
    .prepare('SELECT period, user_id, due_at FROM closing_assignment WHERE workspace_id = ? AND step_id = ? AND period = ? ORDER BY rowid DESC LIMIT 1')
    .get(ctx.workspaceId, stepId, period) as AssignmentRow | undefined;
}

function earlierRow(ctx: WorkspaceContext, month: string, stepId: string): AssignmentRow | undefined {
  return ctx.store.db
    .prepare('SELECT period, user_id, due_at FROM closing_assignment WHERE workspace_id = ? AND step_id = ? AND length(period) = 7 AND period < ? ORDER BY period DESC, rowid DESC LIMIT 1')
    .get(ctx.workspaceId, stepId, month) as AssignmentRow | undefined;
}

export type MemberLookup = (userId: string) => MemberView | undefined;

/** The book's members, read once per answer. */
export function memberLookup(ctx: WorkspaceContext): MemberLookup {
  let byId: ReadonlyMap<string, MemberView> | null = null;
  return (userId) => {
    if (byId === null) {
      byId = new Map(membersForNaming(ctx).map((m) => [m.userId, m]));
    }
    return byId.get(userId);
  };
}

/** Somebody who can still do the work: a member, or one who was invited and has not signed in yet. */
export const mayAct = (m: MemberView | undefined): m is MemberView => m !== undefined && (m.status === 'active' || m.status === 'pending') && m.suspendedAt === null;

/** Who does the step and by when, null when nobody said. */
export function assignmentOf(ctx: WorkspaceContext, members: MemberLookup, period: string, stepId: string): ClosingAssignment | null {
  const own = ownRow(ctx, period, stepId);
  const from = own ?? (isMonth(period) && getSetting<string>(ctx, 'closing.keep_person') === 'on' ? earlierRow(ctx, period, stepId) : undefined);
  if (from === undefined) return null;
  const carried = own === undefined;
  const member = from.user_id === null ? undefined : members(from.user_id);
  const userId = carried && !mayAct(member) ? null : from.user_id;
  const dueAt = carried ? null : from.due_at;
  if (userId === null && dueAt === null) return null;
  return { userId, name: userId === null ? null : (member?.displayName ?? member?.email ?? null), kind: userId === null ? null : (member?.kind ?? 'human'), carried: carried && userId !== null, dueAt };
}

export interface ClosingAssignInput {
  period: string;
  stepId: string;
  assigneeUserId?: string | null;
  dueAt?: string | null;
  idempotencyKey: string;
}

/** What the period itself answers: is the label one, does it have the step, is it locked. */
export type AssignablePeriod = {
  readonly steps: readonly string[];
  readonly lockKind: 'soft' | 'hard' | null;
};

export function assignStep(ctx: WorkspaceContext, input: ClosingAssignInput, periodOf: (label: string) => Result<AssignablePeriod>): Result {
  const capable = ctx.capabilities.assert('manage_checklists');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey') ?? requireString(input.period, 'period') ?? requireString(input.stepId, 'stepId');
  if (guard) return guard;
  const { assigneeUserId, dueAt } = input;
  if (assigneeUserId === undefined && dueAt === undefined) return err('invalid_input', { field: 'assigneeUserId', reason: 'name a person, a date or both; null takes one away' });
  if (assigneeUserId !== undefined && assigneeUserId !== null && (typeof assigneeUserId !== 'string' || assigneeUserId === '')) return err('invalid_input', { field: 'assigneeUserId' });
  if (dueAt !== undefined && dueAt !== null) {
    const bad = requireDate(dueAt, 'dueAt');
    if (bad) return bad;
  }
  // Read and judged under the write lock (G22 §11.5): the other process on this file may have acted in between.
  return ctx.store.tx(() => assignLocked(ctx, input, periodOf));
}

function assignLocked(ctx: WorkspaceContext, input: ClosingAssignInput, periodOf: (label: string) => Result<AssignablePeriod>): Result {
  const { assigneeUserId, dueAt } = input;
  const done = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'closing_assign');
  if (done !== undefined) return done;
  const period = periodOf(input.period);
  if (!period.ok) return period;
  if (!period.steps.includes(input.stepId)) return err('invalid_step', { period: input.period, stepId: input.stepId, allowed: [...period.steps] });
  if (period.lockKind !== null) return err('period_locked', { period: input.period, kind: period.lockKind });
  const members = memberLookup(ctx);
  if (typeof assigneeUserId === 'string' && !mayAct(members(assigneeUserId))) {
    return err('invalid_assignee', { assigneeUserId, reason: 'not a member of this book who can act (list_members)' });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'closing_assign', () => {
    const before = assignmentOf(ctx, members, input.period, input.stepId);
    // A date alone keeps the person who shows today, the carried one too: from here on the row is this month's own.
    const userId = assigneeUserId === undefined ? (before?.userId ?? null) : assigneeUserId;
    const due = dueAt === undefined ? (before?.dueAt ?? null) : dueAt;
    const at = ctx.clock.now();
    const id = ctx.ids.next('closing_assignment');
    ctx.store.db
      .prepare('INSERT INTO closing_assignment (id, workspace_id, period, step_id, user_id, due_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, input.period, input.stepId, userId, due, at, ctx.actor);
    ctx.audit.record({ entityKind: 'closing_step', entityId: `${input.period}:${input.stepId}`, action: 'assign', actor: ctx.actor, at });
    return ok({ period: input.period, stepId: input.stepId, assignment: assignmentOf(ctx, members, input.period, input.stepId), previous: before });
  });
}
