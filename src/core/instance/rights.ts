/**
 * M01 US-M01.46, .49, .50: THE INSTANCE RIGHTS, and the doors that judge an instance verb.
 *
 * NINE RIGHTS, a fixed vocabulary: a read and a manage over people, companies, signin and operations (manage implies
 * read), and a read over `roles`, which has no manage right. A read right reads its area: the area's verbs and keys.
 * A manage right reaches only the keys and verbs of its area marked `delegable`, and NONE is marked (lanes I53, I57).
 *
 * EVERY INSTANCE WRITE IS A FULL-ADMIN ACT. A full admin is the file holder (clause 5, `./admin.ts`) or a PERSON
 * matched by an open-ended live entry of the built-in role `instance_admin`. It is no right of the vocabulary, so no
 * custom role can carry it, whatever it holds; a dated `instance_admin` reads everything and writes nothing. The one
 * write open to a lesser holder is taking away an entry that names itself. Nobody below a full admin ever writes a
 * right, a date, a seat or a key for anybody, so there is no ceiling to compute and no chain to follow. This is fixed,
 * not a setting: partial and dated delegation reopened self-permissioning in two review rounds (US-M01.50 «Setting»).
 *
 * REFUSALS, in this order, each with nothing written: a governed seat on a write `human_only` (`person_only`); a caller
 * with no instance right `permission_denied` `{ scope: 'instance', role: null }` (S2a unchanged); an internal replay on
 * a write `human_only`, whatever its stored author holds (the G01 denylist's belt); a holder short of the right
 * `permission_denied` `{ scope: 'instance', needs }`, `needs` a right or `full_admin`.
 */
import type { SqliteStore } from '../store/sqlite-store.js';
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import type { IdentitySource } from '../access/actors.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isInstanceFileHolder, type InstanceIdentity } from './admin.js';
import { ADMINS_ENTRY_PREFIX, BUILTIN_ROLE_ID, callerIdentity, entryNames, liveEntries, matchCaller, normaliseIdentifier, type InstanceEntry, type MatchBy, type UserRow } from './match.js';
import { INSTANCE_AREAS, instanceSettingDef, type InstanceArea } from './registry.js';
import { roleRow, type RoleRow } from './store.js';

export const INSTANCE_RIGHTS = [
  'people_read',
  'people_manage',
  'companies_read',
  'companies_manage',
  'signin_read',
  'signin_manage',
  'operations_read',
  'operations_manage',
  'roles_read',
] as const;
export type InstanceRight = (typeof INSTANCE_RIGHTS)[number];

/** The panels of Verwaltung › Instanz: one per area, then Einstellungen and Profil, which follow rules of their own. */
export const INSTANCE_VIEWS = ['people', 'companies', 'signin', 'operations', 'roles', 'settings', 'profile'] as const;
export type InstanceView = (typeof INSTANCE_VIEWS)[number];

export const BUILTIN_ROLE_NAME = 'Instanz-Admin';

/** Under which right a caller stands at the instance level, as every answer and the role log name it. */
export type InstanceAdminBy = 'file_holder' | 'instance_admins' | 'instance_role';
/** For the tool texts: what `adminBy` says. */
export const ADMIN_BY_TEXT =
  'file_holder (a local install or the host), instance_admins (an entry of the built-in role) or instance_role (another instance role only)';

export const readRight = (area: InstanceArea): InstanceRight => `${area}_read`;

export function isInstanceRight(v: unknown): v is InstanceRight {
  return typeof v === 'string' && (INSTANCE_RIGHTS as readonly string[]).includes(v);
}

export function areaOfRight(right: InstanceRight): InstanceArea {
  return right.slice(0, right.lastIndexOf('_')) as InstanceArea;
}

/** The rights a set carries, manage implying read, in vocabulary order. */
export function expandRights(rights: readonly InstanceRight[]): InstanceRight[] {
  const held = new Set<InstanceRight>(rights);
  for (const r of rights) if (r.endsWith('_manage')) held.add(readRight(areaOfRight(r)));
  return INSTANCE_RIGHTS.filter((r) => held.has(r));
}

/** A role as the engine reads it. `views` null: no list, so every panel its rights read shows. */
export interface RoleDef {
  readonly id: string;
  readonly name: string;
  readonly builtin: boolean;
  readonly rights: readonly InstanceRight[];
  readonly views: readonly InstanceView[] | null;
  readonly retiredAt: string | null;
}

export const BUILTIN_ROLE: RoleDef = { id: BUILTIN_ROLE_ID, name: BUILTIN_ROLE_NAME, builtin: true, rights: INSTANCE_RIGHTS, views: null, retiredAt: null };

function parseList<T extends string>(text: string | null, admit: (v: unknown) => v is T): T[] {
  if (text === null) return [];
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter(admit) : [];
  } catch {
    return [];
  }
}

const isView = (v: unknown): v is InstanceView => typeof v === 'string' && (INSTANCE_VIEWS as readonly string[]).includes(v);

/** A stored right or view this TILL does not know is dropped: it never resolves to anything. */
export function roleDefOf(row: RoleRow): RoleDef {
  return { id: row.id, name: row.name, builtin: false, rights: parseList(row.rights_json, isInstanceRight), views: row.views_json === null ? null : parseList(row.views_json, isView), retiredAt: row.retired_at };
}

export function roleDef(store: SqliteStore, id: string): RoleDef | undefined {
  if (id === BUILTIN_ROLE_ID) return BUILTIN_ROLE;
  const row = roleRow(store, id);
  return row === undefined ? undefined : roleDefOf(row);
}

export type InstanceRights = {
  readonly adminBy: InstanceAdminBy | null;
  readonly fullAdmin: boolean;
  readonly roles: readonly { readonly roleId: string; readonly name: string; readonly until: string | null }[];
  readonly rights: readonly { readonly right: InstanceRight; readonly until: string | null }[];
  readonly views: readonly InstanceView[];
  /** The identifiers the caller was matched by; absent when no entry matched (the file holder, a caller with none). */
  readonly matchedBy?: readonly MatchBy[];
};

const NO_RIGHTS: InstanceRights = { adminBy: null, fullAdmin: false, roles: [], rights: [], views: [] };

/** The later of two last days; open-ended (null) is later than any. */
function later(a: string | null, b: string | null): string | null {
  return a === null || b === null ? null : a >= b ? a : b;
}

/**
 * What `actor` holds at the instance level now: the union over every entry that matches it, each right with its last
 * day. An agent holds the read rights of its roles only and is never a full admin (D304 point 3; the key
 * `instance.agent_rights` arrives with slice R3). Reads only; never throws; everybody may be asked about.
 */
export function instanceRightsOf(store: SqliteStore, actor: string, who: InstanceIdentity = {}): InstanceRights {
  if (isInstanceFileHolder(store, actor, who)) {
    return { adminBy: 'file_holder', fullAdmin: true, roles: [], rights: INSTANCE_RIGHTS.map((right) => ({ right, until: null })), views: INSTANCE_VIEWS };
  }
  const match = matchCaller(store, actor);
  if (match === null) return NO_RIGHTS;
  const roles = new Map<string, { roleId: string; name: string; until: string | null }>();
  const rights = new Map<InstanceRight, string | null>();
  const views = new Set<InstanceView>();
  let fullAdmin = false;
  for (const entry of match.entries) {
    const role = roleDef(store, entry.roleId);
    if (role === undefined || role.retiredAt !== null) continue;
    const held = expandRights(role.rights).filter((r) => match.kind === 'human' || r.endsWith('_read'));
    if (held.length === 0) continue;
    const known = roles.get(role.id);
    roles.set(role.id, { roleId: role.id, name: role.name, until: known === undefined ? entry.until : later(known.until, entry.until) });
    for (const r of held) rights.set(r, rights.has(r) ? later(rights.get(r) as string | null, entry.until) : entry.until);
    // The panels (US-M01.46 «Views»): a union, so another role can only add one. A view never grants a right.
    for (const area of INSTANCE_AREAS) {
      if (held.includes(readRight(area)) && (role.views === null || role.views.includes(area))) views.add(area);
    }
    views.add('settings');
    // «Profil» judges a profile's diff by the areas it touches; until that verb exists (S5) only the built-in role shows it.
    if (role.builtin) views.add('profile');
    if (role.builtin && match.kind === 'human' && entry.until === null) fullAdmin = true;
  }
  if (roles.size === 0) return NO_RIGHTS;
  return {
    adminBy: roles.has(BUILTIN_ROLE_ID) ? 'instance_admins' : 'instance_role',
    fullAdmin,
    roles: [...roles.values()],
    rights: INSTANCE_RIGHTS.filter((r) => rights.has(r)).map((right) => ({ right, until: rights.get(right) as string | null })),
    views: INSTANCE_VIEWS.filter((v) => views.has(v)),
    matchedBy: [...new Set(match.entries.map((e) => e.by))],
  };
}

// --- the doors ---------------------------------------------------------------------------------------------------

/** Who is calling, as the transport resolved it. No workspace: the instance is above them. */
export interface InstanceCaller {
  readonly store: SqliteStore;
  readonly actor: string;
  readonly identitySource?: IdentitySource;
  /** The host's local-file grant reached this face (clause 5, `isFileHolder`). Host-set, never request input. */
  readonly fileHolder?: boolean;
  /** An internal replay (an automation firing, a scheduler tick): never the file holder (critic M1), never a writer. */
  readonly replay?: boolean;
  readonly clock: Clock;
  readonly ids: IdGen;
  /** Is the caller a governed seat (the agent, a token, a plugin call)? Asked for the person-only rule. */
  readonly governed: boolean;
}

export type InstanceInput = Readonly<Record<string, unknown>>;

export type InstanceDoor = { readonly rights: InstanceRights } | { readonly refusal: Err };

export function rightsOfCaller(c: InstanceCaller): InstanceRights {
  return instanceRightsOf(c.store, c.actor, { identitySource: c.identitySource, fileHolder: c.fileHolder, replay: c.replay });
}

const denied = (needs?: InstanceRight | 'full_admin'): { refusal: Err } => ({ refusal: err('permission_denied', { scope: 'instance', ...(needs === undefined ? { role: null } : { needs }) }) });

export function holds(rights: InstanceRights, right: InstanceRight): boolean {
  return rights.rights.some((r) => r.right === right);
}

/** A read of one area, or (no area) a read any holder of an instance right may start. */
export function readDoor(c: InstanceCaller, area?: InstanceArea): InstanceDoor {
  const rights = rightsOfCaller(c);
  if (rights.rights.length === 0) return denied();
  if (area !== undefined && !holds(rights, readRight(area))) return denied(readRight(area));
  return { rights };
}

/** The door of the `instance_settings_*` reads: the key's area where the call names a key, else any instance right. */
export function keyReadDoor(c: InstanceCaller, input: InstanceInput): InstanceDoor {
  const def = typeof input.key === 'string' ? instanceSettingDef(input.key) : undefined;
  return readDoor(c, def?.area);
}

/** The door every instance write starts at: a person, holding an instance right, who is not a replay. */
function personDoor(c: InstanceCaller): InstanceDoor {
  if (c.governed) return { refusal: err('human_only', { reason: 'person_only' }) };
  const rights = rightsOfCaller(c);
  if (rights.rights.length === 0) return denied();
  // A firing runs as its stored author: no instance act happens with no person present, denylist or not.
  if (c.replay === true) return { refusal: err('human_only', { reason: 'person_only' }) };
  return { rights };
}

/** A full-admin act: every instance write (the delegable list is empty). */
export function fullAdminDoor(c: InstanceCaller): InstanceDoor {
  const door = personDoor(c);
  if ('refusal' in door) return door;
  return door.rights.fullAdmin ? door : denied('full_admin');
}

/** The live entry `assignmentId` names, or undefined. An address in `admins:<email>` is normalised like any other. */
export function entryById(store: SqliteStore, assignmentId: unknown): InstanceEntry | undefined {
  if (typeof assignmentId !== 'string') return undefined;
  const id = normaliseEntryId(assignmentId);
  return liveEntries(store).find((e) => e.id === id);
}

export function normaliseEntryId(id: string): string {
  if (!id.startsWith(ADMINS_ENTRY_PREFIX)) return id;
  return `${ADMINS_ENTRY_PREFIX}${normaliseIdentifier('email', id.slice(ADMINS_ENTRY_PREFIX.length))}`;
}

/** `instance_role_unassign`: a full admin, or any holder for an entry that names itself. */
export function unassignDoor(c: InstanceCaller, input: InstanceInput): InstanceDoor {
  const door = personDoor(c);
  if ('refusal' in door || door.rights.fullAdmin) return door;
  const me: UserRow | undefined = callerIdentity(c.store, c.actor);
  const entry = entryById(c.store, input.assignmentId);
  return me !== undefined && entry !== undefined && entryNames(entry, me) ? door : denied('full_admin');
}

/** US-M01.49: what the caller itself may do at the instance level. It answers every caller and names nobody else. */
export function instanceWhoami(c: InstanceCaller): Result<InstanceRights> {
  return ok({ ...rightsOfCaller(c) });
}
