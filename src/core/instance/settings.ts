/**
 * D278.7, M01 US-M01.10: the five instance settings verbs, `instance_settings_list`, `_get`, `_set`, `_reset` and
 * `_history`, the same shape as `settings_*` one level above the workspaces.
 *
 * THE DOOR (`./rights.ts`, door kind `per_key`): a read answers the keys of the areas the caller's rights read (an
 * instance admin reads every one, as before; `instance.admins` names persons, so its area is `roles`), and a write is a
 * full-admin act of a person. A caller with no instance right gets `permission_denied` with `role: null`, a holder
 * short of a right `needs`. A refusal at the door writes nothing.
 *
 * A WRITE runs through `./write.ts`: one transaction, the replay memo, the owed reason, the act, the last-admin rule.
 * A set to the value in force, or a reset of a key with no row, changes nothing and records no change
 * (`changed: false`). `instance.admins` has ONE writer (`applyAdmins`), which the role verbs use too: every line it
 * adds or takes away also writes one row of the role log (US-M01.48).
 */
import type { SqliteStore } from '../store/sqlite-store.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { applyAdmins } from './adminsList.js';
import {
  adminsEntry,
  agentAdminsNever,
  assignmentEntry,
  BUILTIN_ROLE_ID,
  entryMarks,
  Identities,
  namesUnderAnyIdentifier,
  type EntryMarks,
  type MatchBy,
} from './match.js';
import {
  INSTANCE_ADMINS_KEY,
  INSTANCE_AREAS,
  INSTANCE_SETTINGS,
  instanceSettingDef,
  instanceValueProblem,
  invisibleAddress,
  normaliseInstanceValue,
  type InstanceArea,
  type InstanceSettingDef,
  type InstanceSettingSchema,
  type InstanceSettingValue,
  type InstanceText,
} from './registry.js';
import { fullAdminDoor, holds, keyReadDoor, readRight, type InstanceAdminBy, type InstanceCaller, type InstanceInput, type InstanceRights } from './rights.js';
import {
  appendInstanceChange,
  changeKey,
  deleteInstanceRow,
  instanceChanges,
  instanceRow,
  liveAssignments,
  namedAgents,
  storedInstanceValue,
  writeInstanceRow,
  type InstanceChangeRow,
} from './store.js';
import type { InstanceWriter } from './roleLog.js';
import { instanceWrite, reasonOf } from './write.js';

const HISTORY_LIMIT_DEFAULT = 50;
const HISTORY_LIMIT_MAX = 200;

export interface InstanceSettingView {
  key: string;
  /** The area whose read right reads it (US-M01.46). */
  area: InstanceArea;
  value: InstanceSettingValue;
  default: InstanceSettingValue;
  overridden: boolean;
  schema: InstanceSettingSchema;
  story: string;
  label: InstanceText;
  description: InstanceText;
  /** Always true: an instance key is a person's act (D278.7). */
  humanOnly: true;
  updatedAt: string | null;
  updatedBy: string | null;
  /** A stored row that no longer fits the schema is ignored and the default applies (as `settings_*`). */
  stale: boolean;
  /**
   * `instance.admins` only: each entry as the instance reads it now. `kind` is the identity holding the address
   * (`human`, `agent`, or null while nobody has redeemed an invite for it). `void: 'agent_seat'` marks an entry
   * that names nobody: an address that became an agent identity after a person named it as a person (critic M2).
   * `void: 'person_seat'` is the mirror: a person identity holding an address a person named as an agent (M-A).
   * An agent entry a person named as one is valid (D304 point 3) and reads only, never writes; while
   * `instance.agent_admins` is `never` it is `dormant`. After the list's own lines come the dated entries of the
   * built-in role, which live in the role table: `home: 'assignment'` with their id and `until`, read-only here.
   */
  entries?: InstanceAdminEntry[];
}

export type InstanceAdminEntry = EntryMarks & {
  /** The address; null only for a table entry by another identifier whose identity has none. */
  email: string | null;
  /** The identity holding the entry now: `human`, `agent`, or null while nobody does. */
  kind: 'human' | 'agent' | null;
  home?: 'assignment';
  id?: string;
  by?: MatchBy;
  value?: string;
  until?: string | null;
};

export interface InstanceChangeView {
  id: string;
  key: string;
  kind: 'set' | 'reset';
  oldValue: InstanceSettingValue | null;
  newValue: InstanceSettingValue | null;
  actor: string;
  /** `instance_role`: the writer held instance roles, and the built-in one was not among them (US-M01.46). */
  adminBy: InstanceAdminBy;
  /** The instance roles the writer held; empty for the file holder and on a row from before the roles. */
  roles: string[];
  reason: string | null;
  /** `instance.admins` only: the entries that were agent identities, named by the person who wrote (D304 point 3). */
  namedAgents: string[];
  at: string;
}

function viewOf(store: SqliteStore, def: InstanceSettingDef): InstanceSettingView {
  const row = instanceRow(store, def.key);
  const stored = storedInstanceValue(def, row);
  return {
    key: def.key,
    area: def.area,
    value: stored ?? def.default,
    default: def.default,
    overridden: stored !== undefined,
    schema: def.schema,
    story: def.story,
    label: def.label,
    description: def.description,
    humanOnly: true,
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by ?? null,
    stale: row !== undefined && stored === undefined,
    ...(def.key === INSTANCE_ADMINS_KEY ? { entries: adminEntries(store, stored ?? def.default) } : {}),
  };
}

/** The entries of the built-in role as this key shows them: the list's lines, then the table's rows of it. */
function adminEntries(store: SqliteStore, value: InstanceSettingValue): InstanceAdminEntry[] {
  if (!Array.isArray(value)) return [];
  const agents = namedAgents(store, INSTANCE_ADMINS_KEY);
  const identities = new Identities(store);
  const never = agentAdminsNever(store);
  const held = (by: MatchBy, v: string): { holders: ReturnType<Identities['holders']>; kind: 'human' | 'agent' | null } => {
    const holders = identities.holders(by, v);
    const k = holders[0]?.kind;
    return { holders, kind: k === 'human' || k === 'agent' ? k : null };
  };
  const lines = value.map((email: string): InstanceAdminEntry => {
    const { holders, kind } = held('email', email);
    return { email, kind, ...entryMarks(adminsEntry(email, agents), holders, never) };
  });
  const dated = liveAssignments(store)
    .map(assignmentEntry)
    .filter((e) => e.roleId === BUILTIN_ROLE_ID)
    .map((e): InstanceAdminEntry => {
      const { holders, kind } = held(e.by, e.value);
      const email = e.by === 'email' ? e.value : (holders[0]?.email ?? null);
      return { email, kind, home: 'assignment', id: e.id, by: e.by, value: e.value, until: e.until, ...entryMarks(e, holders, never) };
    });
  return [...lines, ...dated];
}

function parseJson(text: string | null): InstanceSettingValue | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as InstanceSettingValue;
  } catch {
    return null;
  }
}

function changeView(row: InstanceChangeRow): InstanceChangeView {
  const roles = stringList(row.roles_json);
  return {
    id: row.id,
    key: row.key,
    kind: row.kind,
    oldValue: parseJson(row.old_value_json),
    newValue: parseJson(row.new_value_json),
    actor: row.actor,
    adminBy: row.admin_by === 'instance_admins' && roles.length > 0 && !roles.includes(BUILTIN_ROLE_ID) ? 'instance_role' : row.admin_by,
    roles,
    reason: row.reason,
    namedAgents: stringList(row.agents_json),
    at: row.at,
  };
}

function stringList(text: string | null): string[] {
  const v = parseJson(text);
  return Array.isArray(v) ? v.filter((e): e is string => typeof e === 'string') : [];
}

// --- reads ---------------------------------------------------------------------------------------------

const readsKey = (rights: InstanceRights, area: InstanceArea): boolean => holds(rights, readRight(area));

export function instanceSettingsList(c: InstanceCaller): Result<{ settings: InstanceSettingView[]; viewer: { adminBy: InstanceAdminBy } }> {
  const door = keyReadDoor(c, {});
  if ('refusal' in door) return door.refusal;
  return ok({ settings: INSTANCE_SETTINGS.filter((d) => readsKey(door.rights, d.area)).map((d) => viewOf(c.store, d)), viewer: { adminBy: door.rights.adminBy as InstanceAdminBy } });
}

export function instanceSettingsGet(c: InstanceCaller, input: InstanceInput): Result<{ setting: InstanceSettingView }> {
  const door = keyReadDoor(c, input);
  if ('refusal' in door) return door.refusal;
  const def = keyDef(input);
  if ('refusal' in def) return def.refusal;
  return ok({ setting: viewOf(c.store, def.def) });
}

export function instanceSettingsHistory(c: InstanceCaller, input: InstanceInput): Result<{ changes: InstanceChangeView[]; nextBefore: string | null }> {
  const door = keyReadDoor(c, input);
  if ('refusal' in door) return door.refusal;
  // Whoever reads every area reads the whole log, a key this TILL no longer knows included; anybody else reads the
  // rows of the keys of its areas, and nothing says that others exist.
  const all = INSTANCE_AREAS.every((area) => readsKey(door.rights, area));
  const reads = (k: string | undefined): boolean => {
    const def = k === undefined ? undefined : instanceSettingDef(k);
    return k !== undefined && (all || (def !== undefined && readsKey(door.rights, def.area)));
  };
  let keys: string[] | undefined = all ? undefined : INSTANCE_SETTINGS.filter((d) => readsKey(door.rights, d.area)).map((d) => d.key);
  if (input.key !== undefined) {
    const def = keyDef(input);
    if ('refusal' in def) return def.refusal;
    keys = [def.def.key];
  }
  const limit = input.limit === undefined ? HISTORY_LIMIT_DEFAULT : input.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT_MAX) return err('invalid_input', { field: 'limit' });
  const before = input.before;
  if (before !== undefined && (typeof before !== 'string' || !reads(changeKey(c.store, before)))) return err('invalid_input', { field: 'before' });
  const rows = instanceChanges(c.store, { ...(keys !== undefined ? { keys } : {}), ...(before !== undefined ? { before } : {}), limit });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return ok({ changes: page.map(changeView), nextBefore: rows.length > limit && last !== undefined ? last.id : null });
}

// --- writes --------------------------------------------------------------------------------------------

export type InstanceSetOk = {
  key: string;
  value: InstanceSettingValue;
  previousValue: InstanceSettingValue;
  overridden: boolean;
  changed: boolean;
  changeId: string | null;
  /** The entries this write closed because it removed the admin who gave them (`instance.unassign_given = close`). */
  closedGiven?: string[];
};

function keyDef(input: InstanceInput): { def: InstanceSettingDef } | { refusal: Err } {
  const key = input.key;
  if (typeof key !== 'string' || key.length === 0) return { refusal: err('invalid_input', { field: 'key' }) };
  const def = instanceSettingDef(key);
  return def === undefined ? { refusal: err('unknown_setting', { key, level: 'instance' }) } : { def };
}

/**
 * The entries of a list value that are AGENTS as this write names them (D304 point 3), in list order. An address the
 * log names as an agent stays one across every save while it stays on the list, whoever holds it now (critic M-A; M01
 * r6 L1): a person who wants it as a person takes it off the list and names it again. `infer` (the settings route,
 * where the person writes the whole list) also names every address an agent identity holds; a role verb names only its
 * own entry, so it never turns another, void entry into a named agent.
 */
function agentsOf(store: SqliteStore, value: readonly string[], infer: boolean): string[] {
  const before = namedAgents(store, INSTANCE_ADMINS_KEY);
  const identities = infer ? new Identities(store) : undefined;
  return value.filter((email) => before.includes(email) || identities?.holders('email', email).some((u) => u.kind === 'agent') === true);
}

/** The person-level rules of a new `instance.admins` value beyond its schema (the last-admin rule is `write.ts`'s). */
function adminsProblem(c: InstanceCaller, w: InstanceWriter, before: readonly string[], next: readonly string[], agents: readonly string[]): Err | null {
  // US-M01.52 (lanes I66, I70): under `never` no save names an agent it did not name before, a void `agent_seat`
  // entry this save would name included; it answers which line to take off.
  if (agentAdminsNever(c.store)) {
    const named = namedAgents(c.store, INSTANCE_ADMINS_KEY);
    const index = next.findIndex((email) => agents.includes(email) && !named.includes(email));
    if (index !== -1) return err('invalid_setting_value', { key: INSTANCE_ADMINS_KEY, reason: 'agent_admins_never', index });
  }
  // US-M01.50: nobody writes an entry naming itself; a line already on the list is not written.
  const self = w.user;
  if (self !== undefined && next.some((email) => !before.includes(email) && namesUnderAnyIdentifier(email, self))) return err('self_bound', { level: 'instance' });
  return null;
}

function sameValue(a: InstanceSettingValue, b: InstanceSettingValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function instanceSettingsSet(c: InstanceCaller, input: InstanceInput): Result<InstanceSetOk> {
  return instanceWrite(c, 'instance_settings_set', input, fullAdminDoor, (w) => {
    const found = keyDef(input);
    if ('refusal' in found) return found.refusal;
    const def = found.def;
    if (!('value' in input) || input.value === undefined) return err('invalid_input', { field: 'value' });
    const reason = reasonOf(input);
    if ('refusal' in reason) return reason.refusal;
    const unseen = invisibleAddress(def.schema, input.value);
    if (unseen !== null) return err('invalid_setting_value', { key: def.key, reason: 'invisible_character', index: unseen });
    const value = normaliseInstanceValue(def.schema, input.value);
    const problem = instanceValueProblem(def.schema, value);
    if (problem !== null) return err('invalid_setting_value', { key: def.key, ...problem });
    const next = value as InstanceSettingValue;
    const row = instanceRow(c.store, def.key);
    const stored = storedInstanceValue(def, row);
    const previous = stored ?? def.default;
    const answer = (changeId: string | null): Result<InstanceSetOk> =>
      ok({ key: def.key, value: next, previousValue: previous, overridden: true, changed: changeId !== null, changeId });
    const at = c.clock.now();
    if (def.key === INSTANCE_ADMINS_KEY) {
      const list = next as readonly string[];
      const agents = agentsOf(c.store, list, true);
      const rule = adminsProblem(c, w, previous as readonly string[], list, agents);
      if (rule !== null) return rule;
      // The same value with the same agents named records nothing; the same list saved again by a person who now names
      // an address that became an agent identity is a change (the person names it as an agent, D304 point 3).
      if (stored !== undefined && sameValue(stored, next) && sameValue(namedAgents(c.store, def.key), agents)) return answer(null);
      return answer(applyAdmins(c, w, { next: list, agents, reason: reason.reason, at }));
    }
    if (stored !== undefined && sameValue(stored, next)) return answer(null);
    const changeId = c.ids.next('ichg');
    writeInstanceRow(c.store, def.key, JSON.stringify(next), at, c.actor);
    appendInstanceChange(c.store, {
      id: changeId,
      key: def.key,
      kind: 'set',
      old_value_json: row?.value_json ?? null,
      new_value_json: JSON.stringify(next),
      actor: c.actor,
      admin_by: w.settingAdminBy,
      reason: reason.reason,
      agents_json: null,
      at,
      roles_json: w.rolesJson,
    });
    return answer(changeId);
  });
}

export function instanceSettingsReset(c: InstanceCaller, input: InstanceInput): Result<InstanceSetOk> {
  return instanceWrite(c, 'instance_settings_reset', input, fullAdminDoor, (w) => {
    const found = keyDef(input);
    if ('refusal' in found) return found.refusal;
    const def = found.def;
    const reason = reasonOf(input);
    if ('refusal' in reason) return reason.refusal;
    const row = instanceRow(c.store, def.key);
    const stored = storedInstanceValue(def, row);
    if (row === undefined) {
      return ok({ key: def.key, value: def.default, previousValue: def.default, overridden: false, changed: false, changeId: null });
    }
    const at = c.clock.now();
    const answer = (changeId: string): Result<InstanceSetOk> =>
      ok({ key: def.key, value: def.default, previousValue: stored ?? def.default, overridden: false, changed: true, changeId });
    if (def.key === INSTANCE_ADMINS_KEY) return answer(applyAdmins(c, w, { next: null, agents: [], reason: reason.reason, at }));
    const changeId = c.ids.next('ichg');
    deleteInstanceRow(c.store, def.key);
    appendInstanceChange(c.store, {
      id: changeId,
      key: def.key,
      kind: 'reset',
      old_value_json: row.value_json,
      new_value_json: null,
      actor: c.actor,
      admin_by: w.settingAdminBy,
      reason: reason.reason,
      agents_json: null,
      at,
      roles_json: w.rolesJson,
    });
    return answer(changeId);
  });
}
