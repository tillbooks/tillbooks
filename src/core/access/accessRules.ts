/**
 * D278 / D281, the Verwaltung's access rules: the grant ceiling (US-A24.19), the segregation pairs (US-A24.54,
 * Sicherheit `sod-action-pairs`, `sod-at-assign`) and the action blocks per role (D281 decision 2, layer 2:
 * `act-override`, deny only in this run).
 *
 * EVERY RULE IS A SETTING AND EVERY DEFAULT IS TODAY (D278 point 2, D172). With `access.grant_ceiling` = `off`,
 * `access.sod_mode` = `off` and `access.action_rights` = `off` nothing in this module reads a row or refuses a call,
 * so a book that switched nothing behaves exactly as before. Each function opens with its setting for that reason.
 *
 * THE ONE RESOLVER STAYS THE ONE RESOLVER. Nothing here answers "may this actor hold capability X"; that is
 * `capabilityFor`. The grant ceiling compares two bundles `resolveCapabilities` already answers, the pairs are a
 * report over the same bundles, and an action block is a further NO after the capability gate said yes, never a yes
 * the gate did not give (an `allow` that widens a role needs the inner checks, `wo-inner-checks`, a later run).
 *
 * §H-TENANT: every query names the workspace as its whole predicate.
 */

import { applyAccessChange } from './accessWrite.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { ok } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import type { Capability } from './capabilities.js';
import { CAPABILITY_IDS, OWNER_ROLE, VIEWER_ROLE, isCapability } from './capabilities.js';
import { CAPABILITY_FOR_ACTION, isUngated, requiredCapabilitiesFor } from './actionCapabilities.js';
import { bindingActive, isProvisioned, memberFor, resolveCapabilities } from './capability.js';
import { roleViewOf } from './roleView.js';
import { getSetting } from '../settings/settings.js';
import { isActionId, parseSodRules } from './sodRules.js';

import { placeOfAction } from './areaWords.js';

export { isActionId, parseSodRules, sodRulesProblem } from './sodRules.js';
export type { SodPair } from './sodRules.js';

export const GRANT_CEILING_SETTING = 'access.grant_ceiling';
export const SOD_RULES_SETTING = 'access.sod_rules';
export const SOD_MODE_SETTING = 'access.sod_mode';
export const ACTION_RIGHTS_SETTING = 'access.action_rights';

/** US-A24.32: may a person who manages access look at the book as a role sees it (`roleView.ts`)? */
export const PREVIEW_AS_ROLE_SETTING = 'access.preview_as_role';

/** The bundle a role id resolves to, the owner's whole registry included (the two anchors answered as `capability.ts`). */
function bundleOf(ctx: WorkspaceContext, roleId: string): readonly Capability[] {
  return resolveCapabilities(ctx.store, ctx.workspaceId, roleId);
}

// --- The segregation pairs (US-A24.54) -------------------------------------------------------------------------

/** The capabilities an action asks for on an empty input (its declared minimum for an input-keyed rule). */
export function actionNeeds(action: string): readonly Capability[] {
  const rule = CAPABILITY_FOR_ACTION[action];
  if (rule === undefined || isUngated(rule)) return [];
  try {
    return requiredCapabilitiesFor(action, {});
  } catch {
    return [];
  }
}

/** Does a bundle (with its role's blocks) hold one side of a pair? */
function holdsItem(bundle: ReadonlySet<Capability>, blocked: ReadonlySet<string>, item: string): boolean {
  if (isCapability(item)) return bundle.has(item);
  if (blocked.has(item)) return false;
  return actionNeeds(item).every((c) => bundle.has(c));
}

/** The pairs a bundle combines, as `a+b` labels, in the setting's order. Owner never conflicts (US-A24.54). */
export function sodConflictsOf(ctx: WorkspaceContext, roleId: string | null, bundle: readonly Capability[], blocks?: readonly string[]): string[] {
  if (roleId === OWNER_ROLE) return [];
  const parsed = parseSodRules(getSetting<string>(ctx, SOD_RULES_SETTING));
  if ('problem' in parsed) return [];
  const caps = new Set(bundle);
  // `blocks`: the list the act itself stores with the rights (a copy, a role changed with its blocked actions).
  const blocked = blocks !== undefined ? new Set(blocks) : roleId === null ? new Set<string>() : blockedActionsOf(ctx, roleId);
  return parsed.pairs.filter((p) => holdsItem(caps, blocked, p.a) && holdsItem(caps, blocked, p.b)).map((p) => `${p.a}+${p.b}`);
}

/** The mode, read once: `off` (today), `warn`, `refuse`. */
export function sodMode(ctx: WorkspaceContext): 'off' | 'warn' | 'refuse' {
  const mode = getSetting<string>(ctx, SOD_MODE_SETTING);
  return mode === 'warn' || mode === 'refuse' ? mode : 'off';
}

/**
 * The check a role save or an assignment runs. `off`: nothing. `warn`: the conflicts ride back on the answer and the
 * write goes through (D287 point 6: no reason is required). `refuse`: `sod_conflict` naming the pairs. A role that is
 * changed is refused only the pairs the change newly joins: one that holds a pair already can still be narrowed, blocked
 * and renamed. An assignment hands out the whole role, so every pair of it counts.
 */
export function sodCheck(ctx: WorkspaceContext, roleId: string | null, bundle?: readonly Capability[], blocks?: readonly string[]): { refusal: Err | null; conflicts: string[] } {
  const mode = sodMode(ctx);
  if (mode === 'off') return { refusal: null, conflicts: [] };
  const caps = bundle ?? (roleId === null ? [] : bundleOf(ctx, roleId));
  const conflicts = sodConflictsOf(ctx, roleId, caps, blocks);
  if (conflicts.length === 0) return { refusal: null, conflicts };
  if (mode !== 'refuse') return { refusal: null, conflicts };
  const held = bundle === undefined || roleId === null ? [] : sodConflictsOf(ctx, roleId, bundleOf(ctx, roleId));
  const joined = conflicts.filter((pair) => !held.includes(pair));
  if (joined.length > 0) return { refusal: err('sod_conflict', { setting: SOD_MODE_SETTING, role: roleId, conflicts: joined }), conflicts };
  return { refusal: null, conflicts };
}

/**
 * US-A24.88: under `refuse` a person who left a role that joins a pair does not get it back, so the way back would be
 * refused. Said in the answer of every change that takes somebody out of a role; empty everywhere else, and before the
 * first invitation, where the judge asks nothing of the person at this computer.
 */
export function noWayBackTo(ctx: WorkspaceContext, roleId: string): { noWayBack?: string[] } {
  if (!isProvisioned(ctx.store, ctx.workspaceId)) return {};
  const pairs = sodCheck(ctx, roleId).refusal?.['conflicts'] as string[] | undefined;
  return pairs === undefined ? {} : { noWayBack: pairs };
}

/** The pairs a role joins now, where the judge would refuse to join one again; ask before a change and after it (`endedPairs`). */
export function refusedPairs(ctx: WorkspaceContext, roleId: string): string[] {
  if (sodMode(ctx) !== 'refuse' || !isProvisioned(ctx.store, ctx.workspaceId)) return [];
  return sodConflictsOf(ctx, roleId, bundleOf(ctx, roleId));
}
/** A pair a change to a role ended can not be joined again, so the way back of that change would be refused. */
export function endedPairs(before: readonly string[], after: readonly string[]): { noWayBack?: string[] } {
  const ended = before.filter((pair) => !after.includes(pair));
  return ended.length === 0 ? {} : { noWayBack: ended };
}

// --- Action blocks per role (D281 layer 2) ---------------------------------------------------------------------

/** Is the action layer switched on in this book? Off (today) means no block is read anywhere. */
export function actionRightsOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, ACTION_RIGHTS_SETTING) === 'on';
}

/** The actions a role blocks, as stored (read whether the layer is on or not; the door reads `actionRightsOn` first). */
export function blockedActionsOf(ctx: WorkspaceContext, roleId: string): Set<string> {
  const rows = ctx.store.db
    .prepare("SELECT action FROM role_action_right WHERE workspace_id = ? AND role_id = ? AND effect = 'deny' ORDER BY action")
    .all(ctx.workspaceId, roleId) as { action: string }[];
  return new Set(rows.map((r) => r.action));
}

/**
 * THE DOOR'S SECOND QUESTION (D281): with the layer on, is this action blocked for the caller's role? Asked by the
 * registry boundary after the capability gate admitted the call, and by the agent dial before it drafts, so a person,
 * the agent, a token, a plugin and the approver of a Vorschlag all meet the same block. Null when the layer is off,
 * on an unprovisioned book, for a caller who holds nothing (the gate already refused), and for the two fixed roles
 * (owner and viewer carry no blocks).
 */
export function actionBlockRefusal(ctx: WorkspaceContext, actor: string, action: string): Err | null {
  if (!actionRightsOn(ctx)) return null;
  // A role is looked at before the first invitation too: its blocks count, the caller's own seat has none yet.
  const view = roleViewOf(ctx.workspaceId, actor);
  if (view !== null && view !== 'elsewhere') {
    const viewed = roleBlockRefusal(ctx, view.roleId, action);
    if (viewed !== null) return viewed;
  }
  if (!isProvisioned(ctx.store, ctx.workspaceId)) return null;
  const me = memberFor(ctx.store, ctx.workspaceId, actor);
  if (!bindingActive(me)) return null;
  return roleBlockRefusal(ctx, me.role, action);
}

/** The one stored block, asked for a role. The two fixed roles carry none. */
function roleBlockRefusal(ctx: WorkspaceContext, role: string, action: string): Err | null {
  if (role === OWNER_ROLE || role === VIEWER_ROLE) return null;
  const row = ctx.store.db
    .prepare("SELECT 1 AS present FROM role_action_right WHERE workspace_id = ? AND role_id = ? AND action = ? AND effect = 'deny'")
    .get(ctx.workspaceId, role, action) as { present: number } | undefined;
  if (row === undefined) return null;
  return err('permission_denied', { action, role, actionBlocked: true, setting: ACTION_RIGHTS_SETTING });
}

export interface SetRoleActionRightsInput {
  roleId?: unknown;
  blocked?: unknown;
}

/**
 * Replace a role's blocked actions (an absolute list: a second call with the same list writes nothing). The fixed
 * roles carry none (`builtin_fixed`); an id that names no action is refused (`unknown_action`). Audited as one act
 * on the role. Written whether or not the layer is on: the blocks wait until a person switches it on.
 */
export function setRoleActionRights(ctx: WorkspaceContext, input: SetRoleActionRightsInput, isAssignable: (roleId: string) => boolean): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  if (typeof input.roleId !== 'string' || input.roleId === '') return err('invalid_input', { field: 'roleId' });
  const roleId = input.roleId;
  if (roleId === OWNER_ROLE || roleId === VIEWER_ROLE) return err('builtin_fixed', { roleId });
  if (!isAssignable(roleId)) return err('role_not_found', { roleId });
  if (!Array.isArray(input.blocked) || input.blocked.some((a) => typeof a !== 'string')) return err('invalid_input', { field: 'blocked' });
  const unknown = (input.blocked as string[]).find((a) => !isActionId(a));
  if (unknown !== undefined) return err('unknown_action', { action: unknown });
  const wanted = [...new Set(input.blocked as string[])].sort();
  const current = [...blockedActionsOf(ctx, roleId)].sort();
  if (wanted.length === current.length && wanted.every((a, i) => a === current[i])) return ok({ roleId, blocked: wanted, changed: false });
  // Her own role (clause 1, `self_bound`), the ceiling on what an unblock hands out (clause 3) and the owner's bound
  // on the role (clause 4) are the judge's (`role.blocks`). The old unconditional `own_role` refusal is gone: with
  // `access.self_binding` off a manager may edit her own role's blocks (D172, bite test 6).
  const paired = refusedPairs(ctx, roleId);
  const written = applyAccessChange(ctx, { kind: 'role.blocks', roleId, blocked: wanted });
  return written.ok ? { ...written, ...endedPairs(paired, refusedPairs(ctx, roleId)) } : written;
}

/**
 * The action catalogue (D281 decision 1, Sicherheit `id-verb`, `id-search`): every action id with the rights it asks
 * for, filtered by a part of its id, and, for a role, which of them the role blocks. Words per action live with the
 * Studio's command source; the agent searches by id. `area` and `step` say where the action stands in the words per area.
 */
export function listActions(ctx: WorkspaceContext, input: { roleId?: unknown; query?: unknown }): Result {
  const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
  const roleId = typeof input.roleId === 'string' && input.roleId !== '' ? input.roleId : null;
  const blocked = roleId === null ? new Set<string>() : blockedActionsOf(ctx, roleId);
  const actions = Object.keys(CAPABILITY_FOR_ACTION)
    .filter((id) => query === '' || id.includes(query))
    .sort()
    .map((id) => ({ id, capabilities: [...actionNeeds(id)], ...placeOfAction(actionNeeds(id)), ...(roleId === null ? {} : { blocked: blocked.has(id) }) }));
  return ok({ actions, enabled: actionRightsOn(ctx), ...(roleId === null ? {} : { roleId, blocked: [...blocked].sort() }) });
}

/** For a role id or the owner: the whole registry, so a caller of `explain_member_access` reads one shape. */
export function bundleForRole(ctx: WorkspaceContext, roleId: string): readonly Capability[] {
  return roleId === OWNER_ROLE ? CAPABILITY_IDS : bundleOf(ctx, roleId);
}

/**
 * US-A24.89: a plan about a person was made while they held `expectedRole`. Holding another one now, what it gives and takes is
 * no longer what the plan said, so it is refused and planned again. Left out, nothing is asked.
 */
export function roleMoved(memberId: string, role: string, expectedRole: unknown): Err | null {
  if (expectedRole === undefined || expectedRole === role) return null;
  if (typeof expectedRole !== 'string') return err('invalid_input', { field: 'expectedRole' });
  return err('member_role_moved', { memberId, expectedRole, role });
}
