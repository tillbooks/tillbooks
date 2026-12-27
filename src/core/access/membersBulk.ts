/**
 * A24 US-A24.88 (the pick of 23.12.2026): several people changed in one act, all or nothing, with one way back.
 *
 * It composes the single-person changes and adds no rule of its own: each person is judged and written by
 * `applyAccessChange` inside ONE transaction, so the last owner, the caller's own seat, the grant ceiling, the pairs and
 * the owner's bound hold as in `set_role`, `set_member_expiry` and `set_member_suspended`, each person has their own audit
 * row, and one refusal leaves nobody changed.
 */

import { applyAccessChange } from './accessWrite.js';
import type { AccessChange } from './accessWrite.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { OWNER_ROLE } from './capabilities.js';
import { samePerson } from './capability.js';
import { noWayBackTo } from './accessRules.js';
import { isAssignableRole } from './roles.js';
import { isCalendarDate } from './members.js';

/** The most people one call changes: a list a person ticked, not an import. */
export const MAX_MEMBERS_PER_CALL = 200;

export interface MemberChange {
  readonly memberId: string;
  readonly role?: string;
  readonly expiresOn?: string | null;
  readonly suspended?: boolean;
  /** A note beside `suspended: true`, never required (`set_member_suspended`). */
  readonly reason?: string | null;
}

interface Row {
  id: string;
  user_id: string;
  role: string;
  suspended_at: string | null;
  suspend_reason: string | null;
  expires_on: string | null;
}

const isErr = (v: unknown): v is Err => (v as { ok?: unknown } | null)?.ok === false;
const FIELDS = ['role', 'expiresOn', 'suspended'] as const;

function parse(ctx: WorkspaceContext, value: unknown): MemberChange[] | Err {
  if (!Array.isArray(value) || value.length === 0) return err('invalid_input', { field: 'changes' });
  if (value.length > MAX_MEMBERS_PER_CALL) return err('invalid_input', { field: 'changes', max: MAX_MEMBERS_PER_CALL });
  const seen = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const c = raw as Record<string, unknown> | null;
    if (typeof c !== 'object' || c === null || typeof c['memberId'] !== 'string' || c['memberId'] === '') return err('invalid_input', { field: 'memberId', index });
    const memberId = c['memberId'];
    if (seen.has(memberId)) return err('invalid_input', { field: 'memberId', index, reason: 'named_twice', memberId });
    seen.add(memberId);
    if (FIELDS.every((f) => c[f] === undefined)) return err('invalid_input', { field: 'changes', index, reason: 'nothing_to_change', memberId });
    if (c['role'] !== undefined) {
      if (typeof c['role'] !== 'string') return err('invalid_input', { field: 'role', index });
      if (!isAssignableRole(ctx, c['role'])) return err('unknown_role', { role: c['role'], memberId });
    }
    if (c['expiresOn'] !== undefined && c['expiresOn'] !== null && !isCalendarDate(c['expiresOn'])) return err('invalid_input', { field: 'expiresOn', index, format: 'YYYY-MM-DD' });
    if (c['suspended'] !== undefined && typeof c['suspended'] !== 'boolean') return err('invalid_input', { field: 'suspended', index });
    if (c['reason'] !== undefined && c['reason'] !== null && typeof c['reason'] !== 'string') return err('invalid_input', { field: 'reason', index });
  }
  return value as MemberChange[];
}

/** The single changes a call makes, in the order they are written: whoever becomes an owner first, so the last-owner rule never trips on the way. */
function planOf(ctx: WorkspaceContext, rows: ReadonlyMap<string, Row>, changes: readonly MemberChange[]): AccessChange[] {
  const plan: AccessChange[] = [];
  /** How sure this person is an owner at the end: 0 no owner or paused, 1 an owner with a last day, 2 an owner without one. */
  const ownerAtEnd = (c: MemberChange): number => {
    const row = rows.get(c.memberId);
    if ((c.role ?? row?.role) !== OWNER_ROLE || (c.suspended ?? (row !== undefined && row.suspended_at !== null))) return 0;
    return (c.expiresOn === undefined ? row?.expires_on ?? null : c.expiresOn) === null ? 2 : 1;
  };
  // The caller's own change is written last, and in it the role after the last day: until then every change is judged as
  // theirs, in whatever order they named it. Only one that makes them a surer owner stays where the owners stand.
  const mine = (c: MemberChange): boolean => samePerson(ctx.store, ctx.workspaceId, rows.get(c.memberId)?.user_id, ctx.actor);
  const last = (c: MemberChange): number => (mine(c) && ownerAtEnd(c) <= ownerAtEnd({ memberId: c.memberId }) ? 1 : 0);
  for (const c of [...changes].sort((a, b) => last(a) - last(b) || ownerAtEnd(b) - ownerAtEnd(a))) {
    const row = rows.get(c.memberId);
    if (row === undefined) continue;
    const role: AccessChange[] = c.role !== undefined && c.role !== row.role ? [{ kind: 'member.role', memberId: c.memberId, role: c.role }] : [];
    if (!mine(c)) plan.push(...role);
    if (c.expiresOn !== undefined && c.expiresOn !== row.expires_on) plan.push({ kind: 'member.expiry', memberId: c.memberId, expiresOn: c.expiresOn });
    if (mine(c)) plan.push(...role);
    if (c.suspended !== undefined && c.suspended !== (row.suspended_at !== null)) plan.push({ kind: 'member.suspend', memberId: c.memberId, suspended: c.suspended, ...(c.reason === undefined ? {} : { reason: c.reason }) });
  }
  return plan;
}

function rowsOf(ctx: WorkspaceContext, changes: readonly MemberChange[]): Map<string, Row> | Err {
  const read = ctx.store.db.prepare('SELECT id, user_id, role, suspended_at, suspend_reason, expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?');
  const rows = new Map<string, Row>();
  for (const c of changes) {
    const row = read.get(ctx.workspaceId, c.memberId) as Row | undefined;
    if (row === undefined) return err('member_not_found', { memberId: c.memberId });
    rows.set(c.memberId, row);
  }
  return rows;
}

/** What a call would be refused for on its input, before an agent's Vorschlag is drafted. */
export function prevalidateSetMembers(ctx: WorkspaceContext, input: { changes?: unknown }): Err | undefined {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const changes = parse(ctx, input.changes);
  if (isErr(changes)) return changes;
  const rows = rowsOf(ctx, changes);
  return isErr(rows) ? rows : undefined;
}

/** The single changes, for the judge's prediction (`explain_permission`); null when the call is refused on its input. */
export function memberChanges(ctx: WorkspaceContext, input: { changes?: unknown }): AccessChange[] | null {
  const changes = parse(ctx, input.changes);
  if (isErr(changes)) return null;
  const rows = rowsOf(ctx, changes);
  return isErr(rows) ? null : planOf(ctx, rows, changes);
}

class RollBack extends Error {
  constructor(readonly outcome: Err) {
    super(outcome.error);
  }
}

/**
 * Change several members at once. `before` in the answer is the `changes` that take it back: each person's own earlier
 * value, only for what this call changed. The same call again writes nothing (`changed: 0`).
 */
export function setMembers(ctx: WorkspaceContext, input: { changes?: unknown }): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const changes = parse(ctx, input.changes);
  if (isErr(changes)) return changes;
  try {
    return ctx.store.tx((): Result => {
      const rows = rowsOf(ctx, changes);
      if (isErr(rows)) return rows;
      const plan = planOf(ctx, rows, changes);
      const conflicts = new Set<string>();
      const before = new Map<string, { memberId: string; role?: string; expiresOn?: string | null; suspended?: boolean; reason?: string }>();
      for (const change of plan) {
        if (change.kind !== 'member.role' && change.kind !== 'member.expiry' && change.kind !== 'member.suspend') continue;
        const done = applyAccessChange(ctx, change);
        if (!done.ok) throw new RollBack({ ...done, memberId: change.memberId });
        for (const pair of (done as unknown as { conflicts?: readonly string[] }).conflicts ?? []) conflicts.add(pair);
        const row = rows.get(change.memberId) as Row;
        const back = before.get(change.memberId) ?? { memberId: change.memberId };
        if (change.kind === 'member.role') back.role = row.role;
        else if (change.kind === 'member.expiry') back.expiresOn = row.expires_on;
        else {
          back.suspended = row.suspended_at !== null;
          if (row.suspended_at !== null && row.suspend_reason !== null) back.reason = row.suspend_reason;
        }
        before.set(change.memberId, back);
      }
      // Under `refuse` an earlier role that joins a pair is not handed out again: that way back would be refused, said here.
      const noWayBack = new Set<string>();
      for (const back of before.values()) {
        if (back.role !== undefined) for (const pair of noWayBackTo(ctx, back.role).noWayBack ?? []) noWayBack.add(pair);
      }
      return ok({ ...(noWayBack.size > 0 ? { noWayBack: [...noWayBack] } : {}), changed: before.size, before: [...before.values()], ...(conflicts.size > 0 ? { conflicts: [...conflicts] } : {}) });
    });
  } catch (e) {
    if (e instanceof RollBack) return e.outcome;
    throw e;
  }
}
