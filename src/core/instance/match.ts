/**
 * M01 US-M01.45: WHICH IDENTITY AN INSTANCE ENTRY NAMES. The one match function: the doors (`./rights.ts`), the list
 * view, the last-admin rule and `instance_whoami` all ask it, over BOTH homes of the built-in role (US-M01.46), so no
 * two of them can disagree about who holds what.
 *
 * AN ENTRY is `{ by, value, kind }`: an identifier, its value and the kind of identity the PERSON who wrote it meant.
 * It lives in one of two homes: a line of `instance.admins` (home `admins`: the open-ended e-mail entries of the
 * built-in role, D278) or a row of `instance_role_assignment` (home `assignment`: everything else).
 *
 * WHO CAN MATCH. Only a SERVED identity: a `user` row whose `actor_id` is `member:<its own id>` and whose `subject` is
 * set, which only the person's own served `accept_invite` writes. The D13 rows `seatOwners` mints (`studio`, `agent`),
 * a local session that redeemed an invite, a token, a plugin call and the served stranger match nothing, even when an
 * entry naming them is planted in the table. The caller's KIND is judged by the governed-seat rule, never by the
 * `kind` column alone: a person's identity acting as a machine (a running plugin call) has no kind and matches nothing.
 *
 * AN ENTRY MATCHES when its kind is the caller's, its identifier is in force, its value equals the caller's own
 * identifier by JS string equality after one normalisation (never SQL `lower()`, which folds ASCII only), it is not
 * void or dormant, and its last day has not passed (Europe/Zurich, inclusive, on the wall clock).
 *
 * Slice R2 replaces `MATCH_BY_IN_FORCE` by the key `instance.match_by`; slice S3 adds the instance-wide suspension as
 * one more reason an entry matches nobody.
 */
import type { SqliteStore } from '../store/sqlite-store.js';
import { isTokenActor, servedMemberActor, SERVED_MEMBER_ACTOR_PREFIX } from '../access/actors.js';
import { isGovernedSeat, membershipLapsed } from '../access/capability.js';
import { isPluginCallActor } from '../plugins/callScope.js';
import { AGENT_ADMINS_KEY, INSTANCE_ADMINS_KEY, SERVED_ADMIN_FLOOR_KEY } from './registry.js';
import { changesOfKey, instanceValue, liveAssignments, namedAgents, type AssignmentRow } from './store.js';

export const MATCH_IDENTIFIERS = ['email', 'user_id', 'subject'] as const;
export type MatchBy = (typeof MATCH_IDENTIFIERS)[number];
/** R1 matches by e-mail only. A row by another identifier (planted, or written by a later TILL) is dormant. */
export const MATCH_BY_IN_FORCE: readonly MatchBy[] = ['email'];

export type EntryKind = 'human' | 'agent';

/** The built-in role: every right, every view; an open-ended entry of it makes a person a full admin. */
export const BUILTIN_ROLE_ID = 'instance_admin';
/** Who gave an entry the file holder wrote. No actor string can be it: an actor is a seat, `member:` or `token:`. */
export const FILE_HOLDER_GRANTOR = 'file_holder';
/** An entry of `instance.admins` has no row, so its id is its address (US-M01.48). */
export const ADMINS_ENTRY_PREFIX = 'admins:';

export interface InstanceEntry {
  readonly id: string;
  readonly home: 'admins' | 'assignment';
  readonly roleId: string;
  readonly by: MatchBy;
  readonly value: string;
  readonly kind: EntryKind;
  /** The last day it matches (`YYYY-MM-DD`, inclusive), or null: open-ended. */
  readonly until: string | null;
}

export interface UserRow {
  readonly id: string;
  readonly actor_id: string | null;
  readonly email: string | null;
  readonly subject: string | null;
  readonly kind: string;
  readonly display_name: string | null;
}

const USER_COLUMNS = 'id, actor_id, email, subject, kind, display_name';

/** The stored form of an identifier: what `invite_member` stores for an address (`trim().toLowerCase()` in JS). */
export function normaliseIdentifier(by: MatchBy, value: string): string {
  return by === 'user_id' ? value : value.trim().toLowerCase();
}

function identifierOf(user: UserRow, by: MatchBy): string | null {
  const raw = by === 'user_id' ? user.id : by === 'email' ? user.email : user.subject;
  return raw === null ? null : normaliseIdentifier(by, raw);
}

/** A `user` row a person's own served accept bound: the only kind of identity an entry can match. */
export function isServedIdentity(user: UserRow): boolean {
  return user.actor_id === servedMemberActor(user.id) && user.subject !== null && user.subject.trim().length > 0;
}

/** The identities of the book, read once per question. The instance has tens of people, not thousands. */
export class Identities {
  private readonly rows: readonly UserRow[];
  constructor(store: SqliteStore) {
    this.rows = store.db.prepare(`SELECT ${USER_COLUMNS} FROM user`).all() as UserRow[];
  }
  /** Every identity whose `by` identifier is `value`, served or not. */
  holders(by: MatchBy, value: string): readonly UserRow[] {
    return this.rows.filter((u) => identifierOf(u, by) === value);
  }
  byId(id: string): UserRow | undefined {
    return this.rows.find((u) => u.id === id);
  }
}

/** The admin e-mails in force, in list order. */
export function adminEmails(store: SqliteStore): readonly string[] {
  const admins = instanceValue(store, INSTANCE_ADMINS_KEY);
  return Array.isArray(admins) ? admins : [];
}

/** An `instance.admins` line as the entry it is: the log's record says whether a person named it as an agent. */
export function adminsEntry(email: string, agents: readonly string[]): InstanceEntry {
  return { id: `${ADMINS_ENTRY_PREFIX}${email}`, home: 'admins', roleId: BUILTIN_ROLE_ID, by: 'email', value: email, kind: agents.includes(email) ? 'agent' : 'human', until: null };
}

export function assignmentEntry(row: AssignmentRow): InstanceEntry {
  return { id: row.id, home: 'assignment', roleId: row.role_id, by: row.match_by, value: row.match_value, kind: row.kind, until: row.until };
}

/** Every LIVE entry (not taken away, whatever its marks): the lines of `instance.admins`, then the table's rows. */
export function liveEntries(store: SqliteStore): InstanceEntry[] {
  const agents = namedAgents(store, INSTANCE_ADMINS_KEY);
  return [...adminEmails(store).map((e) => adminsEntry(e, agents)), ...liveAssignments(store).map(assignmentEntry)];
}

/** Does this entry name this identity, by the entry's own identifier? Marks are not asked. */
export function entryNames(entry: Pick<InstanceEntry, 'by' | 'value'>, user: UserRow): boolean {
  return identifierOf(user, entry.by) === entry.value;
}

/**
 * The self rule's wider question (US-M01.50): is `value` ANY identifier of this identity, whatever the entry calls it?
 * An entry naming the caller under one identifier is refused before anybody asks whether that identifier is in force.
 */
export function namesUnderAnyIdentifier(value: string, user: UserRow): boolean {
  return MATCH_IDENTIFIERS.some((by) => identifierOf(user, by) === normaliseIdentifier(by, value));
}

/** Why an entry names nobody now (US-M01.45, .48). `void` never counts and never revives by itself. */
export interface EntryMarks {
  void?: 'agent_seat' | 'person_seat' | 'no_identity';
  dormant?: 'match_off' | 'agent_admins_never';
  expired?: true;
}

export function agentAdminsNever(store: SqliteStore): boolean {
  return instanceValue(store, AGENT_ADMINS_KEY) === 'never';
}

export function entryMarks(entry: InstanceEntry, holders: readonly UserRow[], agentsNever: boolean): EntryMarks {
  const marks: EntryMarks = {};
  if (entry.kind === 'human' && holders.some((u) => u.kind === 'agent')) marks.void = 'agent_seat';
  else if (entry.kind === 'agent' && holders.some((u) => u.kind !== 'agent')) marks.void = 'person_seat';
  else if (entry.by === 'user_id' && holders.length === 0) marks.void = 'no_identity';
  if (!MATCH_BY_IN_FORCE.includes(entry.by)) marks.dormant = 'match_off';
  else if (entry.kind === 'agent' && agentsNever) marks.dormant = 'agent_admins_never';
  if (membershipLapsed(entry.until)) marks.expired = true;
  return marks;
}

const unmarked = (m: EntryMarks): boolean => m.void === undefined && m.dormant === undefined && m.expired === undefined;

/** The served identity behind `actor`, or undefined: only a `member:` actor that is its own bound row. */
export function callerIdentity(store: SqliteStore, actor: string): UserRow | undefined {
  if (!actor.startsWith(SERVED_MEMBER_ACTOR_PREFIX) || isTokenActor(actor)) return undefined;
  const user = store.db.prepare(`SELECT ${USER_COLUMNS} FROM user WHERE actor_id = ?`).get(actor) as UserRow | undefined;
  return user !== undefined && isServedIdentity(user) ? user : undefined;
}

export interface CallerMatch {
  readonly user: UserRow;
  readonly kind: EntryKind;
  /** The entries that match the caller now, both homes. */
  readonly entries: readonly InstanceEntry[];
}

/** The caller's matching entries, or null for a caller no entry can match. */
export function matchCaller(store: SqliteStore, actor: string): CallerMatch | null {
  // A plugin's call is never its installer's, person or agent: it gets no read nobody gave it (US-M01.50 attack 7).
  if (isPluginCallActor(actor)) return null;
  const user = callerIdentity(store, actor);
  if (user === undefined) return null;
  const kind: EntryKind | null = user.kind === 'agent' ? 'agent' : user.kind === 'human' && !isGovernedSeat(store, actor) ? 'human' : null;
  if (kind === null) return null;
  const named = liveEntries(store).filter((e) => e.kind === kind && entryNames(e, user));
  if (named.length === 0) return { user, kind, entries: [] };
  const identities = new Identities(store);
  const never = agentAdminsNever(store);
  return { user, kind, entries: named.filter((e) => unmarked(entryMarks(e, identities.holders(e.by, e.value), never))) };
}

// --- the full admins -----------------------------------------------------------------------------------------

/** An open-ended person full admin by this entry, whatever its marks: what makes a peer (US-M01.48, lane I72). */
export function isOpenAdmin(e: InstanceEntry): boolean {
  return e.roleId === BUILTIN_ROLE_ID && e.kind === 'human' && e.until === null;
}

/**
 * How many entries keep the instance administered by a person at the door (US-M01.50 «The last full admin»): open-ended
 * entries of the built-in role, kind person, not void, not dormant. Under `instance.served_admin_floor = bound_person`
 * (default, lanes I59, I69, I71) the address must be held by a SERVED person now: an address nobody holds yet, one only
 * invited, and one a local session redeemed do not count. Under `any_entry` an address nobody has bound counts too; one
 * bound to a local session never does, because the door can never attest it.
 */
export function openPersonAdmins(store: SqliteStore): number {
  const identities = new Identities(store);
  const anyEntry = instanceValue(store, SERVED_ADMIN_FLOOR_KEY) === 'any_entry';
  return liveEntries(store).filter((e) => {
    if (!isOpenAdmin(e)) return false;
    const holders = identities.holders(e.by, e.value);
    if (!unmarked(entryMarks(e, holders, false))) return false;
    if (holders.some((u) => u.kind === 'human' && isServedIdentity(u))) return true;
    return anyEntry && holders.every((u) => u.actor_id === null);
  }).length;
}

/**
 * Is `grantor` (`assignedBy`) still a full admin by an entry? An open-ended live entry of the built-in role naming the
 * person, whatever its marks: a dormant identifier or a suspension removes nobody (US-M01.48 «Grantor gone»). The file
 * holder is never gone. `null` (a line written before anybody was recorded) is unknown, so it is not marked either.
 */
export function isGrantorStanding(grantor: string | null, entries: readonly InstanceEntry[], identities: Identities): boolean {
  if (grantor === null || grantor === FILE_HOLDER_GRANTOR) return true;
  if (!grantor.startsWith(SERVED_MEMBER_ACTOR_PREFIX)) return true;
  const user = identities.byId(grantor.slice(SERVED_MEMBER_ACTOR_PREFIX.length));
  return user !== undefined && entries.some((e) => isOpenAdmin(e) && entryNames(e, user));
}

/**
 * Who gave each line now on `instance.admins`, and when: the writer of the change that added it, or, for a line that
 * stood as a person and was then named an agent, the person who named it so (the kind is part of what was given).
 */
export function adminsGivenBy(store: SqliteStore): ReadonlyMap<string, { readonly by: string; readonly at: string }> {
  const given = new Map<string, { by: string; at: string; agent: boolean }>();
  for (const row of changesOfKey(store, INSTANCE_ADMINS_KEY)) {
    const next = new Set(row.kind === 'set' ? textList(row.new_value_json) : []);
    const agents = textList(row.agents_json);
    for (const email of [...given.keys()]) if (!next.has(email)) given.delete(email);
    for (const email of next) {
      const agent = agents.includes(email);
      if (given.get(email)?.agent !== agent) given.set(email, { by: row.admin_by === 'file_holder' ? FILE_HOLDER_GRANTOR : row.actor, at: row.at, agent });
    }
  }
  return given;
}

function textList(json: string | null): string[] {
  if (json === null) return [];
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) ? list.filter((e): e is string => typeof e === 'string') : [];
  } catch {
    return [];
  }
}

/** Did `instance.admins` ever hold this address? Taking such a line away again settles instead of refusing. */
export function everListed(store: SqliteStore, email: string): boolean {
  return changesOfKey(store, INSTANCE_ADMINS_KEY).some((row) => row.kind === 'set' && row.new_value_json !== null && row.new_value_json.includes(JSON.stringify(email)));
}

/** How the instance names an address, in any role and whatever the entry's marks: as a person, as an agent, or both. */
export function namedKinds(store: SqliteStore, address: string): { readonly person: boolean; readonly agent: boolean } {
  const value = normaliseIdentifier('email', address);
  const naming = liveEntries(store).filter((e) => e.by !== 'user_id' && e.value === value);
  return { person: naming.some((e) => e.kind === 'human'), agent: naming.some((e) => e.kind === 'agent') };
}
