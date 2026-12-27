/**
 * A24 US-A24.28 and US-A24.29 (the pick of 23.12.2026): a role read and changed in the words of `areaWords.ts`.
 *
 * NO SECOND WRITER. `setRoleArea` works out the rights after the change and hands them to `applyAccessChange` as one
 * `role.define`; `copyRole` does the same for a new role with its source's blocks. The judge there (person only, the
 * caller's own role, the ceiling, the owner's bound, the pairs, what the agent may) decides exactly as for `define_role`.
 */

import { applyAccessChange } from './accessWrite.js';
import type { AccessChange } from './accessWrite.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { requireString } from '../ledger/inputGuards.js';
import type { Capability } from './capabilities.js';
import { isCapability, isFixedRole } from './capabilities.js';
import { isGovernedSeat, resolveCapabilities } from './capability.js';
import { blockedActionsOf, endedPairs, noWayBackTo, refusedPairs, roleMoved } from './accessRules.js';
import { isActionId } from './sodRules.js';
import { isAssignableRole, seedBuiltinRoles } from './roles.js';
import {
  ROLE_AREAS,
  ROLE_TEMPLATE_IDS,
  areaEntry,
  areaState,
  isAreaWord,
  isRoleArea,
  isRoleTemplate,
  templateRights,
  withTick,
  withWord,
  wordOf,
} from './areaWords.js';
import type { RoleArea } from './areaWords.js';

export interface SetRoleAreaInput {
  roleId?: unknown;
  area?: unknown;
  word?: unknown;
  export?: unknown;
  verwalten?: unknown;
  rights?: unknown;
}

interface Plan {
  readonly roleId: string;
  readonly before: ReadonlySet<Capability>;
  readonly after: ReadonlySet<Capability>;
  /** The role's blocked actions after the call; absent where the call leaves them. */
  readonly blocked?: { readonly before: ReadonlySet<string>; readonly after: ReadonlySet<string> };
}

/** A refusal inside a transaction, thrown so that it rolls back and no key keeps it as its answer. */
class Refused extends Error {
  constructor(readonly outcome: Err) {
    super(outcome.error);
  }
}

function actionList(value: unknown, field: string): string[] | Err {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return err('invalid_input', { field });
  const unknown = value.find((a) => typeof a !== 'string' || !isActionId(a));
  if (unknown !== undefined) return err('unknown_action', { action: unknown });
  return value as string[];
}

function rightList(value: unknown, field: string): Capability[] | Err {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return err('invalid_input', { field });
  const unknown = value.find((c) => !isCapability(c));
  if (unknown !== undefined) return err('unknown_capability', { capability: unknown });
  return value as Capability[];
}

const isErr = (v: unknown): v is Err => (v as { ok?: unknown } | null)?.ok === false;

/** What a `set_role_area` call would leave the role with. Reads only: the write and `explain_permission` share it. */
export function planRoleArea(ctx: WorkspaceContext, input: SetRoleAreaInput): Plan | Err {
  const guard = requireString(input.roleId as string, 'roleId');
  if (guard) return guard;
  const roleId = input.roleId as string;
  if (isFixedRole(roleId)) return err('builtin_fixed', { roleId });
  if (!isAssignableRole(ctx, roleId)) return err('role_not_found', { roleId });
  const asked = (['word', 'export', 'verwalten', 'rights'] as const).filter((k) => input[k] !== undefined);
  if (asked.length !== 1) return err('invalid_input', { field: 'word', reason: 'exactly_one_of', oneOf: ['word', 'export', 'verwalten', 'rights'] });
  const before = new Set(resolveCapabilities(ctx.store, ctx.workspaceId, roleId));

  if (asked[0] === 'rights') {
    const r = input.rights as { give?: unknown; take?: unknown; block?: unknown; unblock?: unknown } | null;
    if (typeof r !== 'object' || r === null || Array.isArray(r)) return err('invalid_input', { field: 'rights' });
    const give = rightList(r.give, 'rights.give');
    if (isErr(give)) return give;
    const take = rightList(r.take, 'rights.take');
    if (isErr(take)) return take;
    const block = actionList(r.block, 'rights.block');
    if (isErr(block)) return block;
    const unblock = actionList(r.unblock, 'rights.unblock');
    if (isErr(unblock)) return unblock;
    if (give.length + take.length + block.length + unblock.length === 0) return err('invalid_input', { field: 'rights' });
    const both = give.find((c) => take.includes(c));
    if (both !== undefined) return err('invalid_input', { field: 'rights', reason: 'given_and_taken', capability: both });
    const twice = block.find((a) => unblock.includes(a));
    if (twice !== undefined) return err('invalid_input', { field: 'rights', reason: 'blocked_and_unblocked', action: twice });
    const after = new Set(before);
    for (const c of take) after.delete(c);
    for (const c of give) after.add(c);
    if (block.length + unblock.length === 0) return { roleId, before, after };
    const held = blockedActionsOf(ctx, roleId);
    const kept = new Set([...held].filter((a) => !unblock.includes(a)));
    for (const a of block) kept.add(a);
    return { roleId, before, after, blocked: { before: held, after: kept } };
  }

  if (!isRoleArea(input.area)) return err('invalid_input', { field: 'area', allowed: [...ROLE_AREAS] });
  const area = input.area;
  const entry = areaEntry(area);
  if (asked[0] === 'word') {
    if (!isAreaWord(input.word) || !entry.words.includes(input.word)) return err('invalid_input', { field: 'word', allowed: [...entry.words] });
    const after = withWord(area, input.word, before);
    // «Kein Zugang» is refused where another area's right still reads this one: the word would not be true.
    if (wordOf(area, after) !== input.word) {
      const by = entry.readWith as Capability;
      return err('area_read_elsewhere', { area, word: input.word, capability: by });
    }
    return { roleId, before, after };
  }
  const tick = asked[0] as 'export' | 'verwalten';
  if (typeof input[tick] !== 'boolean') return err('invalid_input', { field: tick });
  if (!entry.ticks.includes(tick)) return err('invalid_input', { field: tick, reason: 'not_in_this_area', area });
  return { roleId, before, after: withTick(area, tick, input[tick] as boolean, before) };
}

/** What a call would be refused for on its input, before an agent's Vorschlag is drafted: a proposal nobody could approve is none. */
export function prevalidateRoleArea(ctx: WorkspaceContext, input: SetRoleAreaInput): Err | undefined {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const plan = planRoleArea(ctx, input);
  return isErr(plan) ? plan : undefined;
}

/** The change a `set_role_area` call makes, for the judge's prediction; null when the call is refused on its input. */
export function roleAreaChange(ctx: WorkspaceContext, input: SetRoleAreaInput): AccessChange | null {
  const plan = planRoleArea(ctx, input);
  return isErr(plan) ? null : changeOf(plan);
}

const changeOf = ({ roleId, after, blocked }: Plan): AccessChange => ({
  kind: 'role.define',
  roleId,
  capabilities: [...after],
  // Handed on only when the list moved, so the history names no act that did not happen.
  ...(blocked === undefined || without(blocked.after, blocked.before).length + without(blocked.before, blocked.after).length === 0 ? {} : { blocked: [...blocked.after] }),
});

const without = <T>(a: ReadonlySet<T>, b: ReadonlySet<T>): T[] => [...a].filter((x) => !b.has(x));

/** Every area that reads differently: its word before and after, and the ticks where they moved. */
function areasMoved(before: ReadonlySet<Capability>, after: ReadonlySet<Capability>): Record<string, unknown>[] {
  const moved: Record<string, unknown>[] = [];
  for (const id of ROLE_AREAS) {
    const from = areaState(id, before);
    const to = areaState(id, after);
    const ticks = (['export', 'verwalten'] as const).filter((tick) => from[tick] !== to[tick]);
    if (from.word === to.word && ticks.length === 0) continue;
    moved.push({ area: id, from: from.word, to: to.word, ...Object.fromEntries(ticks.map((tick) => [tick, to[tick]])) });
  }
  return moved;
}

/**
 * Change one area of a role: a word, a tick, or single rights with the single actions blocked and freed beside them.
 * Absolute for a word and a tick (the same again writes nothing). Answers exactly what was given and taken (`rights` with
 * the two swapped is the way back) and every area that reads differently now, the changed one included.
 *
 * Read and written under ONE write lock: a right another person withdrew while this call waited stays withdrawn.
 */
export function setRoleArea(ctx: WorkspaceContext, input: SetRoleAreaInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  try {
    return ctx.store.tx((): Result => {
      const plan = planRoleArea(ctx, input);
      if (isErr(plan)) return plan;
      const { roleId, before, after } = plan;
      const given = without(after, before);
      const taken = without(before, after);
      const blocked = plan.blocked === undefined ? [] : without(plan.blocked.after, plan.blocked.before);
      const unblocked = plan.blocked === undefined ? [] : without(plan.blocked.before, plan.blocked.after);
      const blocks = plan.blocked === undefined ? {} : { blocked, unblocked };
      if (given.length + taken.length + blocked.length + unblocked.length === 0) return ok({ roleId, changed: false, given, taken, ...blocks, areas: [] });
      seedBuiltinRoles(ctx);
      const paired = refusedPairs(ctx, roleId);
      const write = applyAccessChange(ctx, changeOf(plan));
      if (!write.ok) throw new Refused(write);
      const conflicts = (write as unknown as { conflicts?: readonly string[] }).conflicts;
      return ok({ roleId, changed: true, given, taken, ...blocks, areas: areasMoved(before, after), ...(conflicts === undefined ? {} : { conflicts }), ...endedPairs(paired, refusedPairs(ctx, roleId)) });
    });
  } catch (e) {
    if (e instanceof Refused) return e.outcome;
    throw e;
  }
}

const TEMPLATE_PREFIX = 'template:';

export interface CopyRoleInput {
  fromRoleId?: unknown;
  template?: unknown;
  name?: unknown;
  /** US-A24.89: what the copy holds differently from its source, `{ give, take }`. */
  rights?: unknown;
  /** US-A24.89: the person who gets the new role in the same act. A person's call only. */
  memberId?: unknown;
  /** The role that person held when this was planned; holding another one now, it is refused (`roleMoved`). */
  expectedRole?: unknown;
  idempotencyKey?: unknown;
}

/** `rights` applied to a source: exactly what is given and taken. */
function withRights(source: readonly Capability[], value: unknown): Capability[] | Err {
  if (value === undefined) return [...source];
  const r = value as { give?: unknown; take?: unknown } | null;
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return err('invalid_input', { field: 'rights' });
  const give = rightList(r.give, 'rights.give');
  if (isErr(give)) return give;
  const take = rightList(r.take, 'rights.take');
  if (isErr(take)) return take;
  const both = give.find((c) => take.includes(c));
  if (both !== undefined) return err('invalid_input', { field: 'rights', reason: 'given_and_taken', capability: both });
  return [...new Set([...source.filter((c) => !take.includes(c)), ...give])];
}

/** What a copy would create; the write and `explain_permission` share it. */
export function planCopyRole(ctx: WorkspaceContext, input: CopyRoleInput): Extract<AccessChange, { kind: 'role.define' }> | Err {
  const guard = requireString(input.name as string, 'name');
  if (guard) return guard;
  const name = (input.name as string).trim();
  if (name === '') return err('invalid_input', { field: 'name' });
  if ((input.fromRoleId === undefined) === (input.template === undefined)) {
    return err('invalid_input', { field: 'fromRoleId', reason: 'exactly_one_of', oneOf: ['fromRoleId', 'template'] });
  }
  if (input.template !== undefined) {
    if (!isRoleTemplate(input.template)) return err('invalid_input', { field: 'template', allowed: [...ROLE_TEMPLATE_IDS] });
    const capabilities = withRights(templateRights(input.template), input.rights);
    if (isErr(capabilities)) return capabilities;
    return { kind: 'role.define', name, capabilities, copiedFrom: `${TEMPLATE_PREFIX}${input.template}` };
  }
  const from = requireString(input.fromRoleId as string, 'fromRoleId');
  if (from) return from;
  const fromRoleId = input.fromRoleId as string;
  if (!isAssignableRole(ctx, fromRoleId)) return err('role_not_found', { roleId: fromRoleId });
  const capabilities = withRights(resolveCapabilities(ctx.store, ctx.workspaceId, fromRoleId), input.rights);
  if (isErr(capabilities)) return capabilities;
  return {
    kind: 'role.define',
    name,
    capabilities,
    blocked: isFixedRole(fromRoleId) ? [] : [...blockedActionsOf(ctx, fromRoleId)],
    copiedFrom: fromRoleId,
  };
}

/**
 * What a copy would be refused for on its input, before an agent's Vorschlag is drafted. Given to a person, the rights of the
 * copy are counted from the source as it is when the call runs, so a proposal that hands them to somebody could grant more
 * than its card said: a governed seat copies, and gives the role with `set_role`, whose own rules then decide.
 */
export function prevalidateCopyRole(ctx: WorkspaceContext, input: CopyRoleInput): Err | undefined {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const plan = planCopyRole(ctx, input);
  if (isErr(plan)) return plan;
  if (input.memberId === undefined) return undefined;
  const guard = requireString(input.memberId as string, 'memberId');
  if (guard) return guard;
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'governed_seat', field: 'memberId', instead: 'set_role' });
  const row = ctx.store.db.prepare('SELECT role FROM workspace_member WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.memberId as string) as { role: string } | undefined;
  if (row === undefined) return err('member_not_found', { memberId: input.memberId });
  return roleMoved(input.memberId as string, row.role, input.expectedRole) ?? undefined;
}

/**
 * A new role by copy: the source's rights, what is given and taken beside them, its blocked actions and its origin, in one
 * write. Judged as a new role. With `memberId` the person gets it in the same transaction, judged as `set_role`: refused
 * there, the role is not left behind either. `memberId` and `before` in the answer are the `set_role` that takes it back.
 */
export function copyRole(ctx: WorkspaceContext, input: CopyRoleInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const guard = requireString(input.idempotencyKey as string, 'idempotencyKey');
  if (guard) return guard;
  const key = input.idempotencyKey as string;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'copy_role');
  if (replayed !== undefined) return replayed;
  const refused = prevalidateCopyRole(ctx, input);
  if (refused !== undefined) return refused;
  try {
    // The source is read under the write lock, so a copy never holds a right its source lost while this call waited.
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'copy_role', (): Result => {
      const plan = planCopyRole(ctx, input);
      const made = isErr(plan) ? plan : applyAccessChange(ctx, plan);
      if (!made.ok) throw new Refused(made);
      if (input.memberId === undefined) return made;
      const memberId = input.memberId as string;
      const seat = ctx.store.db.prepare('SELECT role FROM workspace_member WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, memberId) as { role: string } | undefined;
      const given = applyAccessChange(ctx, { kind: 'member.role', memberId, role: (made as unknown as { roleId: string }).roleId });
      const moved = seat === undefined ? null : roleMoved(memberId, seat.role, input.expectedRole);
      if (moved !== null) throw new Refused(moved);
      if (!given.ok || seat === undefined) throw new Refused({ ...(given.ok ? err('member_not_found') : given), memberId });
      return ok({ ...(made as unknown as Record<string, unknown>), memberId, before: { memberId, role: seat.role }, ...noWayBackTo(ctx, seat.role) });
    });
  } catch (e) {
    if (e instanceof Refused) return e.outcome;
    throw e;
  }
}

export interface RoleOrigin {
  readonly kind: 'role' | 'template';
  readonly id: string;
  /** The areas that read differently from the source today, each with this role's reading. */
  readonly differs: readonly RoleArea[];
}

/** Where a role came from and how it differs from that source as it is NOW. */
export function originOf(ctx: WorkspaceContext, copiedFrom: string | null, held: ReadonlySet<Capability>): RoleOrigin | undefined {
  if (copiedFrom === null) return undefined;
  const template = copiedFrom.startsWith(TEMPLATE_PREFIX) ? copiedFrom.slice(TEMPLATE_PREFIX.length) : null;
  if (template !== null && !isRoleTemplate(template)) return undefined;
  const source = new Set(template !== null ? templateRights(template) : resolveCapabilities(ctx.store, ctx.workspaceId, copiedFrom));
  const differs = ROLE_AREAS.filter((id) => areaEntry(id).rights.some((r) => held.has(r.id) !== source.has(r.id)));
  return { kind: template !== null ? 'template' : 'role', id: template ?? copiedFrom, differs };
}

/** Every role's last change from the audit log: who and when. A role the log does not name has none. */
export function lastRoleChanges(ctx: WorkspaceContext): Map<string, { at: string; actor: string | null }> {
  const rows = ctx.store.db
    .prepare("SELECT entity_id, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'role_def' ORDER BY rowid")
    .all(ctx.workspaceId) as { entity_id: string; actor: string | null; at: string }[];
  return new Map(rows.map((r) => [r.entity_id, { at: r.at, actor: r.actor }]));
}

/** The history of one role as far as the audit log holds it: who, when and which kind of act, newest first. Never what it held. */
export function roleHistory(ctx: WorkspaceContext, input: { roleId?: unknown }): Result {
  const guard = requireString(input.roleId as string, 'roleId');
  if (guard) return guard;
  const roleId = input.roleId as string;
  if (!isAssignableRole(ctx, roleId)) {
    const row = ctx.store.db.prepare('SELECT 1 AS present FROM role_def WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, roleId);
    if (row === undefined) return err('role_not_found', { roleId });
  }
  const rows = ctx.store.db
    .prepare("SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'role_def' AND entity_id = ? ORDER BY rowid DESC")
    .all(ctx.workspaceId, roleId) as { action: string; actor: string | null; at: string }[];
  return ok({ roleId, entries: rows });
}

