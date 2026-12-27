/**
 * M01 US-M01.47 and .48: THE INSTANCE ROLES. Define, reshape, retire, assign, unassign, and the three reads.
 *
 * Every write is a full admin's (`./rights.ts`), a person's, keyed, and runs through `./write.ts`; the one exception is
 * taking away an entry that names the caller itself. No caller writes an entry naming itself any other way, under any
 * identifier and whatever its marks (`self_bound`), and nobody adds a right to a role it holds: so no act of a person
 * outlives that person's own removal, and a dated holder can neither lengthen, restate, move nor copy its entry.
 *
 * THE BUILT-IN ROLE HAS TWO HOMES (US-M01.46): an open-ended e-mail entry is a line of `instance.admins`, written only
 * by its own writer (`applyAdmins`); every other entry is a row of the assignment table. An entry that gains or loses
 * its `until` moves between them inside one transaction, as one change of the role log, so it is never live twice.
 *
 * AN ADDRESS FOUND IN BOTH (critic L1: a TILL from before the roles put a dated holder on the list) reads as the
 * stronger of the two and is listed as both. An assign says what the entry IS, so it settles it: exactly the one entry
 * asked for stands afterwards, dated or open-ended, and each entry it ends is in the log. An unassign takes the one
 * entry its id names; the other stays until its own id is named.
 */
import { normalizeText } from '../text/normalize.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isCalendarDate } from './dates.js';
import { membershipLapsed } from '../access/capability.js';
import {
  ADMINS_ENTRY_PREFIX,
  adminEmails,
  adminsEntry,
  adminsGivenBy,
  agentAdminsNever,
  assignmentEntry,
  entryMarks,
  entryNames,
  everListed,
  Identities,
  isGrantorStanding,
  isServedIdentity,
  liveEntries,
  namesUnderAnyIdentifier,
  normaliseIdentifier,
  type EntryKind,
  type EntryMarks,
  type InstanceEntry,
  type MatchBy,
} from './match.js';
import { INSTANCE_ADMINS_KEY, INSTANCE_SETTINGS, instanceSettingDef, instanceValueProblem, isEmailAddress, type InstanceSettingDef } from './registry.js';
import {
  areaOfRight,
  BUILTIN_ROLE,
  entryById,
  expandRights,
  fullAdminDoor,
  INSTANCE_RIGHTS,
  INSTANCE_VIEWS,
  isInstanceRight,
  normaliseEntryId,
  readDoor,
  roleDef,
  roleDefOf,
  unassignDoor,
  type InstanceAdminBy,
  type InstanceCaller,
  type InstanceInput,
  type InstanceRight,
  type InstanceView,
  type RoleDef,
} from './rights.js';
import { assignmentRow, closeAssignment, insertAssignment, liveAssignments, namedAgents, putRole, retireRole, roleChangeExists, roleChanges, roleRows, type RoleChangeRow } from './store.js';
import { applyAdmins } from './adminsList.js';
import { entrySnapshot, logRoleChange, type InstanceWriter } from './roleLog.js';
import { hasInvisible, misreadsAsName, visibleText } from './text.js';
import { instanceWrite, reasonOf } from './write.js';

/** The longest name of an instance role. */
export const ROLE_NAME_MAX_LENGTH = 80;
const HISTORY_LIMIT_DEFAULT = 50;
const HISTORY_LIMIT_MAX = 200;
/** What a `last_instance_admin` refusal of a role verb names. */
const LAST_ADMIN = { level: 'instance' };

const selfBound = (): Err => err('self_bound', { level: 'instance' });
const roleNotFound = (roleId: unknown): Err => err('role_not_found', { level: 'instance', roleId });

// --- the views -------------------------------------------------------------------------------------------------------

export type InstanceEntryView = EntryMarks & {
  id: string;
  /** `admins`: a line of `instance.admins`. `assignment`: a row of the role table. */
  home: 'admins' | 'assignment';
  roleId: string;
  by: MatchBy;
  value: string;
  /** The kind of identity the person who gave it meant. */
  kind: EntryKind;
  until: string | null;
  /** The served identity it resolves to now, or null while nobody bound holds it. */
  identity: { userId: string; displayName: string | null } | null;
  /** `member:<user id>` of the person who gave it, `file_holder`, or null for a line nobody recorded. */
  assignedBy: string | null;
  assignedAt: string | null;
  /** The person who gave it is no full admin any more (US-M01.48). */
  grantorGone?: true;
};

export type InstanceRoleView = {
  roleId: string;
  name: string;
  builtin: boolean;
  rights: InstanceRight[];
  /** null: no list, so every panel its rights read shows. */
  views: InstanceView[] | null;
  retired: boolean;
  /** Live entries, whatever their marks: what a retire is refused for. */
  holders: number;
  entries: InstanceEntryView[];
};

function entryViews(c: InstanceCaller): InstanceEntryView[] {
  const entries = liveEntries(c.store);
  const identities = new Identities(c.store);
  const never = agentAdminsNever(c.store);
  const listed = adminsGivenBy(c.store);
  const rows = new Map(liveAssignments(c.store).map((a) => [a.id, { by: a.assigned_by, at: a.assigned_at }]));
  return entries.map((e) => {
    const holders = identities.holders(e.by, e.value);
    const bound = holders.find(isServedIdentity);
    const given = e.home === 'admins' ? listed.get(e.value) : rows.get(e.id);
    return {
      id: e.id,
      home: e.home,
      roleId: e.roleId,
      by: e.by,
      value: e.value,
      kind: e.kind,
      until: e.until,
      identity: bound === undefined ? null : { userId: bound.id, displayName: bound.display_name },
      assignedBy: given?.by ?? null,
      assignedAt: given?.at ?? null,
      ...entryMarks(e, holders, never),
      ...(isGrantorStanding(given?.by ?? null, entries, identities) ? {} : { grantorGone: true as const }),
    };
  });
}

function roleView(role: RoleDef, entries: readonly InstanceEntryView[], assignedBy?: string): InstanceRoleView {
  const mine = entries.filter((e) => e.roleId === role.id);
  return {
    roleId: role.id,
    name: role.name,
    builtin: role.builtin,
    rights: [...role.rights],
    views: role.views === null ? null : [...role.views],
    retired: role.retiredAt !== null,
    holders: mine.length,
    entries: assignedBy === undefined ? mine : mine.filter((e) => e.assignedBy === assignedBy),
  };
}

export type InstanceRoleChangeView = {
  id: string;
  kind: RoleChangeRow['kind'];
  roleId: string;
  before: unknown;
  after: unknown;
  actor: string;
  adminBy: InstanceAdminBy;
  roles: string[];
  reason: string | null;
  at: string;
};

function parsed(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function changeView(row: RoleChangeRow): InstanceRoleChangeView {
  const roles = parsed(row.roles_json);
  return {
    id: row.id,
    kind: row.kind,
    roleId: row.role_id,
    before: parsed(row.before_json),
    after: parsed(row.after_json),
    actor: row.actor,
    adminBy: row.admin_by,
    roles: Array.isArray(roles) ? roles.filter((r): r is string => typeof r === 'string') : [],
    reason: row.reason,
    at: row.at,
  };
}

// --- reads (area roles) ----------------------------------------------------------------------------------------------

export function instanceRoleList(c: InstanceCaller, input: InstanceInput): Result<{ roles: InstanceRoleView[] }> {
  const door = readDoor(c, 'roles');
  if ('refusal' in door) return door.refusal;
  const filter = input.assignedBy;
  if (filter !== undefined && (typeof filter !== 'string' || filter.length === 0)) return err('invalid_input', { field: 'assignedBy' });
  const entries = entryViews(c);
  return ok({ roles: [BUILTIN_ROLE, ...roleRows(c.store).map(roleDefOf)].map((r) => roleView(r, entries, filter)) });
}

export function instanceRoleGet(c: InstanceCaller, input: InstanceInput): Result<{ role: InstanceRoleView }> {
  const door = readDoor(c, 'roles');
  if ('refusal' in door) return door.refusal;
  const role = namedRole(c, input);
  if ('refusal' in role) return role.refusal;
  return ok({ role: roleView(role.role, entryViews(c)) });
}

export function instanceRoleHistory(c: InstanceCaller, input: InstanceInput): Result<{ changes: InstanceRoleChangeView[]; nextBefore: string | null }> {
  const door = readDoor(c, 'roles');
  if ('refusal' in door) return door.refusal;
  let roleId: string | undefined;
  if (input.roleId !== undefined) {
    const role = namedRole(c, input);
    if ('refusal' in role) return role.refusal;
    roleId = role.role.id;
  }
  const limit = input.limit === undefined ? HISTORY_LIMIT_DEFAULT : input.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMIT_MAX) return err('invalid_input', { field: 'limit' });
  const before = input.before;
  if (before !== undefined && (typeof before !== 'string' || !roleChangeExists(c.store, before))) return err('invalid_input', { field: 'before' });
  const rows = roleChanges(c.store, { ...(roleId !== undefined ? { roleId } : {}), ...(before !== undefined ? { before } : {}), limit });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return ok({ changes: page.map(changeView), nextBefore: rows.length > limit && last !== undefined ? last.id : null });
}

/** The role `input.roleId` names, retired or not, or the refusal. */
function namedRole(c: InstanceCaller, input: InstanceInput): { role: RoleDef } | { refusal: Err } {
  const id = input.roleId;
  if (typeof id !== 'string' || id.length === 0) return { refusal: err('invalid_input', { field: 'roleId' }) };
  const role = roleDef(c.store, id);
  return role === undefined ? { refusal: roleNotFound(id) } : { role };
}

// --- define and retire (US-M01.47) -----------------------------------------------------------------------------------

export type InstanceRoleOk = {
  roleId: string;
  name: string;
  rights: InstanceRight[];
  views: InstanceView[] | null;
  retired: boolean;
  changed: boolean;
  changeId: string | null;
  closedGiven?: string[];
};

const roleSnapshot = (r: RoleDef): object => ({ name: r.name, rights: r.rights, views: r.views, retired: r.retiredAt !== null });

const roleAnswer = (r: RoleDef, changeId: string | null): Result<InstanceRoleOk> =>
  ok({ roleId: r.id, name: r.name, rights: [...r.rights], views: r.views === null ? null : [...r.views], retired: r.retiredAt !== null, changed: changeId !== null, changeId });

/** Does any key let a manage right of this area write something? None does while the delegable list is empty (I62). */
function manageReachesSomething(right: InstanceRight): boolean {
  return INSTANCE_SETTINGS.some((d) => d.area === areaOfRight(right) && d.delegable === true);
}

function rightsInput(v: unknown): { rights: InstanceRight[] } | { refusal: Err } {
  if (!Array.isArray(v) || v.length === 0 || v.some((r) => typeof r !== 'string')) return { refusal: err('invalid_input', { field: 'rights' }) };
  for (const right of v as string[]) {
    if (!isInstanceRight(right)) return { refusal: err('unknown_capability', { level: 'instance', right }) };
    if (right.endsWith('_manage') && !manageReachesSomething(right)) {
      return { refusal: err('unknown_capability', { level: 'instance', right, reason: 'not_delegable_yet' }) };
    }
  }
  return { rights: INSTANCE_RIGHTS.filter((r) => v.includes(r)) };
}

function viewsInput(v: unknown): { views: InstanceView[] | null } | { refusal: Err } {
  if (v === undefined || v === null) return { views: null };
  if (!Array.isArray(v) || v.some((p) => !(INSTANCE_VIEWS as readonly unknown[]).includes(p))) return { refusal: err('invalid_input', { field: 'views', allowed: [...INSTANCE_VIEWS] }) };
  return { views: INSTANCE_VIEWS.filter((p) => v.includes(p)) };
}

/** Two names a person cannot tell apart are one name: case, composition and characters nobody sees do not count. */
const nameKey = (name: string): string => normalizeText(visibleText(name), 'NFC').toLowerCase();

const sameList = (a: readonly string[] | null, b: readonly string[] | null): boolean => JSON.stringify(a) === JSON.stringify(b);

export function instanceRoleDefine(c: InstanceCaller, input: InstanceInput): Result<InstanceRoleOk> {
  return instanceWrite(c, 'instance_role_define', input, fullAdminDoor, (w) => {
    let current: RoleDef | undefined;
    if (input.roleId !== undefined && input.roleId !== null) {
      const named = namedRole(c, input);
      if ('refusal' in named) return named.refusal;
      if (named.role.builtin) return err('builtin_fixed', { level: 'instance', roleId: named.role.id });
      current = named.role;
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (visibleText(name).length === 0 || name.length > ROLE_NAME_MAX_LENGTH) return err('invalid_input', { field: 'name' });
    if (misreadsAsName(name)) return err('invalid_input', { field: 'name', reason: 'invisible_character' });
    const rights = rightsInput(input.rights);
    if ('refusal' in rights) return rights.refusal;
    const views = viewsInput(input.views);
    if ('refusal' in views) return views.refusal;
    const reason = reasonOf(input);
    if ('refusal' in reason) return reason.refusal;
    const others = [BUILTIN_ROLE, ...roleRows(c.store).map(roleDefOf)].filter((r) => r.retiredAt === null && r.id !== current?.id);
    if (others.some((r) => nameKey(r.name) === nameKey(name))) return err('invalid_input', { field: 'name', reason: 'taken' });
    if (current !== undefined && widensOwnRole(c, w, current, rights.rights)) return selfBound();
    if (current !== undefined && current.retiredAt === null && current.name === name && sameList(current.rights, rights.rights) && sameList(current.views, views.views)) {
      return roleAnswer(current, null);
    }
    const at = c.clock.now();
    const next: RoleDef = { id: current?.id ?? c.ids.next('irole'), name, builtin: false, rights: rights.rights, views: views.views, retiredAt: null };
    putRole(c.store, { id: next.id, name, rights_json: JSON.stringify(next.rights), views_json: next.views === null ? null : JSON.stringify(next.views) }, at, c.actor);
    // A define that names a retired role revives it: a `define` row, as the retire's way back.
    const kind = current === undefined || current.retiredAt !== null ? 'define' : 'redefine';
    const changeId = logRoleChange(c, w, { kind, roleId: next.id, before: current === undefined ? null : roleSnapshot(current), after: roleSnapshot(next), reason: reason.reason, at });
    return roleAnswer(next, changeId);
  }, LAST_ADMIN);
}

/** US-M01.50 (lane I43): does this reshape add a right to a role with a live entry naming the writer, whatever its marks? */
function widensOwnRole(c: InstanceCaller, w: InstanceWriter, role: RoleDef, rights: readonly InstanceRight[]): boolean {
  const me = w.user;
  if (me === undefined) return false;
  // A role that is retired gives nothing now, so reviving it adds every right it carries.
  const had = role.retiredAt === null ? expandRights(role.rights) : [];
  if (!expandRights(rights).some((r) => !had.includes(r))) return false;
  return liveEntries(c.store).some((e) => e.roleId === role.id && namesUnderAnyIdentifier(e.value, me));
}

export function instanceRoleRetire(c: InstanceCaller, input: InstanceInput): Result<InstanceRoleOk> {
  return instanceWrite(c, 'instance_role_retire', input, fullAdminDoor, (w) => {
    const named = namedRole(c, input);
    if ('refusal' in named) return named.refusal;
    const role = named.role;
    if (role.builtin) return err('builtin_fixed', { level: 'instance', roleId: role.id });
    const reason = reasonOf(input);
    if ('refusal' in reason) return reason.refusal;
    if (role.retiredAt !== null) return roleAnswer(role, null);
    const held = liveEntries(c.store).filter((e) => e.roleId === role.id).length;
    if (held > 0) return err('role_in_use', { level: 'instance', roleId: role.id, holders: held });
    const at = c.clock.now();
    retireRole(c.store, role.id, at, c.actor);
    const next: RoleDef = { ...role, retiredAt: at };
    return roleAnswer(next, logRoleChange(c, w, { kind: 'retire', roleId: role.id, before: roleSnapshot(role), after: roleSnapshot(next), reason: reason.reason, at }));
  }, LAST_ADMIN);
}

// --- assign and unassign (US-M01.48) ---------------------------------------------------------------------------------

export type InstanceAssignmentOk = {
  assignmentId: string;
  roleId: string;
  match: { by: MatchBy; value: string };
  kind: EntryKind;
  until: string | null;
  home: InstanceEntry['home'];
  /** The entry this one replaced (another `until`), or null. */
  replaced: string | null;
  removed: boolean;
  changed: boolean;
  changeId: string | null;
  closedGiven?: string[];
};

function entryAnswer(e: InstanceEntry, more: { replaced?: string | null; removed?: boolean; changeId: string | null }): Result<InstanceAssignmentOk> {
  return ok({
    assignmentId: e.id,
    roleId: e.roleId,
    match: { by: e.by, value: e.value },
    kind: e.kind,
    until: e.until,
    home: e.home,
    replaced: more.replaced ?? null,
    removed: more.removed ?? false,
    changed: more.changeId !== null,
    changeId: more.changeId,
  });
}

/** `match` as this slice takes it: an e-mail address, normalised as the invite stores it. */
function matchInput(v: unknown): { by: 'email'; value: string } | { refusal: Err } {
  const bad = (field: string, reason?: string): { refusal: Err } => ({ refusal: err('invalid_input', { field, ...(reason === undefined ? {} : { reason }) }) });
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad('match');
  const { by, value: raw } = v as { by?: unknown; value?: unknown };
  // Slice R2 opens `user_id` and `subject`, with the key `instance.match_by` and the code `match_not_allowed`.
  if (by !== 'email') return bad('match.by');
  if (typeof raw !== 'string') return bad('match.value');
  // Before the trim, which would drop one at the end: an address is refused, never silently changed (critic L4).
  if (hasInvisible(raw)) return bad('match.value', 'invisible_character');
  const value = normaliseIdentifier('email', raw);
  if (!isEmailAddress(value)) return bad('match.value', 'not_an_email');
  // Two spellings of one address must not stand side by side: only the composed form is taken (lane I30).
  if (normalizeText(raw, 'NFC') !== raw || normalizeText(value, 'NFC') !== value) return bad('match.value', 'not_normalised');
  return { by, value };
}

export function instanceRoleAssign(c: InstanceCaller, input: InstanceInput): Result<InstanceAssignmentOk> {
  return instanceWrite(c, 'instance_role_assign', input, fullAdminDoor, (w) => {
    const match = matchInput(input.match);
    if ('refusal' in match) return match.refusal;
    const kind = input.kind ?? 'human';
    if (kind !== 'human') {
      // An agent entry of a role arrives with slice R3, together with `instance.agent_rights`; until then a person
      // names an agent through instance.admins (D304 point 3).
      return err('invalid_input', { field: 'kind', ...(kind === 'agent' && agentAdminsNever(c.store) ? { reason: 'agent_admins_never' } : {}) });
    }
    const until = input.until ?? null;
    if (until !== null && !isCalendarDate(until)) return err('invalid_input', { field: 'until', format: 'YYYY-MM-DD' });
    if (until !== null && membershipLapsed(until)) return err('invalid_input', { field: 'until', reason: 'past' });
    const reason = reasonOf(input);
    if ('refusal' in reason) return reason.refusal;
    // Nobody writes an entry naming itself, a restatement and a shorter date included (lane I54).
    if (w.user !== undefined && namesUnderAnyIdentifier(match.value, w.user)) return selfBound();
    const named = namedRole(c, input);
    if ('refusal' in named) return named.refusal;
    const role = named.role;
    if (role.retiredAt !== null) return roleNotFound(role.id);
    const entries = liveEntries(c.store);
    // The identity's kind, or the kind another entry names this address as: one address is one kind (US-M01.45).
    const other = new Identities(c.store).holders('email', match.value).find((u) => u.kind !== kind)?.kind ?? entries.find((e) => e.by !== 'user_id' && e.value === match.value && e.kind !== kind)?.kind;
    if (other !== undefined) return err('member_kind_mismatch', { level: 'instance', email: match.value, kind: other, requested: kind });

    // At most one per home. In both (critic L1), the list line is the one in force and the row is the stray half.
    const standing = entries.filter((e) => e.roleId === role.id && e.by === match.by && e.value === match.value);
    const listed = standing.find((e) => e.home === 'admins');
    const row = standing.find((e) => e.home === 'assignment');
    const toList = role.builtin && until === null;
    if (standing.length === 1 && standing[0]?.until === until) return entryAnswer(standing[0], { changeId: null });
    // What this assign replaces: the entry that does not stay, the one in force first.
    const old = toList ? row : (listed ?? row);
    const oldBy = old === undefined ? null : giverOf(c, old);
    const at = c.clock.now();
    let entry: InstanceEntry;
    if (toList && listed !== undefined && row !== undefined) {
      closeAssignment(c.store, row.id, at, c.actor);
      entry = listed;
    } else if (toList) {
      // Home `instance.admins`; its writer closes the dated row this address still had.
      const next = [...adminEmails(c.store), match.value];
      const def = instanceSettingDef(INSTANCE_ADMINS_KEY) as InstanceSettingDef;
      const problem = instanceValueProblem(def.schema, next);
      if (problem !== null) return err('invalid_setting_value', { key: INSTANCE_ADMINS_KEY, ...problem });
      applyAdmins(c, w, { next, agents: keptAgents(c, next), reason: reason.reason, at, unlogged: match.value });
      entry = adminsEntry(match.value, []);
    } else {
      if (listed !== undefined) dropAdminsLine(c, w, listed.value, reason.reason, at);
      if (row !== undefined) closeAssignment(c.store, row.id, at, c.actor);
      if (listed !== undefined && row !== undefined) {
        logRoleChange(c, w, { kind: 'unassign', roleId: role.id, before: entrySnapshot(row, giverOf(c, row)), after: null, reason: reason.reason, at });
      }
      const id = c.ids.next('irole_a');
      insertAssignment(c.store, { id, role_id: role.id, match_by: match.by, match_value: match.value, kind, until, assigned_at: at, assigned_by: w.grantor });
      entry = { id, home: 'assignment', roleId: role.id, by: match.by, value: match.value, kind, until };
    }
    const changeId = logRoleChange(c, w, {
      kind: 'assign',
      roleId: role.id,
      before: old === undefined ? null : entrySnapshot(old, oldBy),
      after: entrySnapshot(entry, giverOf(c, entry)),
      reason: reason.reason,
      at,
    });
    return entryAnswer(entry, { replaced: old?.id ?? null, changeId });
  }, LAST_ADMIN);
}

/** Who gave a live entry, in either home. */
function giverOf(c: InstanceCaller, e: InstanceEntry): string | null {
  return e.home === 'admins' ? (adminsGivenBy(c.store).get(e.value)?.by ?? null) : (assignmentRow(c.store, e.id)?.assigned_by ?? null);
}

/** The agents already named, among the lines that stay: a role verb names no agent and unnames none. */
function keptAgents(c: InstanceCaller, next: readonly string[]): string[] {
  const named = namedAgents(c.store, INSTANCE_ADMINS_KEY);
  return next.filter((email) => named.includes(email));
}

/** Take one line off `instance.admins` through its own writer; the caller writes the role-log row. */
function dropAdminsLine(c: InstanceCaller, w: InstanceWriter, email: string, reason: string | null, at: string): void {
  const next = adminEmails(c.store).filter((e) => e !== email);
  applyAdmins(c, w, { next, agents: keptAgents(c, next), reason, at, unlogged: email });
}

export function instanceRoleUnassign(c: InstanceCaller, input: InstanceInput): Result<InstanceAssignmentOk> {
  return instanceWrite(c, 'instance_role_unassign', input, unassignDoor, (w) => {
    const asked = input.assignmentId;
    if (typeof asked !== 'string' || asked.length === 0) return err('invalid_input', { field: 'assignmentId' });
    const id = normaliseEntryId(asked);
    const reason = reasonOf(input);
    if ('refusal' in reason) return reason.refusal;
    const entry = entryById(c.store, id);
    if (entry === undefined) return alreadyGone(c, id);
    // The door's own-entry leg, asked once more beside the act it opens.
    if (!w.fullAdmin && (w.user === undefined || !entryNames(entry, w.user))) return err('permission_denied', { scope: 'instance', needs: 'full_admin' });
    const at = c.clock.now();
    const givenBy = giverOf(c, entry);
    if (entry.home === 'admins') dropAdminsLine(c, w, entry.value, reason.reason, at);
    else closeAssignment(c.store, entry.id, at, c.actor);
    const changeId = logRoleChange(c, w, { kind: 'unassign', roleId: entry.roleId, before: entrySnapshot(entry, givenBy), after: null, reason: reason.reason, at });
    return entryAnswer(entry, { removed: true, changeId });
  }, LAST_ADMIN);
}

/** An entry already taken away settles (`changed: false`, §H-IDEMPOTENT); an id no entry ever had is refused. */
function alreadyGone(c: InstanceCaller, id: string): Result<InstanceAssignmentOk> {
  const row = assignmentRow(c.store, id);
  if (row !== undefined) return entryAnswer(assignmentEntry(row), { removed: true, changeId: null });
  if (id.startsWith(ADMINS_ENTRY_PREFIX) && everListed(c.store, id.slice(ADMINS_ENTRY_PREFIX.length))) return entryAnswer(adminsEntry(id.slice(ADMINS_ENTRY_PREFIX.length), []), { removed: true, changeId: null });
  return err('invalid_input', { field: 'assignmentId', reason: 'not_found' });
}
