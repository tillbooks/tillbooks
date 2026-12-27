/**
 * THE ONE PLACE an access write is judged and made (`docs/ux/verwaltung-build-plan.md`, «Der eine
 * Selbstbindungs-Riegel», point 1 "The one place").
 *
 * `applyAccessChange(ctx, change)` runs, inside ONE immediate transaction (`ctx.store.tx`, so the judge's reads and
 * the write sit under the same write lock), the judge `judgeAccessChange`, then opens the database gate
 * (`accessGate.ts`) for its own write only, runs the change's private writer and records the audit row. The writer
 * builds its own SQL from `change`: no caller passes a statement, a table name or a callback, so a caller cannot judge
 * one change and write another (M2). Only the owner branch (step 5) opens the second gate, the one in front of
 * `member_owner_bound` and `role_owner_bound`.
 *
 * THE JUDGE, in order:
 *   1. unprovisioned book and a local caller: pass (the file is the boundary); a served caller goes on (M01 F1);
 *   2. a governed caller (agent seat, token, plugin call) or a change inside a rule firing or a retry: `person_only`;
 *   3. no active binding: `not_a_member`;
 *   4. `workspace.copy_from`: clause 5 (an active human owner of the SOURCE book);
 *   5. an owner: the anchor rail only, and the writer records the owner bounds of clause 4;
 *   6. else clause 1 (`self_bound`), clause 2 (`owner_only`), clause 4 (`owner_only` with `boundBy`, judged against
 *      `member_owner_bound`, `role_owner_bound` and the tombstone, never the member row's markers), clause 3
 *      (`grant_exceeds_own_rights`);
 *   7. the V4 pairs (`sodCheck`), then the anchor rail.
 * For `member.accept`, steps 3 to 6 run for the INVITER in `invite.workspace_id`.
 *
 * Every access verb (`members.ts`, `roles.ts`, `accessRules.ts`, `tokens.ts`) and the `access.*` branch of the
 * settings writer reach the access tables through this one entry (unit 2 of the rebuild). The verbs keep their input
 * checks, their idempotency and their no-op answers; every refusal about WHO may make the change lives here.
 *
 * §H-TENANT: every query names the workspace as its predicate (the person tables are keyed by workspace AND user).
 */

import type { WorkspaceContext } from '../context.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting, settingInForce } from '../settings/settings.js';
import type { SettingValue } from '../settings/registry.js';
import { settingDef } from '../settings/registry.js';
import { openAccessGate, openOwnerBoundGate } from './accessGate.js';
import { AGENT_RESTORE_SETTING, AGENT_SETUP_SETTING, ANCHOR_REQUIRES_HUMAN_SETTING, SELF_BINDING_SETTING, accessKeyLoosens } from './accessRank.js';
import { CAPABILITY_FOR_ACTION, MAY_NEED_FOR_DYNAMIC, isUngated } from './actionCapabilities.js';
import { credentialNow, isMemberKind, isTokenActor, seatingOrder, servedMemberActor, type MemberKind } from './actors.js';
import { isPluginCallActor } from '../plugins/callScope.js';
import type { Capability } from './capabilities.js';
import { CAPABILITY_IDS, EDITABLE_BUILTIN_ROLES, OWNER_ROLE, VIEWER_ROLE, defaultCapabilitiesFor, isBuiltinRole, isFixedRole } from './capabilities.js';
import { bindingActive, capabilityFor, heldCapabilityFor, isGovernedSeat, isProvisioned, memberFor, membershipLapsed, resolveCapabilities } from './capability.js';
import type { MemberBinding } from './capability.js';
import { GRANT_CEILING_SETTING, actionBlockRefusal, blockedActionsOf, sodCheck } from './accessRules.js';
import { inviteKindProblem } from '../instance/admin.js';
import { readAccessState, type AccessState, type AccessStateRow } from './accessState.js';

// --- The change, a closed union -------------------------------------------------------------------------------------

export type AccessChange =
  | { kind: 'member.invite'; email: string; role: string; displayName?: string | null; memberKind?: MemberKind; expiresOn?: string | null }
  | { kind: 'member.accept'; token: string; subject?: string }
  | { kind: 'member.role'; memberId: string; role: string }
  | { kind: 'member.suspend'; memberId: string; suspended: boolean; reason?: string | null }
  | { kind: 'member.expiry'; memberId: string; expiresOn: string | null }
  | { kind: 'member.revoke'; memberId: string }
  /**
   * `copiedFrom` belongs to a NEW role only (US-A24.28, `copy_role`). `blocked`: the role's blocked actions, stored with the
   * rights in this one act (a copy brings its source's; `set_role_area` changes both at once). Absent: as they are.
   */
  | { kind: 'role.define'; roleId?: string; name?: string; capabilities: readonly Capability[]; blocked?: readonly string[]; copiedFrom?: string }
  | { kind: 'role.archive'; roleId: string }
  | { kind: 'role.blocks'; roleId: string; blocked: readonly string[] }
  | { kind: 'token.mint'; tokenId: string; label: string; secretHash: string; createdAt: string; expiresAt: string }
  | { kind: 'token.revoke'; tokenId: string; at: string }
  | { kind: 'setting'; key: string; value: SettingValue | null }
  /** `via` names the copy path: `access.agent_setup` lets the agent seat through on `env_copy` and `testmandant` only. */
  | { kind: 'workspace.copy_from'; source: string; via?: CopyVia }
  | { kind: 'system.seat_first_owner' }
  /**
   * M-1 / rulings S1, S6: seat the fresh copy an agent restore minted, in the restore's own transaction: `owner` (the
   * book owner the restore acts for, D304 point 4) as owner and the restoring agent (the caller) in its role from the
   * live source, each with what an owner bounded there. Only on an unprovisioned book, only by that agent; no verb
   * builds it.
   */
  | {
      kind: 'system.seat_agent_restore';
      owner: string;
      agentRole: string;
      ownerExpiresOn: string | null;
      agentExpiresOn: string | null;
      memberBounds: readonly AccessStateRow[];
    }
  /** Materialise the editable built-in roles' code defaults (`seedBuiltinRoles`): no change of meaning, any reader. */
  | { kind: 'system.seed_roles' };

export type AccessChangeKind = AccessChange['kind'];

/** The copy path a clause 5 judgement stands for. */
export type CopyVia = 'env_copy' | 'env_create_copy' | 'env_reset' | 'testmandant' | 'restore';

/** Which branch the judge took (the writer reads it: only `owner` writes the owner bounds). */
export type JudgeBranch = 'unprovisioned' | 'owner' | 'member' | 'system' | 'file_holder';

export interface Judgement {
  branch: JudgeBranch;
  /** The V4 conflicts in `warn` mode, carried back on the answer. */
  conflicts: string[];
}

// --- The rule-firing scope (step 2, M4) -----------------------------------------------------------------------------

let automationOrigin: 'automation_rule' | 'retry' | null = null;

/**
 * Run `fn` as a G01 rule firing or a retry. Every access change made inside it is refused `person_only` with the
 * origin: the actor string of a firing is a person's, so the judge cannot tell by actor. The fire and retry paths
 * wrap their invoke in this (unit 2 wires `automation/fire.ts`).
 */
export function withinAutomationFire<T>(origin: 'automation_rule' | 'retry', fn: () => T): T {
  const previous = automationOrigin;
  automationOrigin = origin;
  try {
    return fn();
  } finally {
    automationOrigin = previous;
  }
}

/**
 * The origin of the rule firing in progress, or null outside one. D00 G3: a per-call override a person makes (the
 * item block override) reads it, because a firing carries its author's actor string and cannot be told apart by it.
 */
export function automationFireOrigin(): 'automation_rule' | 'retry' | null {
  return automationOrigin;
}

// --- Effective rights (point 3) -------------------------------------------------------------------------------------

/** A bound or a grant as effective rights: capabilities and stored blocks (point 3's E without the last day). */
export interface Rights {
  caps: ReadonlySet<Capability>;
  blocks: ReadonlySet<string>;
}

/** The effective rights of a role, blocks as stored (whether `access.action_rights` is on or not). */
export function rightsOfRole(ctx: WorkspaceContext, roleId: string): Rights {
  if (roleId === OWNER_ROLE) return { caps: new Set(CAPABILITY_IDS), blocks: new Set() };
  if (roleId === VIEWER_ROLE) return { caps: new Set(resolveCapabilities(ctx.store, ctx.workspaceId, VIEWER_ROLE)), blocks: new Set() };
  return { caps: new Set(resolveCapabilities(ctx.store, ctx.workspaceId, roleId)), blocks: blockedActionsOf(ctx, roleId) };
}

/**
 * Could a holder of `rights` run `action`? ("G could run action a", point 3.) Ungated actions yes; a fixed or list
 * rule when any capability it names is held; an input-dependent rule when any capability of its DECLARED RANGE
 * (`MAY_NEED_FOR_DYNAMIC`) is held, so an action counts as runnable whenever ANY input could let the holder run it.
 * The range is asserted at load and at run time (`requiredCapabilitiesFor`), so it cannot drift past what this
 * answer assumed. An unknown action id, or a dynamic rule without a range, counts as runnable (errs toward refusing).
 */
export function couldRun(rights: Rights, action: string): boolean {
  const rule = CAPABILITY_FOR_ACTION[action];
  if (rule === undefined) return true;
  if (isUngated(rule)) return true;
  if (typeof rule === 'function') {
    const range = MAY_NEED_FOR_DYNAMIC[action];
    return range === undefined ? true : range.some((c) => rights.caps.has(c));
  }
  const need: readonly Capability[] = typeof rule === 'string' ? [rule] : rule;
  return need.some((c) => rights.caps.has(c));
}

/** What `grant` holds beyond `bound`: capabilities it adds and blocks of `bound` it could run unblocked. */
export function exceeds(grant: Rights, bound: Rights): { caps: Capability[]; blocks: string[] } {
  const caps = [...grant.caps].filter((c) => !bound.caps.has(c)).sort();
  const blocks = [...bound.blocks].filter((a) => couldRun(grant, a) && !grant.blocks.has(a)).sort();
  return { caps, blocks };
}

export function fitsWithin(grant: Rights, bound: Rights): boolean {
  const x = exceeds(grant, bound);
  return x.caps.length === 0 && x.blocks.length === 0;
}

function rightsJson(r: Rights): string {
  return JSON.stringify({ caps: [...r.caps].sort(), blocks: [...r.blocks].sort() });
}

function parseRights(json: string): Rights {
  try {
    const v = JSON.parse(json) as { caps?: unknown; blocks?: unknown };
    const caps = Array.isArray(v.caps) ? (v.caps.filter((c) => typeof c === 'string') as Capability[]) : [];
    const blocks = Array.isArray(v.blocks) ? (v.blocks.filter((b) => typeof b === 'string') as string[]) : [];
    return { caps: new Set(caps), blocks: new Set(blocks) };
  } catch {
    // A row that cannot be read binds to nothing granted: the safe direction.
    return { caps: new Set(), blocks: new Set() };
  }
}

// --- Reads ----------------------------------------------------------------------------------------------------------

interface MemberRow {
  id: string;
  user_id: string;
  role: string;
  accepted_at: string | null;
  suspended_at: string | null;
  expires_on: string | null;
}

function memberRow(ctx: WorkspaceContext, memberId: string): MemberRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, user_id, role, accepted_at, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, memberId) as MemberRow | undefined;
}

function memberRowOfUser(ctx: WorkspaceContext, userId: string): MemberRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, user_id, role, accepted_at, suspended_at, expires_on FROM workspace_member WHERE workspace_id = ? AND user_id = ?')
    .get(ctx.workspaceId, userId) as MemberRow | undefined;
}

interface OwnerBoundRow {
  dimension: 'role_cap' | 'last_day' | 'paused';
  bound: string;
  set_by: string;
}

function ownerBoundsOf(ctx: WorkspaceContext, userId: string): Map<string, OwnerBoundRow> {
  const rows = ctx.store.db
    .prepare('SELECT dimension, bound, set_by FROM member_owner_bound WHERE workspace_id = ? AND user_id = ?')
    .all(ctx.workspaceId, userId) as OwnerBoundRow[];
  return new Map(rows.map((r) => [r.dimension, r]));
}

function roleOwnerBound(ctx: WorkspaceContext, roleId: string): { bound: Rights; setBy: string } | undefined {
  const row = ctx.store.db
    .prepare('SELECT caps, blocks, set_by FROM role_owner_bound WHERE workspace_id = ? AND role_id = ?')
    .get(ctx.workspaceId, roleId) as { caps: string; blocks: string; set_by: string } | undefined;
  if (row === undefined) return undefined;
  return { bound: parseRights(JSON.stringify({ caps: JSON.parse(row.caps), blocks: JSON.parse(row.blocks) })), setBy: row.set_by };
}

function latestTombstone(ctx: WorkspaceContext, userId: string): { revoked_by: string; revoked_by_was_owner: number } | undefined {
  return ctx.store.db
    .prepare('SELECT revoked_by, revoked_by_was_owner FROM member_revocation WHERE workspace_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1')
    .get(ctx.workspaceId, userId) as { revoked_by: string; revoked_by_was_owner: number } | undefined;
}

function userOf(ctx: WorkspaceContext, userId: string): { email: string | null; subject: string | null; kind: string; actor_id: string | null } | undefined {
  return ctx.store.db.prepare('SELECT email, subject, kind, actor_id FROM user WHERE id = ?').get(userId) as
    | { email: string | null; subject: string | null; kind: string; actor_id: string | null }
    | undefined;
}

function userIdByEmail(ctx: WorkspaceContext, email: string): string | undefined {
  return (ctx.store.db.prepare('SELECT id FROM user WHERE email = ?').get(email) as { id: string } | undefined)?.id;
}

function setting<T extends SettingValue>(ctx: WorkspaceContext, key: string): T {
  return getSetting<T>(ctx, key);
}

function selfBindingOn(ctx: WorkspaceContext): boolean {
  return setting<string>(ctx, SELF_BINDING_SETTING) !== 'off';
}

function ceilingOn(ctx: WorkspaceContext): boolean {
  return setting<string>(ctx, GRANT_CEILING_SETTING) === 'own_rights';
}

/** D291: the live grant behind an agent restore, read in the book whose setting it is (the ROOT book of a bundle). */
export interface AgentRestoreGrant {
  /** The person who switched `access.agent_restore` on (a person holding `manage_members` there). */
  readonly grantedBy: string;
  readonly grantedAt: string;
  /** D304 point 4: the one the agent's restore acts for, the book owner (`bookOwnerOf`). */
  readonly actsFor: string;
  /** That owner's last day there, or null: the copy never seats her longer. */
  readonly actsForExpiresOn: string | null;
}

/**
 * H1 (small-settings critic) and D304 point 4: the right the agent's OWN seat in the bundle's book must hold for an
 * agent restore. Not an owner seat (D304: none needed), but the right that made the backup in the first place: a
 * restore lays the whole book open in a new one, which is what `create_backup` (`manage_data_export`) already gives.
 * Which roles hold it is the book's own choice (`define_role`), so a person narrows it there.
 */
export const AGENT_RESTORE_RIGHT: Capability = 'manage_data_export';

/** M-1 / ruling S1: the restoring agent's own seat in the bundle's book, as the copy is seated from it. */
export interface AgentRestoreSeat {
  /** A built-in role id or a `role_def` id of that book (ids survive a restore). */
  readonly role: string;
  /** Its last day there, carried so the copy never holds it longer. */
  readonly expiresOn: string | null;
  /** Every right the seat held there now (`capabilityFor`): the copy's seat is checked to hold no other. */
  readonly rights: readonly Capability[];
  /** Every action blocked for it there now (`actionBlockRefusal`): the copy is checked to block each one too. */
  readonly blocks: readonly string[];
  /** Ruling S6: the source book's whole access state, which the copy takes instead of the bundle's. */
  readonly state: AccessState;
}

/**
 * M-1 / ruling S1: `ctx.actor`'s ACTIVE seat in `ctx.workspaceId` (the bundle's ROOT book, read in the same open as
 * the grant), or null. An agent restore with no seat to carry is refused before the step-2 branch ever lets it through
 * (`agentRestoreRefusal`), so null here fails closed.
 */
export function agentRestoreSeatOf(ctx: WorkspaceContext): AgentRestoreSeat | null {
  const m = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  if (!bindingActive(m)) return null;
  const row = ctx.store.db.prepare('SELECT expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, m.memberId) as
    | { expires_on: string | null }
    | undefined;
  return {
    role: m.role,
    expiresOn: row?.expires_on ?? null,
    rights: CAPABILITY_IDS.filter((c) => capabilityFor(ctx.store, ctx.workspaceId, ctx.actor, c, ctx.identitySource)),
    blocks: [...blockedActionsOf(ctx, m.role)].filter((a) => actionBlockRefusal(ctx, ctx.actor, a) !== null),
    state: readAccessState(ctx),
  };
}

/**
 * D291 (owner, 18.12.2026): is `access.agent_restore` live in `ctx.workspaceId`? FAIL CLOSED, the shape of
 * `activeOwnerWordGrant` (`agent/decisionGrant.ts`): `on` counts only while a stored row says so, written by someone
 * who is not a governed seat and who still holds the key's owning right (`manage_members`) in this book. A row an
 * agent wrote (no path does: the key is human-only and person-only in the judge), a grantor who left or lost the
 * right, a stale or unreadable row: no grant, so the refusal is today's, byte for byte.
 */
export function agentRestoreGrant(ctx: WorkspaceContext): AgentRestoreGrant | null {
  let inForce: ReturnType<typeof settingInForce<string>>;
  try {
    inForce = settingInForce<string>(ctx, AGENT_RESTORE_SETTING);
  } catch {
    return null;
  }
  if (inForce.value !== 'on' || !inForce.overridden) return null;
  const grantedBy = inForce.updatedBy;
  const grantedAt = inForce.updatedAt;
  if (grantedBy === null || grantedBy.length === 0 || grantedAt === null) return null;
  if (isGovernedSeat(ctx.store, grantedBy)) return null;
  if (!heldCapabilityFor(ctx.store, ctx.workspaceId, grantedBy, 'manage_members')) return null;
  const owner = bookOwnerOf(ctx);
  if (owner === undefined) return null;
  return { grantedBy, grantedAt, actsFor: owner.actor, actsForExpiresOn: owner.expiresOn };
}

/**
 * D304 point 4: the book owner an agent restore acts for, an ACTIVE human owner of `ctx.workspaceId` (accepted, not
 * paused, not lapsed, never a governed seat): the earliest-seated one WITHOUT a last day, and one with a last day only
 * when the book has no other (ruling S16: the copy seats this one owner, and a copy whose only owner lapses is one nobody
 * can repair). Undefined when the book has none: then nobody is there to act for, and the grant fails closed.
 */
function bookOwnerOf(ctx: WorkspaceContext): { actor: string; expiresOn: string | null } | undefined {
  const rows = ctx.store.db
    .prepare(
      `SELECT u.actor_id AS actor, m.expires_on
         FROM workspace_member m
         JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.role = ? AND u.kind = 'human'
          AND m.accepted_at IS NOT NULL AND m.suspended_at IS NULL
        ORDER BY m.expires_on IS NOT NULL, m.accepted_at, m.id`,
    )
    .all(ctx.workspaceId, OWNER_ROLE) as { actor: string | null; expires_on: string | null }[];
  const owner = rows.find((r) => typeof r.actor === 'string' && r.actor.length > 0 && !membershipLapsed(r.expires_on) && !isGovernedSeat(ctx.store, r.actor));
  return owner === undefined ? undefined : { actor: owner.actor as string, expiresOn: owner.expires_on };
}

/**
 * THE AGENT RESTORE BRANCH of step 2 (D291, D304 point 4, H1 of the small-settings critic). A governed seat's restore
 * of `source` is judged here and only here, in the book the bundle comes from (`ctx.workspaceId`, the root book: the
 * restore's step 0 moves the context there), independent of `access.self_binding` and of `copyRefusal`:
 *  1. without a live `access.agent_restore` grant of THAT book (`agentRestoreGrant`), today's refusal, byte for byte
 *     (D278: the setting ships off, and a grant of another book never opens this one);
 *  2. the agent's OWN seat in that book is active (accepted, not paused, not lapsed) and its role still holds
 *     `AGENT_RESTORE_RIGHT`, read live on every call, so a person who pauses or demotes the agent stops it at once.
 * With both, the restore passes step 2 whatever `access.agent_setup` says (D304: switched on, it wins over
 * `person_only`), and step 4 does not run `copyRefusal` for it (D304: no owner seat needed). Tokens and plugin calls
 * never reach here (`governedPassage` refuses them first).
 */
export function agentRestoreRefusal(ctx: WorkspaceContext, source: string): Err | null {
  const todays = err('person_only', { reason: 'governed_seat', why: 'grants_access', setting: AGENT_SETUP_SETTING, kind: 'workspace.copy_from' });
  if (source !== ctx.workspaceId || agentRestoreGrant(ctx) === null) return todays;
  if (!capabilityFor(ctx.store, source, ctx.actor, AGENT_RESTORE_RIGHT, ctx.identitySource)) {
    const m = memberFor(ctx.store, source, ctx.actor);
    return err('permission_denied', {
      capability: AGENT_RESTORE_RIGHT,
      role: m !== undefined && m.accepted ? m.role : null,
      ...(m !== undefined && m.accepted && m.suspended ? { memberState: 'suspended' } : {}),
      ...(m !== undefined && m.accepted && !m.suspended && m.expired ? { memberState: 'expired' } : {}),
      setting: AGENT_RESTORE_SETTING,
      workspaceId: source,
    });
  }
  return null;
}

function isLocalCaller(ctx: WorkspaceContext): boolean {
  return ctx.identitySource === undefined || ctx.identitySource === 'local_client';
}

/**
 * Clause 5 (re-cut section 2.1): the person at the keyboard of the machine that holds the ledger files. ALL of: an
 * explicit `local_client` identity (the Studio's own door sets it; an absent one is unknown, never local), the host's
 * local-file grant (`till up` hands it only to a local, loopback bind, not served: `localFileGrantFor`), and a seat that
 * is not governed. `cp till.db` copies every book with no judge on the way, so clause 5 cannot bind this caller and
 * passes it as `file_holder` (D278). Distinct from `isLocalCaller`, which keeps its meaning for the other clauses.
 */
export function isFileHolder(ctx: WorkspaceContext): boolean {
  return ctx.identitySource === 'local_client' && ctx.fileHolder === true && !isGovernedSeat(ctx.store, ctx.actor);
}

/**
 * Clause 5 (re-cut 10.2): an in-process embedder that declared itself (`ApiDeps.embedder`, typed `true`; no served,
 * REST or MCP path sets it). Never derived from a missing field: an absent identity is not a holder and not an
 * embedder. Never the file holder either; it keeps today's answer only where there is nothing to judge by: a book
 * nobody has seated, and an import with no root here. A served subject and a governed seat never count.
 */
export function isDeclaredEmbedder(ctx: WorkspaceContext): boolean {
  return ctx.embedder === true && ctx.identitySource !== 'served_subject' && !isGovernedSeat(ctx.store, ctx.actor);
}

// --- The anchor rail (point 4) ----------------------------------------------------------------------------------------

function isActiveOwner(row: MemberRow): boolean {
  return row.role === OWNER_ROLE && row.accepted_at !== null && row.suspended_at === null && !membershipLapsed(row.expires_on);
}

/** Anchors besides `memberId`: accepted, not paused, no last day; with `anchor_requires_human` a human, ungoverned seat. */
function anchorsExcept(ctx: WorkspaceContext, memberId: string, humanOnly: boolean): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT u.kind, u.actor_id FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.role = ? AND m.accepted_at IS NOT NULL AND m.suspended_at IS NULL
          AND m.expires_on IS NULL AND m.id <> ?`,
    )
    .all(ctx.workspaceId, OWNER_ROLE, memberId) as { kind: string; actor_id: string | null }[];
  if (!humanOnly) return rows.length;
  return rows.filter((r) => r.kind === 'human' && (r.actor_id === null || !isGovernedSeat(ctx.store, r.actor_id))).length;
}

/** Does this change narrow an active owner membership past the last anchor? */
function anchorRefusal(ctx: WorkspaceContext, change: AccessChange): Err | null {
  let memberId: string | null = null;
  switch (change.kind) {
    case 'member.role':
      if (change.role !== OWNER_ROLE) memberId = change.memberId;
      break;
    case 'member.suspend':
      if (change.suspended) memberId = change.memberId;
      break;
    case 'member.expiry':
      if (change.expiresOn !== null) memberId = change.memberId;
      break;
    case 'member.revoke':
      memberId = change.memberId;
      break;
    default:
      return null;
  }
  if (memberId === null) return null;
  const row = memberRow(ctx, memberId);
  if (row === undefined || !isActiveOwner(row)) return null;
  const humanOnly = setting<boolean>(ctx, ANCHOR_REQUIRES_HUMAN_SETTING) === true;
  if (anchorsExcept(ctx, memberId, humanOnly) > 0) return null;
  return err('last_owner', { memberId, ...(humanOnly ? { humanAnchor: true } : {}) });
}

// --- The judge ------------------------------------------------------------------------------------------------------

/** E(C): the caller's bound, her role's rights and her last day. */
interface CallerBound {
  member: MemberBinding;
  rights: Rights;
  lastDay: string | null;
  email: string | null;
  subject: string | null;
}

function callerBound(ctx: WorkspaceContext, member: MemberBinding): CallerBound {
  const row = memberRow(ctx, member.memberId);
  const user = userOf(ctx, member.userId);
  return {
    member,
    rights: rightsOfRole(ctx, member.role),
    lastDay: row?.expires_on ?? null,
    email: user?.email?.toLowerCase() ?? null,
    subject: user?.subject?.toLowerCase() ?? null,
  };
}

/**
 * Clause 3: does grant `g` fit the caller's bound? `gLastDay` is the last day the membership would hold; for a role
 * write it is the latest last day among the role's holders (`holdersLastDay`), or `'role'` for a role nobody holds.
 */
function ceilingRefusal(me: CallerBound, g: Rights, gLastDay: string | null | 'role'): Err | null {
  const x = exceeds(g, me.rights);
  const lastDayExceeds = gLastDay !== 'role' && me.lastDay !== null && (gLastDay === null || gLastDay > me.lastDay);
  if (x.caps.length === 0 && x.blocks.length === 0 && !lastDayExceeds) return null;
  return err('grant_exceeds_own_rights', {
    setting: GRANT_CEILING_SETTING,
    ...(x.caps.length > 0 ? { missing: x.caps } : {}),
    ...(x.blocks.length > 0 ? { blocks: x.blocks } : {}),
    ...(lastDayExceeds ? { lastDay: me.lastDay } : {}),
  });
}

/**
 * The last day a widened role hands out: a role carries no last day of its own, so widening it widens every
 * membership that holds it (pending ones included), each until its own last day. The grant is as long as the
 * longest of them: `null` when any holder has none, `'role'` (no last day judged) when the role has no holder.
 */
function holdersLastDay(ctx: WorkspaceContext, roleId: string): string | null | 'role' {
  const rows = ctx.store.db
    .prepare('SELECT expires_on FROM workspace_member WHERE workspace_id = ? AND role = ?')
    .all(ctx.workspaceId, roleId) as Array<{ expires_on: string | null }>;
  if (rows.length === 0) return 'role';
  let latest = '';
  for (const r of rows) {
    if (r.expires_on === null) return null;
    if (r.expires_on > latest) latest = r.expires_on;
  }
  return latest;
}

function ownerOnly(boundBy: string, dimension: string, extra: Record<string, unknown>): Err {
  return err('owner_only', { boundBy, dimension, ...extra });
}

/**
 * Clause 4 for one person P whose membership the write leaves at `after` (rights), `afterLastDay`, `afterPaused`;
 * `before` is P's rights now (null for a fresh membership). Judged against `member_owner_bound`, never the row.
 */
function personBoundRefusal(
  ctx: WorkspaceContext,
  userId: string,
  memberId: string | null,
  after: { rights: Rights | null; before: Rights | null; lastDay?: string | null; paused?: boolean },
): Err | null {
  const bounds = ownerBoundsOf(ctx, userId);
  const cap = bounds.get('role_cap');
  if (cap !== undefined && after.rights !== null) {
    const widens = after.before === null || !fitsWithin(after.rights, after.before);
    if (widens && !fitsWithin(after.rights, parseRights(cap.bound))) return ownerOnly(cap.set_by, 'role_cap', { memberId, userId });
  }
  const day = bounds.get('last_day');
  if (day !== undefined && after.lastDay !== undefined) {
    if (after.lastDay === null || after.lastDay > day.bound) return ownerOnly(day.set_by, 'last_day', { memberId, userId, bound: day.bound });
  }
  const paused = bounds.get('paused');
  if (paused !== undefined && after.paused === false) return ownerOnly(paused.set_by, 'paused', { memberId, userId });
  return null;
}

/** Clause 4 for a role R a non-owner reshapes: R stays inside `role_owner_bound`, and every holder inside hers. */
function roleBoundRefusal(ctx: WorkspaceContext, roleId: string, before: Rights, after: Rights): Err | null {
  const bound = roleOwnerBound(ctx, roleId);
  // The role's own bound is read strictly (point 1, clause 4): every capability inside the bound's, and every action
  // the bound blocks still blocked, whether or not the role could run it today. Narrowing further always passes.
  const strictlyInside = (a: Rights, b: Rights): boolean => [...a.caps].every((c) => b.caps.has(c)) && [...b.blocks].every((x) => a.blocks.has(x));
  if (bound !== undefined && !strictlyInside(after, before) && !strictlyInside(after, bound.bound)) {
    return ownerOnly(bound.setBy, 'role', { roleId });
  }
  const holders = ctx.store.db
    .prepare('SELECT id, user_id FROM workspace_member WHERE workspace_id = ? AND role = ?')
    .all(ctx.workspaceId, roleId) as { id: string; user_id: string }[];
  for (const h of holders) {
    const refusal = personBoundRefusal(ctx, h.user_id, h.id, { rights: after, before });
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The rights a role would hold after a define or a blocks change. */
function roleAfter(ctx: WorkspaceContext, change: Extract<AccessChange, { kind: 'role.define' | 'role.blocks' }>): { before: Rights; after: Rights } {
  const before: Rights = change.kind === 'role.define' && change.roleId === undefined ? { caps: new Set(), blocks: new Set() } : rightsOfRole(ctx, change.roleId as string);
  if (change.kind === 'role.define') {
    return { before, after: { caps: new Set(change.capabilities), blocks: change.blocked === undefined ? before.blocks : new Set(change.blocked) } };
  }
  return { before, after: { caps: before.caps, blocks: new Set(change.blocked) } };
}

/** Is `email` (lower-cased) the caller herself (her address or her served subject)? */
function isHerself(me: CallerBound, email: string): boolean {
  return email === me.email || email === me.subject;
}

/** Step 6 for every change but accept and copy: clauses 1, 2, 4 and 3. */
function judgeNonOwner(ctx: WorkspaceContext, me: CallerBound, change: AccessChange): Err | null {
  const binding = selfBindingOn(ctx);
  const ceiling = ceilingOn(ctx);
  const self = (extra: Record<string, unknown>): Err => err('self_bound', { setting: SELF_BINDING_SETTING, ...extra });
  const onOwner = (extra: Record<string, unknown>): Err => err('owner_only', { setting: SELF_BINDING_SETTING, ...extra });
  switch (change.kind) {
    case 'member.role':
    case 'member.suspend':
    case 'member.expiry':
    case 'member.revoke': {
      const t = memberRow(ctx, change.memberId);
      if (t === undefined) return null; // the writer answers member_not_found (or settles a replayed revoke)
      if (binding) {
        if (t.user_id === me.member.userId) return self({ memberId: t.id });
        if (t.role === OWNER_ROLE) return onOwner({ memberId: t.id, reason: 'target_is_owner' });
        if (change.kind === 'member.role' && change.role === OWNER_ROLE) return onOwner({ memberId: t.id, reason: 'grants_owner' });
      }
      const tRights = rightsOfRole(ctx, t.role);
      if (change.kind === 'member.role') {
        const after = rightsOfRole(ctx, change.role);
        if (binding) {
          const b = personBoundRefusal(ctx, t.user_id, t.id, { rights: after, before: t.accepted_at === null ? null : tRights });
          if (b !== null) return b;
          if (t.accepted_at === null) {
            const tomb = latestTombstone(ctx, t.user_id);
            if (tomb !== undefined && tomb.revoked_by_was_owner === 1) return ownerOnly(tomb.revoked_by, 'revocation', { memberId: t.id });
          }
        }
        if (ceiling && !fitsWithin(after, tRights)) return ceilingRefusal(me, after, t.expires_on);
        return null;
      }
      if (change.kind === 'member.expiry') {
        const widens = change.expiresOn === null ? t.expires_on !== null : t.expires_on !== null && change.expiresOn > t.expires_on;
        if (binding) {
          const b = personBoundRefusal(ctx, t.user_id, t.id, { rights: null, before: null, lastDay: change.expiresOn });
          if (b !== null) return b;
        }
        if (ceiling && widens) return ceilingRefusal(me, tRights, change.expiresOn);
        return null;
      }
      if (change.kind === 'member.suspend') {
        if (change.suspended) return null;
        if (binding) {
          const b = personBoundRefusal(ctx, t.user_id, t.id, { rights: null, before: null, paused: false });
          if (b !== null) return b;
        }
        if (ceiling && t.suspended_at !== null) return ceilingRefusal(me, tRights, t.expires_on);
        return null;
      }
      return null; // a revoke of a non-owner by a non-owner narrows; the writer leaves its tombstone
    }
    case 'member.invite': {
      const email = change.email.trim().toLowerCase();
      if (binding) {
        if (isHerself(me, email)) return self({ email });
        if (change.role === OWNER_ROLE) return onOwner({ email, reason: 'grants_owner' });
      }
      const g = rightsOfRole(ctx, change.role);
      const lastDay = change.expiresOn ?? null;
      const userId = userIdByEmail(ctx, email);
      if (binding && userId !== undefined) {
        if (userId === me.member.userId) return self({ email });
        const existing = memberRowOfUser(ctx, userId);
        if (existing !== undefined && existing.role === OWNER_ROLE) return onOwner({ email, reason: 'target_is_owner' });
        const tomb = latestTombstone(ctx, userId);
        if (tomb !== undefined && tomb.revoked_by_was_owner === 1) return ownerOnly(tomb.revoked_by, 'revocation', { email, userId });
        const b = personBoundRefusal(ctx, userId, existing?.id ?? null, { rights: g, before: null, lastDay, paused: false });
        if (b !== null) return b;
      }
      if (ceiling) return ceilingRefusal(me, g, lastDay);
      return null;
    }
    case 'role.define':
    case 'role.blocks': {
      if (binding && change.roleId !== undefined && change.roleId === me.member.role) return self({ roleId: change.roleId });
      const { before, after } = roleAfter(ctx, change);
      if (binding && change.roleId !== undefined) {
        const b = roleBoundRefusal(ctx, change.roleId, before, after);
        if (b !== null) return b;
      }
      if (ceiling && !fitsWithin(after, before)) return ceilingRefusal(me, after, change.roleId === undefined ? 'role' : holdersLastDay(ctx, change.roleId));
      return null;
    }
    case 'role.archive':
      if (binding && change.roleId === me.member.role) return self({ roleId: change.roleId });
      return null;
    case 'token.revoke': {
      if (!binding) return null;
      const tok = ctx.store.db.prepare('SELECT user_id FROM api_token WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, change.tokenId) as
        | { user_id: string }
        | undefined;
      if (tok === undefined || tok.user_id === me.member.userId) return null;
      const holder = memberRowOfUser(ctx, tok.user_id);
      if (holder !== undefined && holder.role === OWNER_ROLE) return onOwner({ tokenId: change.tokenId, reason: 'target_is_owner' });
      return null;
    }
    case 'setting': {
      // A reset (`null`) leaves the registry default in force, so the default is the value judged.
      const next = change.value === null ? settingDef(change.key)?.default : change.value;
      if (next === undefined) return err('owner_only', { key: change.key, reason: 'only an owner loosens an access rule' });
      const current = setting<SettingValue>(ctx, change.key);
      const loosens = accessKeyLoosens(change.key, current, next, setting<string>(ctx, 'access.sod_mode'));
      return loosens ? err('owner_only', { key: change.key, reason: 'only an owner loosens an access rule' }) : null;
    }
    case 'token.mint':
      return null;
    default:
      return null;
  }
}

/** Clause 5: copying a book needs an active human owner of the SOURCE book, judged in the source. */
function copyRefusal(ctx: WorkspaceContext, source: string, via: CopyVia | undefined): Err | null {
  // The setting is the SOURCE book's: the book whose data leaves decides whether copying it is an owner's act.
  if (isProvisioned(ctx.store, source) && !selfBindingOn({ ...ctx, workspaceId: source })) return null;
  if (!isProvisioned(ctx.store, source)) {
    // Re-cut 10.2: an unprovisioned book passes the file holder only (judged before this function), never "a local
    // caller": an absent identity is unknown. The one exception is the Testmandant, which copies the session's own
    // book into the SAME ledger, where an unprovisioned book is the local caller's like every other access change on it
    // (step 1); the agent reaches it only on a fresh book (`governedPassage`).
    if (via === 'testmandant' && isLocalCaller(ctx)) return null;
    // A DECLARED embedder (`ApiDeps.embedder`, never a face) on a book nobody has seated: no seat to judge by. Every
    // other non-holder is refused here: an absent identity, the LAN Studio, a served subject, a governed seat.
    if (isDeclaredEmbedder(ctx)) return null;
    // D258's landscape copy by the agent seat, on a book nobody has seated: step 2 (`governedPassage`) already let it
    // through under `access.agent_setup` = `as_today`, and no owner exists who could have asked otherwise. The copy-level
    // gate keeps it masked (raw and kept secrets are a person's). Never a restore: `governedPassage` refuses that.
    if (isGovernedSeat(ctx.store, ctx.actor) && ctx.identitySource !== 'served_subject' && (via === 'env_copy' || via === 'env_create_copy' || via === 'env_reset')) return null;
    return err('not_a_member', { workspaceId: source });
  }
  // A governed seat reaches here only through `access.agent_setup` = `as_today` (step 2): today's D258 copy, which the
  // copy-level gate keeps masked. It still needs an active owner seat of the source; only the human test is today's.
  const governed = isGovernedSeat(ctx.store, ctx.actor);
  const m = memberFor(ctx.store, source, ctx.actor);
  if (!bindingActive(m) || m.role !== OWNER_ROLE) return err('owner_only', { source, reason: 'copy_needs_source_owner' });
  if (governed) return null;
  const row = ctx.store.db.prepare('SELECT expires_on FROM workspace_member WHERE workspace_id = ? AND id = ?').get(source, m.memberId) as
    | { expires_on: string | null }
    | undefined;
  const user = userOf(ctx, m.userId);
  if (row?.expires_on !== null || user?.kind !== 'human') return err('owner_only', { source, reason: 'copy_needs_source_owner' });
  return null;
}

/** `member.accept`: steps 3 to 6 for the inviter, in `invite.workspace_id`. */
function judgeAccept(ctx: WorkspaceContext, change: Extract<AccessChange, { kind: 'member.accept' }>): Err | null {
  const invite = ctx.store.db.prepare('SELECT workspace_id, email, role, created_by FROM invite WHERE token = ?').get(change.token) as
    | { workspace_id: string; email: string; role: string; created_by: string }
    | undefined;
  if (invite === undefined) return null; // the writer answers invite_not_found
  const inBook: WorkspaceContext = { ...ctx, workspaceId: invite.workspace_id };
  if (!isProvisioned(ctx.store, invite.workspace_id)) return null;
  const inviter = memberFor(ctx.store, invite.workspace_id, invite.created_by);
  if (!bindingActive(inviter)) return err('invite_outgrown', { reason: 'inviter_inactive' });
  if (inviter.role === OWNER_ROLE) return null;
  const binding = selfBindingOn(inBook);
  if (binding && invite.role === OWNER_ROLE) return err('owner_only', { setting: SELF_BINDING_SETTING, reason: 'grants_owner' });
  const userId = userIdByEmail(inBook, invite.email.toLowerCase());
  const member = userId === undefined ? undefined : memberRowOfUser(inBook, userId);
  const g = rightsOfRole(inBook, invite.role);
  if (binding && userId !== undefined) {
    const tomb = latestTombstone(inBook, userId);
    if (tomb !== undefined && tomb.revoked_by_was_owner === 1) return ownerOnly(tomb.revoked_by, 'revocation', { userId });
    const b = personBoundRefusal(inBook, userId, member?.id ?? null, { rights: g, before: null, lastDay: member?.expires_on ?? null, paused: false });
    if (b !== null) return b;
  }
  if (ceilingOn(inBook)) {
    const me = callerBound(inBook, inviter);
    const refusal = ceilingRefusal(me, g, member?.expires_on ?? null);
    if (refusal !== null) {
      const { ok: _ok, error: _error, ...detail } = refusal;
      return err('invite_outgrown', detail);
    }
  }
  return null;
}

/**
 * Step 2 for a governed seat (D278 «no prison», critic V): null lets the change on to steps 1 and 3 to 7, a refusal
 * stops it. A token or a plugin call is always refused. For the agent seat (the local `agent`, a `kind = 'agent'`
 * member), under `access.agent_setup` = `as_today` (the default) the agent keeps what it could do before the
 * Riegel: define a role (a new role grants nothing until a person hands it out), narrow access (the customize grant),
 * make D258's copy (the copy-level gate keeps it masked) and create a Testmandant on a fresh book. Whatever grants,
 * widens or loosens access, an invite above all, is a person's under either value, and so is the setting itself.
 * The refusal names why, so a call the customize dial let through is not a bare dead end: `reason` says whether a
 * person must do it whatever the setting (`grants_access`) or only while the book asks for it (`agent_setup`).
 */
function governedPassage(ctx: WorkspaceContext, change: AccessChange): Err | null {
  const personOnly = (reason: 'grants_access' | 'agent_setup' | 'target_is_owner', extra: Record<string, unknown> = {}): Err =>
    err('person_only', { reason: 'governed_seat', why: reason, setting: AGENT_SETUP_SETTING, ...extra });
  // A token and a plugin call never acted on access (D264; a plugin acts in a person's name): no setting opens it.
  if (isTokenActor(ctx.actor)) return err('person_only', { reason: 'api_token' });
  if (isPluginCallActor(ctx.actor)) return err('person_only', { reason: 'governed_seat' });
  // The agent's narrowing never touches an owner (or an owner's token), so it can never leave the book without its
  // human owners, whatever `access.anchor_requires_human` says (security review, 18.12.2026).
  if (targetsOwner(ctx, change)) return personOnly('target_is_owner', { kind: change.kind });
  // D291 / D304 point 4: a restore has its own branch, which also decides `access.agent_setup`'s part.
  if (change.kind === 'workspace.copy_from' && change.via === 'restore') return agentRestoreRefusal(ctx, change.source);
  const narrows = narrowsForAgent(ctx, change);
  if (narrows === false) return personOnly('grants_access', { kind: change.kind });
  if (setting<string>(ctx, AGENT_SETUP_SETTING) !== 'as_today') return personOnly('agent_setup', { kind: change.kind });
  return null;
}

/**
 * Does step 2 let this governed seat's change through (`access.agent_setup`)? For `explain_permission`'s prediction,
 * which builds the change from the verb's arguments; the judge itself calls `governedPassage`.
 */
export function agentSetupLetsThrough(ctx: WorkspaceContext, change: AccessChange): boolean {
  return isGovernedSeat(ctx.store, ctx.actor) && governedPassage(ctx, change) === null;
}

/** Does this change act on an owner: a member whose role is owner, or a token an owner holds? */
function targetsOwner(ctx: WorkspaceContext, change: AccessChange): boolean {
  switch (change.kind) {
    case 'member.role':
    case 'member.suspend':
    case 'member.expiry':
    case 'member.revoke':
      return memberRow(ctx, change.memberId)?.role === OWNER_ROLE;
    case 'token.revoke': {
      const tok = ctx.store.db.prepare('SELECT user_id FROM api_token WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, change.tokenId) as
        | { user_id: string }
        | undefined;
      return tok !== undefined && memberRowOfUser(ctx, tok.user_id)?.role === OWNER_ROLE;
    }
    default:
      return false;
  }
}

/**
 * Is this change one the agent seat may make under `as_today`? false: it grants, widens or loosens (or is the agent
 * setting itself), a person's always. true: it narrows, defines a role, or is today's copy.
 */
function narrowsForAgent(ctx: WorkspaceContext, change: AccessChange): boolean {
  switch (change.kind) {
    case 'role.define': {
      if (change.roleId === undefined) return true;
      const { before, after } = roleAfter(ctx, change);
      return fitsWithin(after, before);
    }
    case 'role.blocks': {
      const { before, after } = roleAfter(ctx, change);
      return fitsWithin(after, before);
    }
    case 'role.archive':
    case 'member.revoke':
    case 'token.revoke':
      return true;
    case 'member.suspend':
      return change.suspended;
    case 'member.expiry': {
      const t = memberRow(ctx, change.memberId);
      if (t === undefined) return true; // the writer answers member_not_found
      return change.expiresOn !== null && (t.expires_on === null || change.expiresOn <= t.expires_on);
    }
    case 'member.role': {
      if (change.role === OWNER_ROLE) return false;
      const t = memberRow(ctx, change.memberId);
      if (t === undefined) return true; // the writer answers member_not_found
      return change.role !== OWNER_ROLE && fitsWithin(rightsOfRole(ctx, change.role), rightsOfRole(ctx, t.role));
    }
    case 'setting': {
      // The two keys that say what the agent may do on access are a person's to move, either way (D278, D291).
      if (change.key === AGENT_SETUP_SETTING || change.key === AGENT_RESTORE_SETTING) return false;
      const next = change.value === null ? settingDef(change.key)?.default : change.value;
      if (next === undefined) return false;
      return !accessKeyLoosens(change.key, setting<SettingValue>(ctx, change.key), next, setting<string>(ctx, 'access.sod_mode'));
    }
    case 'workspace.copy_from':
      // D258's landscape copy, through whichever verb (the copier names the clause): the copy-level gate keeps it masked.
      if (change.via === 'env_copy' || change.via === 'env_create_copy' || change.via === 'env_reset') return true;
      // A Testmandant on a fresh book: never a copy of a provisioned one. A restore never reaches here: it has its own
      // branch in `governedPassage` (`agentRestoreRefusal`, D291 / D304).
      if (change.via === 'testmandant') return !isProvisioned(ctx.store, change.source);
      return false;
    default:
      // member.invite, token.mint: they grant.
      return false;
  }
}

/**
 * THE JUDGE. Answers the branch, or the refusal. Reads only; `applyAccessChange` calls it inside its transaction.
 * Exported for the unit tests: a caller that judges and then writes elsewhere still meets the database gate.
 */
export function judgeAccessChange(ctx: WorkspaceContext, change: AccessChange): Judgement | Err {
  const provisioned = isProvisioned(ctx.store, ctx.workspaceId);
  if (change.kind === 'system.seat_first_owner') {
    return provisioned ? err('already_provisioned', { workspaceId: ctx.workspaceId }) : { branch: 'system', conflicts: [] };
  }
  // The seed writes the code defaults the resolver already answers from: it changes no one's rights.
  if (change.kind === 'system.seed_roles') return { branch: 'system', conflicts: [] };
  // M-1 / S1: only the restoring agent seats its own fresh copy, and never with a governed seat as the owner.
  if (change.kind === 'system.seat_agent_restore') {
    if (provisioned) return err('already_provisioned', { workspaceId: ctx.workspaceId });
    if (!isGovernedSeat(ctx.store, ctx.actor) || isGovernedSeat(ctx.store, change.owner) || change.owner === ctx.actor) {
      return err('person_only', { reason: 'governed_seat', kind: change.kind });
    }
    return { branch: 'system', conflicts: [] };
  }
  // Step 2 runs for every caller, the accepting person included: a governed seat or a rule never acts on access.
  if (automationOrigin !== null) return err('person_only', { origin: automationOrigin });
  if (change.kind !== 'member.accept') {
    // Step 2 before step 1 (security review, 18.12.2026): a governed seat (the local `agent`, a `kind = 'agent'` member,
    // a token, a plugin call) never acts on access as itself, on an unprovisioned book included. The only exceptions are
    // the ones the plan names: `system.seat_first_owner` (D13 first seating, above) and `member.accept`, judged as the
    // inviter (it refuses a governed accepter itself, below).
    if (isGovernedSeat(ctx.store, ctx.actor)) {
      const passage = governedPassage(ctx, change);
      if (passage !== null) return passage;
    }
  }
  // Step 4 before step 1: clause 5 is judged in the SOURCE book, whatever the session's book is (a governed seat reaches
  // it only past step 2 above, judged in whichever book is the source).
  if (change.kind === 'workspace.copy_from') {
    // Re-cut section 2: the file holder passes every clause 5 judgement, on every path and in every ledger (a governed
    // seat never reaches here as a holder: `isFileHolder` refuses one, and step 2 above judged it).
    if (isFileHolder(ctx)) return { branch: 'file_holder', conflicts: [] };
    // D304 point 4: a governed seat's restore passed step 2 on `agentRestoreRefusal`, which judged its own seat in the
    // source. `copyRefusal`'s owner seat is not asked of it (no owner seat needed), and `access.self_binding` plays no part.
    if (change.via === 'restore' && isGovernedSeat(ctx.store, ctx.actor)) return { branch: 'member', conflicts: [] };
    const refusal = copyRefusal(ctx, change.source, change.via);
    return refusal ?? { branch: 'member', conflicts: [] };
  }
  if (change.kind === 'member.accept') {
    if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'governed_seat' });
    const refusal = judgeAccept(ctx, change);
    return refusal ?? { branch: 'member', conflicts: [] };
  }
  // Step 1: an unprovisioned book passes a local caller who is not a governed seat; a served identity goes on to
  // step 3, where it has no binding (m3).
  if (!provisioned) {
    if (isLocalCaller(ctx)) return { branch: 'unprovisioned', conflicts: [] };
    return err('not_a_member', { workspaceId: ctx.workspaceId });
  }
  // Step 3.
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  if (!bindingActive(member)) return err('not_a_member', { workspaceId: ctx.workspaceId });
  // Step 5: an owner meets the anchor rail, and the book's own SoD rule (V4, D281: `refuse` refuses whoever grants
  // the pair, `warn` names it; the owner's own seat is never marked, that is `sodConflictsOf`).
  // A governed seat that step 2 let through (`access.agent_setup` = `as_today`) is judged on its own branch, never the
  // owner's, though the agent seat holds an owner seat (D13): its act writes no owner bound and leaves its tombstone as
  // a non-owner's, so it never binds a later manager as if the owner had decided it (security review, 18.12.2026).
  if (member.role === OWNER_ROLE && !isGovernedSeat(ctx.store, ctx.actor)) {
    const sod = sodJudge(ctx, change);
    if ('refusal' in sod) return sod.refusal;
    const anchor = anchorRefusal(ctx, change);
    return anchor ?? { branch: 'owner', conflicts: sod.conflicts };
  }
  // Step 6.
  const refusal = judgeNonOwner(ctx, callerBound(ctx, member), change);
  if (refusal !== null) return refusal;
  // Step 7.
  const sod = sodJudge(ctx, change);
  if ('refusal' in sod) return sod.refusal;
  const anchor = anchorRefusal(ctx, change);
  return anchor ?? { branch: 'member', conflicts: sod.conflicts };
}

/**
 * What the judge would refuse if `memberId` got a role that does not exist yet and holds `rights` (US-A24.89, a PREDICTION
 * for a read; the write judges the real role). The seat is judged with the smallest role, then the rights as step 6 does.
 */
export function predictSeatWith(ctx: WorkspaceContext, memberId: string, rights: Rights): Err | null {
  const seat = judgeAccessChange(ctx, { kind: 'member.role', memberId, role: VIEWER_ROLE });
  if (isErr(seat)) return seat;
  const t = memberRow(ctx, memberId);
  const caller = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  if (seat.branch !== 'member' || t === undefined || !bindingActive(caller)) return null;
  const held = rightsOfRole(ctx, t.role);
  if (isGovernedSeat(ctx.store, ctx.actor) && !fitsWithin(rights, held)) return err('person_only', { reason: 'governed_seat', why: 'grants_access' });
  if (selfBindingOn(ctx)) {
    const b = personBoundRefusal(ctx, t.user_id, t.id, { rights, before: t.accepted_at === null ? null : held });
    if (b !== null) return b;
  }
  return ceilingOn(ctx) && !fitsWithin(rights, held) ? ceilingRefusal(callerBound(ctx, caller), rights, t.expires_on) : null;
}

/** The V4 check of a grant (`sodCheck`), for the change kinds that hand out a bundle. */
function sodJudge(ctx: WorkspaceContext, change: AccessChange): { conflicts: string[] } | { refusal: Err } {
  if (change.kind === 'member.role' || change.kind === 'member.invite') {
    const sod = sodCheck(ctx, change.role);
    return sod.refusal !== null ? { refusal: sod.refusal } : { conflicts: sod.conflicts };
  }
  if (change.kind === 'role.define') {
    const sod = sodCheck(ctx, change.roleId ?? null, change.capabilities, change.blocked);
    return sod.refusal !== null ? { refusal: sod.refusal } : { conflicts: sod.conflicts };
  }
  if (change.kind === 'role.blocks') {
    // Freeing an activity can join a pair as giving a right does, so both doors to it ask the same.
    const sod = sodCheck(ctx, change.roleId, resolveCapabilities(ctx.store, ctx.workspaceId, change.roleId), change.blocked);
    return sod.refusal !== null ? { refusal: sod.refusal } : { conflicts: sod.conflicts };
  }
  return { conflicts: [] };
}

function isErr(v: Judgement | Err): v is Err {
  return (v as { ok?: unknown }).ok === false;
}

// --- The owner bounds (clause 4, owner branch only) ------------------------------------------------------------------

function writeOwnerBound(ctx: WorkspaceContext, userId: string, dimension: 'role_cap' | 'last_day' | 'paused', bound: string | null, now: string): void {
  if (bound === null) {
    ctx.store.db.prepare('DELETE FROM member_owner_bound WHERE workspace_id = ? AND user_id = ? AND dimension = ?').run(ctx.workspaceId, userId, dimension);
    return;
  }
  ctx.store.db
    .prepare(
      `INSERT INTO member_owner_bound (workspace_id, user_id, dimension, bound, set_by, set_by_was_owner, at) VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(workspace_id, user_id, dimension) DO UPDATE SET bound = excluded.bound, set_by = excluded.set_by,
         set_by_was_owner = 1, at = excluded.at`,
    )
    .run(ctx.workspaceId, userId, dimension, bound, ctx.actor, now);
}

function writeRoleOwnerBound(ctx: WorkspaceContext, roleId: string, rights: Rights, now: string): void {
  ctx.store.db
    .prepare(
      `INSERT INTO role_owner_bound (workspace_id, role_id, caps, blocks, set_by, set_by_was_owner, at) VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(workspace_id, role_id) DO UPDATE SET caps = excluded.caps, blocks = excluded.blocks, set_by = excluded.set_by,
         set_by_was_owner = 1, at = excluded.at`,
    )
    .run(ctx.workspaceId, roleId, JSON.stringify([...rights.caps].sort()), JSON.stringify([...rights.blocks].sort()), ctx.actor, now);
}

/** What an owner's act writes (clause 4, "What an owner's act writes"), in the act's transaction, behind the second gate. */
function recordOwnerBounds(ctx: WorkspaceContext, change: AccessChange, before: { row?: MemberRow | undefined; roleRights?: Rights | undefined; userId?: string | undefined }, now: string): void {
  const close = openOwnerBoundGate(ctx.store, 'owner_act');
  try {
    switch (change.kind) {
      case 'member.role': {
        const row = before.row;
        if (row === undefined) return;
        const next = rightsOfRole(ctx, change.role);
        const has = ownerBoundsOf(ctx, row.user_id).has('role_cap');
        // A pure widen on a member without a row writes nothing; anything else is the owner's latest word.
        if (has || !fitsWithin(rightsOfRole(ctx, row.role), next)) writeOwnerBound(ctx, row.user_id, 'role_cap', rightsJson(next), now);
        return;
      }
      case 'member.expiry':
        if (before.row !== undefined) writeOwnerBound(ctx, before.row.user_id, 'last_day', change.expiresOn, now);
        return;
      case 'member.suspend':
        if (before.row !== undefined) writeOwnerBound(ctx, before.row.user_id, 'paused', change.suspended ? '1' : null, now);
        return;
      case 'member.invite': {
        const userId = before.userId;
        if (userId === undefined) return;
        if (change.expiresOn !== undefined && change.expiresOn !== null) writeOwnerBound(ctx, userId, 'last_day', change.expiresOn, now);
        const tomb = latestTombstone(ctx, userId);
        if (tomb !== undefined && tomb.revoked_by_was_owner === 1) writeOwnerBound(ctx, userId, 'role_cap', rightsJson(rightsOfRole(ctx, change.role)), now);
        return;
      }
      case 'role.define':
      case 'role.blocks': {
        const roleId = change.roleId;
        if (roleId === undefined || before.roleRights === undefined) return;
        const after = rightsOfRole(ctx, roleId);
        // Strict: dropping a capability or adding a block narrows, whether or not the role could run the action.
        const narrows = [...before.roleRights.caps].some((c) => !after.caps.has(c)) || [...after.blocks].some((x) => !before.roleRights!.blocks.has(x));
        if (narrows || roleOwnerBound(ctx, roleId) !== undefined) writeRoleOwnerBound(ctx, roleId, after, now);
        return;
      }
      default:
        return;
    }
  } finally {
    close();
  }
}

// --- The writers (one per change kind; the SQL lives here and nowhere else) -------------------------------------------

type WriteOutcome = Result;

/** Replace the blocked actions a role carries. */
function writeBlocks(ctx: WorkspaceContext, roleId: string, blocked: readonly string[], now: string): void {
  ctx.store.db.prepare('DELETE FROM role_action_right WHERE workspace_id = ? AND role_id = ?').run(ctx.workspaceId, roleId);
  const insert = ctx.store.db.prepare("INSERT INTO role_action_right (workspace_id, role_id, action, effect, created_by, created_at) VALUES (?, ?, ?, 'deny', ?, ?)");
  for (const action of [...new Set(blocked)].sort()) insert.run(ctx.workspaceId, roleId, action, ctx.actor, now);
}

function addDays(isoInstant: string, days: number): string {
  const base = new Date(isoInstant);
  if (Number.isNaN(base.getTime())) return isoInstant;
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

const INVITE_DAYS = 14;

/** Seat every D13 actor as an accepted owner of an unprovisioned book (D50); answers the caller's member id. */
function seatOwners(ctx: WorkspaceContext, now: string): string | undefined {
  const db = ctx.store.db;
  let callerMemberId: string | undefined;
  for (const actor of seatingOrder(ctx.actor)) {
    const existing = db.prepare('SELECT id FROM user WHERE actor_id = ?').get(actor) as { id: string } | undefined;
    const userId = existing?.id ?? ctx.ids.next('user');
    if (existing === undefined) db.prepare('INSERT INTO user (id, actor_id, email, display_name, created_at) VALUES (?, ?, NULL, NULL, ?)').run(userId, actor, now);
    const memberId = ctx.ids.next('member');
    db.prepare(
      `INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(memberId, ctx.workspaceId, userId, OWNER_ROLE, now, now, ctx.actor);
    // `actor` is who was SEATED; `ctx.actor` is who did the seating, and the audit column means the latter.
    ctx.audit.record({ entityKind: 'workspace_member', entityId: memberId, action: 'claim_owner', actor: ctx.actor, at: now });
    if (actor === ctx.actor) callerMemberId = memberId;
  }
  return callerMemberId;
}

/** The `user` row of a local actor (`actor_id`), written when this ledger has none yet (a root in another ledger). */
function userOfActor(ctx: WorkspaceContext, actor: string, now: string): string {
  const db = ctx.store.db;
  const existing = db.prepare('SELECT id FROM user WHERE actor_id = ?').get(actor) as { id: string } | undefined;
  if (existing !== undefined) return existing.id;
  const userId = ctx.ids.next('user');
  db.prepare('INSERT INTO user (id, actor_id, email, display_name, created_at) VALUES (?, ?, NULL, NULL, ?)').run(userId, actor, now);
  return userId;
}

/**
 * M-1 / rulings S1, S6: the two seats of an agent restore's copy, nothing more. The owner it acts for as `owner`; the
 * agent (the caller) in its source role, each with the last day of the source; and what an owner bounded for either of them there.
 * The roles are the source's, written before this runs (`ACCESS_STATE_TABLES`), so a custom role that is not in the copy
 * is not in the source either: refused, the restore rolls back whole.
 */
function seatAgentRestore(ctx: WorkspaceContext, change: Extract<AccessChange, { kind: 'system.seat_agent_restore' }>, now: string): WriteOutcome {
  const db = ctx.store.db;
  if (!isBuiltinRole(change.agentRole) && db.prepare('SELECT 1 FROM role_def WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, change.agentRole) === undefined) {
    return err('agent_role_missing', { role: change.agentRole, workspaceId: ctx.workspaceId });
  }
  const insert = db.prepare(
    `INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by, expires_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const ownerMemberId = ctx.ids.next('member');
  const ownerUserId = userOfActor(ctx, change.owner, now);
  insert.run(ownerMemberId, ctx.workspaceId, ownerUserId, OWNER_ROLE, now, now, ctx.actor, change.ownerExpiresOn);
  ctx.audit.record({ entityKind: 'workspace_member', entityId: ownerMemberId, action: 'seat_agent_restore', actor: ctx.actor, at: now });
  const agentMemberId = ctx.ids.next('member');
  const agentUserId = userOfActor(ctx, ctx.actor, now);
  insert.run(agentMemberId, ctx.workspaceId, agentUserId, change.agentRole, now, now, ctx.actor, change.agentExpiresOn);
  ctx.audit.record({ entityKind: 'workspace_member', entityId: agentMemberId, action: 'seat_agent_restore', actor: ctx.actor, at: now });
  const bound = db.prepare('INSERT INTO member_owner_bound (workspace_id, user_id, dimension, bound, set_by, set_by_was_owner, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const b of change.memberBounds) {
    const userId = b['actor'] === change.owner ? ownerUserId : b['actor'] === ctx.actor ? agentUserId : undefined;
    if (userId !== undefined) bound.run(ctx.workspaceId, userId, b['dimension'], b['bound'], b['set_by'], b['set_by_was_owner'], b['at']);
  }
  return ok({ ownerMemberId, agentMemberId });
}

function writeChange(ctx: WorkspaceContext, change: AccessChange, judgement: Judgement, now: string): WriteOutcome {
  const db = ctx.store.db;
  const audit = (entityKind: string, entityId: string, action: string): void => ctx.audit.record({ entityKind, entityId, action, actor: ctx.actor, at: now });
  const ownerAct = judgement.branch === 'owner';
  switch (change.kind) {
    case 'system.seat_first_owner':
      return ok({ memberId: seatOwners(ctx, now) ?? null });
    case 'system.seat_agent_restore':
      return seatAgentRestore(ctx, change, now);
    case 'system.seed_roles': {
      // Idempotent by construction (`INSERT ... WHERE NOT EXISTS` per row): never overwrites a tuned bundle.
      const insert = db.prepare(
        `INSERT INTO role_def (id, workspace_id, name, capabilities_json, is_builtin, archived, created_by, created_at, updated_at)
         SELECT ?, ?, ?, ?, 1, 0, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM role_def WHERE workspace_id = ? AND id = ?)`,
      );
      for (const roleId of EDITABLE_BUILTIN_ROLES) {
        insert.run(roleId, ctx.workspaceId, roleId, JSON.stringify(defaultCapabilitiesFor(roleId) ?? []), ctx.actor, now, now, ctx.workspaceId, roleId);
      }
      return ok({});
    }
    case 'member.role': {
      const row = memberRow(ctx, change.memberId);
      if (row === undefined) return err('member_not_found', { memberId: change.memberId });
      db.prepare('UPDATE workspace_member SET role = ? WHERE workspace_id = ? AND id = ?').run(change.role, ctx.workspaceId, change.memberId);
      if (ownerAct) recordOwnerBounds(ctx, change, { row }, now);
      audit('workspace_member', change.memberId, 'set_role');
      return ok({ memberId: change.memberId, role: change.role });
    }
    case 'member.suspend': {
      const row = memberRow(ctx, change.memberId);
      if (row === undefined) return err('member_not_found', { memberId: change.memberId });
      const reason = typeof change.reason === 'string' && change.reason.trim() !== '' ? change.reason.trim() : null;
      db.prepare('UPDATE workspace_member SET suspended_at = ?, suspended_by = ?, suspend_reason = ? WHERE workspace_id = ? AND id = ?').run(
        change.suspended ? now : null,
        change.suspended ? ctx.actor : null,
        change.suspended ? reason : null,
        ctx.workspaceId,
        change.memberId,
      );
      if (ownerAct) recordOwnerBounds(ctx, change, { row }, now);
      audit('workspace_member', change.memberId, change.suspended ? 'suspend' : 'unsuspend');
      return ok({ memberId: change.memberId, suspended: change.suspended, changed: true, ...(change.suspended ? { suspendedAt: now } : {}) });
    }
    case 'member.expiry': {
      const row = memberRow(ctx, change.memberId);
      if (row === undefined) return err('member_not_found', { memberId: change.memberId });
      db.prepare('UPDATE workspace_member SET expires_on = ? WHERE workspace_id = ? AND id = ?').run(change.expiresOn, ctx.workspaceId, change.memberId);
      if (ownerAct) recordOwnerBounds(ctx, change, { row }, now);
      audit('workspace_member', change.memberId, 'set_expiry');
      return ok({ memberId: change.memberId, expiresOn: change.expiresOn, changed: true });
    }
    case 'member.revoke': {
      const row = memberRow(ctx, change.memberId);
      if (row === undefined) return ok({ memberId: change.memberId, revoked: true });
      db.prepare('DELETE FROM workspace_member WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, change.memberId);
      db.prepare(
        `UPDATE invite SET expires_at = ? WHERE workspace_id = ? AND accepted_at IS NULL AND email = (SELECT email FROM user WHERE id = ?)`,
      ).run(addDays(now, -INVITE_DAYS), ctx.workspaceId, row.user_id);
      const tokens = db.prepare('SELECT id FROM api_token WHERE workspace_id = ? AND user_id = ? AND revoked_at IS NULL').all(ctx.workspaceId, row.user_id) as {
        id: string;
      }[];
      // D264: the person's API tokens die with the membership (credential time, as every token stamp).
      for (const tok of tokens) {
        const at = credentialNow();
        db.prepare('UPDATE api_token SET revoked_at = ?, revoked_by = ? WHERE workspace_id = ? AND id = ?').run(at, ctx.actor, ctx.workspaceId, tok.id);
        ctx.audit.record({ entityKind: 'api_token', entityId: tok.id, action: 'revoke', actor: ctx.actor, at });
      }
      // The tombstone (clause 4): one append-only row per revoke, owner or not.
      db.prepare('INSERT INTO member_revocation (workspace_id, user_id, revoked_by, revoked_by_was_owner, at) VALUES (?, ?, ?, ?, ?)').run(
        ctx.workspaceId,
        row.user_id,
        ctx.actor,
        ownerAct ? 1 : 0,
        now,
      );
      audit('workspace_member', change.memberId, 'revoke');
      return ok({ memberId: change.memberId, revoked: true, ...(tokens.length > 0 ? { tokensRevoked: tokens.length } : {}) });
    }
    case 'member.invite': {
      // The first invite provisions the book (D50): every D13 actor is seated as an owner first, so the caller is the
      // owner of the book she invites into, and her act is an owner's act.
      let inviterIsOwner = ownerAct;
      if (judgement.branch === 'unprovisioned') inviterIsOwner = seatOwners(ctx, now) !== undefined;
      const email = change.email.trim().toLowerCase();
      const kind: MemberKind = isMemberKind(change.memberKind) ? change.memberKind : 'human';
      const existing = db.prepare('SELECT id, kind FROM user WHERE email = ?').get(email) as { id: string; kind: string } | undefined;
      // M01 (critic M2; US-M01.45): an address an entry of any instance role names as a person, the lines of
      // instance.admins included, is never minted as an agent identity by an invite. The first invite
      // fixes the identity's kind, so a company owner could otherwise turn the person the instance named into an agent
      // before that person's first redeem. A person names an agent as instance admin only knowingly,
      // after its agent identity exists (D304 point 3).
      // Critic M-A, the mirror: an address a person named AS an agent is minted only as an agent, never as a person,
      // so an instance rebuild that dropped the agent identity cannot bring the address back as a writer.
      if (existing === undefined) {
        const problem = inviteKindProblem(ctx.store, email, kind, ctx.actor, { identitySource: ctx.identitySource, fileHolder: ctx.fileHolder });
        if (problem !== null) return problem;
      }
      const userId = existing?.id ?? ctx.ids.next('user');
      if (existing === undefined) {
        db.prepare('INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES (?, NULL, ?, ?, ?, ?)').run(userId, email, change.displayName ?? null, kind, now);
      }
      const pending = memberRowOfUser(ctx, userId);
      if (pending !== undefined && pending.accepted_at !== null) return err('already_member', { email, memberId: pending.id });
      const memberId = pending?.id ?? ctx.ids.next('member');
      const expiresOn = change.expiresOn ?? null;
      if (pending !== undefined) {
        db.prepare(
          'UPDATE workspace_member SET role = ?, invited_at = ?, created_by = ?, expires_on = ? WHERE workspace_id = ? AND id = ? AND accepted_at IS NULL',
        ).run(change.role, now, ctx.actor, expiresOn, ctx.workspaceId, memberId);
      } else {
        db.prepare(
          `INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by, expires_on) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(memberId, ctx.workspaceId, userId, change.role, now, ctx.actor, expiresOn);
      }
      const token = ctx.ids.next('invite');
      const expiresAt = addDays(now, INVITE_DAYS);
      db.prepare(
        `INSERT INTO invite (token, workspace_id, email, role, expires_at, accepted_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(token, ctx.workspaceId, email, change.role, expiresAt, ctx.actor, now);
      if (inviterIsOwner) recordOwnerBounds(ctx, change, { userId }, now);
      audit('workspace_member', memberId, 'invite');
      // What the identity IS after this invite: the stored kind for a known email, the requested one for a new one.
      const effectiveKind: MemberKind = existing !== undefined && isMemberKind(existing.kind) ? existing.kind : kind;
      return ok({
        memberId,
        userId,
        email,
        role: change.role,
        kind: effectiveKind,
        token,
        expiresAt,
        delivery: 'prepared',
        /** True when this invite re-armed a pending row whose earlier invite had expired (J8.8). */
        replacedExpired: pending !== undefined,
        ...(expiresOn !== null ? { expiresOn } : {}),
      });
    }
    case 'member.accept': {
      const invite = db.prepare('SELECT token, workspace_id, email, role, expires_at, accepted_at FROM invite WHERE token = ?').get(change.token) as
        | { token: string; workspace_id: string; email: string; role: string; expires_at: string; accepted_at: string | null }
        | undefined;
      if (invite === undefined) return err('invite_not_found', { token: change.token });
      if (invite.accepted_at !== null) return err('invite_already_accepted', { token: change.token });
      if (invite.expires_at < now) return err('invite_expired', { token: change.token });
      const user = db.prepare('SELECT id, actor_id FROM user WHERE email = ?').get(invite.email) as { id: string; actor_id: string | null } | undefined;
      if (user === undefined) return err('invite_not_found', { token: change.token });
      const actor = change.subject !== undefined ? servedMemberActor(user.id) : ctx.actor;
      // Bind if unbound; the same actor again is a no-op; a different bound actor is never rebound (m2).
      if (user.actor_id !== null && user.actor_id !== actor) return err('actor_rebind', { userId: user.id });
      if (change.subject !== undefined) db.prepare('UPDATE user SET actor_id = ?, subject = ? WHERE id = ?').run(actor, change.subject.trim(), user.id);
      else if (user.actor_id === null) db.prepare('UPDATE user SET actor_id = ? WHERE id = ?').run(actor, user.id);
      const member = db.prepare('SELECT id FROM workspace_member WHERE workspace_id = ? AND user_id = ?').get(invite.workspace_id, user.id) as { id: string } | undefined;
      if (member === undefined) return err('invite_not_found', { token: change.token });
      // §H-TENANT: the token locates the invite; every write after it names the invite's workspace.
      db.prepare('UPDATE workspace_member SET accepted_at = ? WHERE workspace_id = ? AND id = ?').run(now, invite.workspace_id, member.id);
      db.prepare('UPDATE invite SET accepted_at = ? WHERE workspace_id = ? AND token = ?').run(now, invite.workspace_id, change.token);
      return ok({ workspaceId: invite.workspace_id, role: invite.role, memberId: member.id });
    }
    case 'role.define': {
      const roleRights = change.roleId === undefined ? undefined : rightsOfRole(ctx, change.roleId);
      if (change.roleId !== undefined) {
        const existing = db.prepare('SELECT name FROM role_def WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, change.roleId) as { name: string } | undefined;
        if (existing === undefined) {
          if (!EDITABLE_BUILTIN_ROLES.includes(change.roleId)) return err('role_not_found', { roleId: change.roleId });
          db.prepare(
            `INSERT INTO role_def (id, workspace_id, name, capabilities_json, is_builtin, archived, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)`,
          ).run(change.roleId, ctx.workspaceId, change.name ?? change.roleId, JSON.stringify([...new Set(change.capabilities)]), ctx.actor, now, now);
        } else {
          db.prepare('UPDATE role_def SET name = ?, capabilities_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(
            change.name ?? existing.name,
            JSON.stringify([...new Set(change.capabilities)]),
            now,
            ctx.workspaceId,
            change.roleId,
          );
        }
        if (change.blocked !== undefined) writeBlocks(ctx, change.roleId, change.blocked, now);
        if (ownerAct) recordOwnerBounds(ctx, change, { roleRights }, now);
        const caps = new Set(change.capabilities);
        const sameRights = roleRights !== undefined && caps.size === roleRights.caps.size && change.capabilities.every((c) => roleRights.caps.has(c));
        if (change.blocked === undefined || !sameRights) audit('role_def', change.roleId, 'update');
        if (change.blocked !== undefined) audit('role_def', change.roleId, 'set_action_rights');
        return ok({ roleId: change.roleId, capabilities: [...new Set(change.capabilities)] });
      }
      if (typeof change.name !== 'string' || change.name === '') return err('invalid_input', { field: 'name' });
      const id = ctx.ids.next('role');
      db.prepare(
        `INSERT INTO role_def (id, workspace_id, name, capabilities_json, is_builtin, archived, created_by, created_at, updated_at, copied_from) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`,
      ).run(id, ctx.workspaceId, change.name, JSON.stringify([...new Set(change.capabilities)]), ctx.actor, now, now, change.copiedFrom ?? null);
      writeBlocks(ctx, id, change.blocked ?? [], now);
      audit('role_def', id, 'create');
      return ok({ roleId: id, capabilities: [...new Set(change.capabilities)] });
    }
    case 'role.archive': {
      const held = db.prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ? AND role = ?').get(ctx.workspaceId, change.roleId) as { n: number };
      if (held.n > 0) return err('role_in_use', { roleId: change.roleId, memberCount: held.n });
      db.prepare('UPDATE role_def SET archived = 1, updated_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, change.roleId);
      audit('role_def', change.roleId, 'archive');
      return ok({ roleId: change.roleId });
    }
    case 'role.blocks': {
      if (isFixedRole(change.roleId)) return err('builtin_fixed', { roleId: change.roleId });
      const roleRights = rightsOfRole(ctx, change.roleId);
      writeBlocks(ctx, change.roleId, change.blocked, now);
      if (ownerAct) recordOwnerBounds(ctx, change, { roleRights }, now);
      audit('role_def', change.roleId, 'set_action_rights');
      return ok({ roleId: change.roleId, blocked: [...new Set(change.blocked)].sort(), changed: true });
    }
    case 'token.mint': {
      const me = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
      if (me === undefined) return err('not_a_member', { workspaceId: ctx.workspaceId });
      db.prepare(
        `INSERT INTO api_token (id, workspace_id, user_id, label, secret_hash, created_at, expires_at, revoked_at, revoked_by, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      ).run(change.tokenId, ctx.workspaceId, me.userId, change.label, change.secretHash, change.createdAt, change.expiresAt);
      ctx.audit.record({ entityKind: 'api_token', entityId: change.tokenId, action: 'mint', actor: ctx.actor, at: change.createdAt });
      return ok({ tokenId: change.tokenId });
    }
    case 'token.revoke': {
      db.prepare('UPDATE api_token SET revoked_at = ?, revoked_by = ? WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL').run(change.at, ctx.actor, ctx.workspaceId, change.tokenId);
      ctx.audit.record({ entityKind: 'api_token', entityId: change.tokenId, action: 'revoke', actor: ctx.actor, at: change.at });
      return ok({ tokenId: change.tokenId, revoked: true, revokedAt: change.at });
    }
    case 'setting': {
      if (!change.key.startsWith('access.')) return err('invalid_input', { field: 'key', reason: 'not_an_access_key' });
      if (change.value === null) db.prepare('DELETE FROM workspace_setting WHERE workspace_id = ? AND key = ?').run(ctx.workspaceId, change.key);
      else
        db.prepare(
          `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        ).run(ctx.workspaceId, change.key, JSON.stringify(change.value), now, ctx.actor);
      return ok({ key: change.key, value: change.value });
    }
    case 'workspace.copy_from':
      // A judgement only: the copy itself writes a NEW workspace through its own named gate (`restore`,
      // `landscape_copy`), after this answered yes.
      return ok({ source: change.source, allowed: true });
  }
}

// --- Clause 5 in the ROOT ledger (re-cut 4.1) -----------------------------------------------------------------------

/** Where a carried book's root lives: the root environment's ledger file and the book's id there. */
export interface CopyRoot {
  readonly dbPath: string;
  /** The session's own store, when the root IS the session's ledger (judged in place, never re-opened by path). */
  readonly store?: SqliteStore | undefined;
  readonly workspaceId: string;
  readonly env?: string | undefined;
}

/**
 * Clause 5 for a governed seat or a caller who is not the file holder (T2, T4), judged in the ROOT book's own ledger,
 * never the session's: the root book's `access.self_binding` and `access.agent_setup`, and the actor's seat there, through
 * the same judge (`judgeAccessChange`, read only). The ledger is opened read-only by path and closed again. Fails closed:
 * a root ledger that cannot be opened or read, or a root book that is not in it, refuses `copy_root_unresolved`.
 */
export function judgeCopyInRootLedger(
  ctx: WorkspaceContext,
  root: CopyRoot,
  via: CopyVia,
  openReadOnly: OpenLedgerReadOnly,
  // D291: called with the root-ledger context once the judge let the copy through, before the ledger closes, so a
  // caller reads what it needs from the root book (the restore's `access.agent_restore` grant) in the same open.
  onPass?: (inRoot: WorkspaceContext) => void,
): Err | null {
  if (isFileHolder(ctx)) return null;
  let opened: ReturnType<OpenLedgerReadOnly> | undefined;
  try {
    // The driver stays out of this module (the Studio imports it): the caller hands in the read-only opener.
    if (root.store === undefined) opened = openReadOnly(root.dbPath);
    const db = opened?.db;
    const read = db ?? root.store!.db;
    if (read.prepare('SELECT 1 FROM workspace WHERE id = ?').get(root.workspaceId) === undefined) {
      return err('copy_root_unresolved', { workspaceId: root.workspaceId, ...(root.env !== undefined ? { env: root.env } : {}), reason: 'root_book_absent' });
    }
    // Only `store.db` is read on this path (the members, users and settings tables); the wrapper never writes.
    const rootStore = root.store ?? ({ db } as unknown as SqliteStore);
    // The acting context, moved onto the root ledger: same actor, identity and declared embedder, never the grant.
    const inRoot: WorkspaceContext = { ...ctx, store: rootStore, workspaceId: root.workspaceId, fileHolder: undefined };
    const judged = judgeAccessChange(inRoot, { kind: 'workspace.copy_from', source: root.workspaceId, via });
    if (isErr(judged)) return judged;
    onPass?.(inRoot);
    return null;
  } catch (e) {
    return err('copy_root_unresolved', {
      workspaceId: root.workspaceId,
      ...(root.env !== undefined ? { env: root.env } : {}),
      reason: 'root_ledger_unreadable',
      detail: e instanceof Error ? e.message : String(e),
    });
  } finally {
    opened?.close();
  }
}

/** Opens a ledger file READ-ONLY by path (`portability.ts` `openLedgerReadOnly`); `close` releases it. */
export type OpenLedgerReadOnly = (dbPath: string) => { readonly db: SqliteStore['db']; close(): void };

// --- The entry ------------------------------------------------------------------------------------------------------

/**
 * Judge and make one access change, atomically. Refusals come back as `{ ok: false }` with nothing written; a
 * throw inside the writer rolls the whole transaction back. The gate is open for the writer's span only.
 */
export function applyAccessChange(ctx: WorkspaceContext, change: AccessChange): Result {
  try {
    return ctx.store.tx(() => {
      const judgement = judgeAccessChange(ctx, change);
      if (isErr(judgement)) return judgement;
      const now = ctx.clock.now();
      const close = openAccessGate(ctx.store, 'access_change');
      let outcome: Result;
      try {
        outcome = writeChange(ctx, change, judgement, now);
      } finally {
        close();
      }
      // A writer that refuses after a first statement (an invite to someone already seated) rolls back whole.
      if (!outcome.ok) throw new RollBack(outcome);
      if (judgement.conflicts.length > 0) return ok({ ...(outcome as unknown as Record<string, unknown>), conflicts: judgement.conflicts });
      return outcome;
    });
  } catch (e) {
    if (e instanceof RollBack) return e.outcome;
    throw e;
  }
}

class RollBack extends Error {
  constructor(readonly outcome: Err) {
    super(outcome.error);
  }
}
