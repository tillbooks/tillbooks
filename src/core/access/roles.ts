/**
 * A24 §4, custom roles: `defineRole`, `listRoles`, `archiveRole`.
 *
 * A role is a NAMED SUBSET OF THE REGISTRY and nothing else. It cannot invent a capability, it
 * cannot remove the check on a verb, and it cannot touch the two anchors. That is the entire
 * safety argument for letting a workspace reshape its own matrix: the flexible thing is which role
 * holds which capability, and the fixed thing is that every gated verb still asks.
 *
 * THE SEED IS LAZY, AND THAT IS THE INTERESTING DECISION HERE. The spec seeds the three editable
 * built-ins at workspace creation. `create_workspace` predates this capability by fifteen others,
 * so every workspace that exists would carry an unseeded hole that only a migration could fill,
 * and a migration that writes a permissions row into fifteen shipped databases is a large,
 * irreversible act in service of a row that says exactly what the code already says. So the rows
 * are written on the first `list_roles` or `define_role` in a workspace instead, and until then
 * `resolveCapabilities` answers from `BUILTIN_ROLE_DEFAULTS`. The seed materialises a default; it
 * never changes a meaning, and `capability.ts` reads the same bundle either way.
 */

import { applyAccessChange } from './accessWrite.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { requireString, optionalId } from '../ledger/inputGuards.js';
import type { Capability } from './capabilities.js';
import {
  CAPABILITIES,
  EDITABLE_BUILTIN_ROLES,
  OWNER_ROLE,
  VIEWER_ROLE,
  isCapability,
  isFixedRole,
} from './capabilities.js';
import { resolveCapabilities } from './capability.js';
import { actionNeeds, actionRightsOn, blockedActionsOf, sodConflictsOf, sodMode } from './accessRules.js';
import { AREA_TABLE, ROLE_TEMPLATE_IDS, placeOfAction, readAreas, templateRights } from './areaWords.js';
import type { AreaState } from './areaWords.js';
import { lastRoleChanges, originOf } from './roleAreas.js';
import type { RoleOrigin } from './roleAreas.js';

export interface RoleView {
  id: string;
  name: string;
  /** True for `owner`/`viewer` (the anchors) and for the three editable built-ins. */
  isBuiltin: boolean;
  /** True only for `owner`/`viewer`: the bundle cannot be edited and the role cannot be archived. */
  isFixed: boolean;
  capabilities: readonly Capability[];
  archived: boolean;
  /** How many members currently hold this role, so the Roles tab can warn before an archive. */
  memberCount: number;
  /** The role in the words of `areaWords.ts` (US-A24.29), one entry per area in the table's order. */
  areas: readonly AreaState[];
  /** Blocked actions per area, only while `access.action_rights` is on and the role blocks one there. */
  blockedByArea?: Readonly<Record<string, number>>;
  /** The `access.sod_rules` pairs the role combines, only while `access.sod_mode` is on. */
  conflicts?: readonly string[];
  /** The last change the audit log holds; absent for a role nobody has changed. */
  changedAt?: string;
  changedBy?: string | null;
  /** What it was copied from and the areas that differ from it now (US-A24.28). */
  origin?: RoleOrigin;
}

/** What the table and the log add to a role, read once per answer. */
function roleReader(ctx: WorkspaceContext): (roleId: string, rights: readonly Capability[], copiedFrom?: string | null) => Pick<RoleView, 'areas' | 'blockedByArea' | 'conflicts' | 'changedAt' | 'changedBy' | 'origin'> {
  const changes = lastRoleChanges(ctx);
  const blocksOn = actionRightsOn(ctx);
  const pairsOn = sodMode(ctx) !== 'off';
  return (roleId, rights, copiedFrom = null) => {
    const held = new Set(rights);
    const change = changes.get(roleId);
    const origin = originOf(ctx, copiedFrom, held);
    const blocked: Record<string, number> = {};
    if (blocksOn && !isFixedRole(roleId)) {
      for (const action of blockedActionsOf(ctx, roleId)) {
        const { area } = placeOfAction(actionNeeds(action));
        blocked[area] = (blocked[area] ?? 0) + 1;
      }
    }
    const conflicts = pairsOn ? sodConflictsOf(ctx, roleId, rights) : [];
    return {
      areas: readAreas(held),
      ...(Object.keys(blocked).length > 0 ? { blockedByArea: blocked } : {}),
      ...(conflicts.length > 0 ? { conflicts } : {}),
      ...(change === undefined ? {} : { changedAt: change.at, changedBy: change.actor }),
      ...(origin === undefined ? {} : { origin }),
    };
  };
}

interface RoleDefRow {
  id: string;
  name: string;
  capabilities_json: string;
  is_builtin: number;
  archived: number;
  copied_from: string | null;
}

/**
 * Write the three editable built-ins into `role_def` if this workspace has none yet.
 *
 * Idempotent by construction (`INSERT ... WHERE NOT EXISTS` per row), so it is safe to call on
 * every read path, and it never overwrites a bundle a workspace has already tuned.
 */
export function seedBuiltinRoles(ctx: WorkspaceContext): void {
  // Written by `accessWrite.ts` (`system.seed_roles`): the code defaults, never a change of meaning.
  const seeded = applyAccessChange(ctx, { kind: 'system.seed_roles' });
  if (!seeded.ok) throw new Error(`seedBuiltinRoles: ${seeded.error}`);
}

function memberCounts(ctx: WorkspaceContext): Map<string, number> {
  const rows = ctx.store.db
    .prepare('SELECT role, COUNT(*) AS n FROM workspace_member WHERE workspace_id = ? GROUP BY role')
    .all(ctx.workspaceId) as { role: string; n: number }[];
  return new Map(rows.map((r) => [r.role, r.n]));
}

/**
 * The two anchors as views, RESOLVED rather than restated.
 *
 * Both bundles come from `resolveCapabilities`, which is the same function `whoami` answers from and
 * which short-circuits `owner` and `viewer` on the same two constants `capabilityFor` does, before
 * any `role_def` query. So the anchor rows are as unshadowable here as they are there, and the
 * advertisement cannot drift from the grant without the constant itself moving.
 *
 * IT USED TO BE A HAND-WRITTEN PAIR OF LITERALS, and that is the defect this shape exists to make
 * unrepresentable. `owner` was spelled `CAPABILITY_IDS` and `viewer` was spelled `[]`, which was
 * true only while a viewer held nothing. D50 gated reads and moved `viewer` to the five read domains
 * in `capabilities.ts`; the literal here did not move with it, because nothing made it. The Roles tab
 * then rendered "Keine Rechte" for a role that could read the whole ledger, all master data, all
 * sales and all VAT. That direction is the dangerous one: D50 accepts seating the MCP agent as an
 * owner precisely because an operator can SEE the grant on this screen and narrow it, so a screen
 * that under-reports access removes the mitigation the decision was bought with.
 */
function anchorViews(ctx: WorkspaceContext, counts: Map<string, number>, readRole: ReturnType<typeof roleReader>): RoleView[] {
  return [OWNER_ROLE, VIEWER_ROLE].map((roleId) => {
    const capabilities = resolveCapabilities(ctx.store, ctx.workspaceId, roleId);
    return {
      id: roleId,
      name: roleId,
      isBuiltin: true,
      isFixed: true,
      capabilities,
      archived: false,
      memberCount: counts.get(roleId) ?? 0,
      ...readRole(roleId, capabilities),
    };
  });
}

/**
 * Every role this workspace can assign: the two anchors, the three editable built-ins, and every
 * custom role, each with its RESOLVED bundle and its member count.
 *
 * The capability registry rides along in the same answer, because the Roles tab cannot render a
 * checkbox grid without it and a second endpoint for a constant would be a second thing to keep in
 * step with `capabilities.ts`.
 *
 * IT DOES NOT SEED, and that was a defect the conformance gate caught rather than a design choice
 * defended after the fact. The first draft called `seedBuiltinRoles` here, on the reasoning that a
 * read is a good moment to materialise a default. It is not: `list_roles` advertises
 * `readOnlyHint`, the standing read rule snapshots the whole database around every read verb, and
 * it went red naming this one. A read that writes is a lie to every caller that trusted the hint,
 * and the hint is the load-bearing half of the MCP contract. Only `defineRole` seeds now, because
 * only `defineRole` needs a row to UPDATE; an unseeded built-in resolves through
 * `BUILTIN_ROLE_DEFAULTS` and reads identically either way.
 */
export function listRoles(ctx: WorkspaceContext): Result {
  const counts = memberCounts(ctx);
  const readRole = roleReader(ctx);
  const rows = ctx.store.db
    .prepare(
      'SELECT id, name, capabilities_json, is_builtin, archived, copied_from FROM role_def WHERE workspace_id = ? ORDER BY is_builtin DESC, name',
    )
    .all(ctx.workspaceId) as RoleDefRow[];

  // RESOLVED, not read straight off the row. For an ordinary role the two are the same string, but
  // `resolveCapabilities` is the function that decides what the role actually GRANTS, so routing the
  // advertisement through it means the screen keeps following enforcement even where the row and the
  // resolver would disagree: an anchor id that reached `role_def` past `defineRole`'s `builtin_fixed`
  // (a migration, a hand-edited SQLite file) is still short-circuited to its constant here, exactly
  // as `capabilityFor` short-circuits it, instead of advertising a bundle nothing will honour.
  const stored: RoleView[] = rows.map((row) => {
    const capabilities = resolveCapabilities(ctx.store, ctx.workspaceId, row.id);
    return {
      id: row.id,
      name: row.name,
      isBuiltin: row.is_builtin === 1,
      isFixed: false,
      capabilities,
      archived: row.archived === 1,
      memberCount: counts.get(row.id) ?? 0,
      ...readRole(row.id, capabilities, row.copied_from),
    };
  });

  // The editable built-ins this workspace has never tuned: present in the answer at their shipped
  // defaults, so the Roles tab shows five roles in a fresh workspace exactly as it does in a
  // reshaped one, with no row having had to exist for it.
  const storedIds = new Set(stored.map((r) => r.id));
  const unseeded: RoleView[] = EDITABLE_BUILTIN_ROLES.filter((id) => !storedIds.has(id)).map((id) => {
    const capabilities = resolveCapabilities(ctx.store, ctx.workspaceId, id);
    return {
      id,
      name: id,
      isBuiltin: true,
      isFixed: false,
      capabilities,
      archived: false,
      memberCount: counts.get(id) ?? 0,
      ...readRole(id, capabilities),
    };
  });

  return ok({
    roles: [...anchorViews(ctx, counts, readRole), ...unseeded, ...stored],
    registry: CAPABILITIES.map((c) => ({ id: c.id, group: c.group })),
    // US-A24.29: the table area -> word -> rights, once per answer. Nobody else holds a copy.
    areas: AREA_TABLE,
    templates: ROLE_TEMPLATE_IDS.map((id) => ({ id, capabilities: templateRights(id) })),
  });
}

export interface DefineRoleInput {
  roleId?: string;
  name?: string;
  capabilities?: unknown;
  idempotencyKey?: string;
}

interface Definition {
  readonly roleId: string | undefined;
  /** US-A24.29: a rename names no rights, so it cannot carry an older set over a change made in between. */
  readonly renames: boolean;
  readonly capabilities: Capability[];
}

/** What a `define_role` call asks for, or why its input asks for nothing. */
function definitionOf(input: DefineRoleInput): Definition | Err {
  const guard =
    // D156 critic F1: the schema requires the key, so the engine does too.
    optionalId(input.roleId, 'roleId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const roleId = input.roleId;
  if (isFixedRole(roleId)) return err('builtin_fixed', { roleId });
  const renames = roleId !== undefined && input.capabilities === undefined;
  if (!renames && !Array.isArray(input.capabilities)) return err('invalid_input', { field: 'capabilities' });
  const asked = (input.capabilities ?? []) as readonly unknown[];
  const unknown = asked.find((c) => !isCapability(c));
  if (unknown !== undefined) return err('unknown_capability', { capability: unknown });
  const nameGuard = roleId !== undefined ? optionalId(input.name, 'name') : requireString(input.name, 'name');
  if (nameGuard) return nameGuard;
  // De-duplicated so a bundle is a SET, which is what "recombine the registry" means, and so two
  // spellings of the same grant cannot make a stored bundle disagree with itself.
  return { roleId, renames, capabilities: [...new Set(asked as Capability[])] };
}

/** What a definition would be refused for on its input, before an agent's Vorschlag is drafted. */
export function prevalidateDefineRole(ctx: WorkspaceContext, input: DefineRoleInput): Err | undefined {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;
  const asks = definitionOf(input);
  if ('ok' in asks) return asks;
  // An archived role is still renamed by the call itself, so it is no reason to refuse the draft.
  const known = asks.roleId === undefined || isAssignableRole(ctx, asks.roleId) || ctx.store.db.prepare('SELECT 1 FROM role_def WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, asks.roleId) !== undefined;
  return known ? undefined : err('role_not_found', { roleId: asks.roleId });
}

/**
 * Create a custom role, or overwrite an editable built-in's bundle.
 *
 * REJECTIONS, and what each one protects:
 *   `permission_denied`    the caller lacks `manage_members`.
 *   `builtin_fixed`        the target is `owner` or `viewer`. The two anchors, by name as well as
 *                          by the short-circuit in `capability.ts`, so the operator is told rather
 *                          than silently ignored.
 *   `unknown_capability`   a name outside the registry. This is what makes "a role can only ever
 *                          recombine capabilities that already gate a real write verb" structural:
 *                          there is no input that mints a new one, so there is no input that mints
 *                          a bypass. The offending name rides in the rejection.
 *   `invalid_input`        a missing name on a create, or a capabilities value that is not an array.
 */
export function defineRole(ctx: WorkspaceContext, input: DefineRoleInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;

  const asks = definitionOf(input);
  if ('ok' in asks) return asks;
  const { roleId, renames, capabilities } = asks;
  const isUpdate = roleId !== undefined;

  // Person only, her own role, the ceiling (effective rights: capabilities AND the role's stored blocks), the owner's
  // bound on the role and the segregation pairs are judged by `applyAccessChange` (`role.define`).

  const key = input.idempotencyKey;
  const hasKey = typeof key === 'string' && key.length > 0;
  if (hasKey) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'define_role');
    if (replayed !== undefined) return replayed;
  }

  seedBuiltinRoles(ctx);

  const run = (): Result => {
    if (isUpdate) {
      const existing = ctx.store.db
        .prepare('SELECT name FROM role_def WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, roleId) as { name: string } | undefined;
      if (existing === undefined) return err('role_not_found', { roleId });
      return applyAccessChange(ctx, { kind: 'role.define', roleId: roleId as string, name: (input.name as string | undefined) ?? existing.name, capabilities: renames ? resolveCapabilities(ctx.store, ctx.workspaceId, roleId as string) : capabilities });
    }
    return applyAccessChange(ctx, { kind: 'role.define', name: input.name as string, capabilities });
  };

  return hasKey
    ? ctx.store.rememberIdempotent(ctx.workspaceId, key as string, 'define_role', run)
    : run();
}

export interface ArchiveRoleInput {
  roleId?: string;
  idempotencyKey?: string;
}

/**
 * Soft-flag a custom role. Never a delete, and never a built-in.
 *
 * `role_in_use` fires while any member still holds the role, because archiving out from under a
 * live grant would leave that member resolving against a row `listRoles` no longer offers, and the
 * historical `created_by` stamps made under the role would stop resolving to a name.
 */
export function archiveRole(ctx: WorkspaceContext, input: ArchiveRoleInput): Result {
  const allowed = ctx.capabilities.assert('manage_members');
  if (!allowed.ok) return allowed;

  const guard = requireString(input.roleId, 'roleId') ?? optionalId(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const roleId = input.roleId as string;

  // Both the anchors and the three editable built-ins: a built-in is part of the shipped vocabulary
  // every spec's back-reference table names, so archiving one would silently retire a role other
  // capabilities still describe.
  if (isFixedRole(roleId) || EDITABLE_BUILTIN_ROLES.includes(roleId)) {
    return err('builtin_fixed', { roleId });
  }

  const key = input.idempotencyKey;
  const hasKey = typeof key === 'string' && key.length > 0;
  if (hasKey) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'archive_role');
    if (replayed !== undefined) return replayed;
  }

  const row = ctx.store.db
    .prepare('SELECT archived FROM role_def WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, roleId) as { archived: number } | undefined;
  if (row === undefined) return err('role_not_found', { roleId });

  const held = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM workspace_member WHERE workspace_id = ? AND role = ?')
    .get(ctx.workspaceId, roleId) as { n: number };
  if (held.n > 0) return err('role_in_use', { roleId, memberCount: held.n });

  const run = (): Result => applyAccessChange(ctx, { kind: 'role.archive', roleId });

  return hasKey
    ? ctx.store.rememberIdempotent(ctx.workspaceId, key as string, 'archive_role', run)
    : run();
}

/** Is `roleId` assignable in this workspace? Used by `inviteMember` and `setRole`. */
export function isAssignableRole(ctx: WorkspaceContext, roleId: string): boolean {
  if (isFixedRole(roleId) || EDITABLE_BUILTIN_ROLES.includes(roleId)) return true;
  const row = ctx.store.db
    .prepare('SELECT archived FROM role_def WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, roleId) as { archived: number } | undefined;
  return row !== undefined && row.archived === 0;
}

/** The resolved bundle for a role, re-exported so `members.ts` has one import for the answer. */
export function capabilitiesOfRole(ctx: WorkspaceContext, roleId: string): readonly Capability[] {
  return resolveCapabilities(ctx.store, ctx.workspaceId, roleId);
}
