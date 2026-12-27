/**
 * D278.7, M01 US-M01.9: WHO IS AN INSTANCE ADMIN, and who is the FILE HOLDER. `instanceAdminRight` answers the right
 * a change records (`admin_by`); what a caller may DO at the instance level is `instanceRightsOf` and the doors of
 * `./rights.ts` (US-M01.46), over the same match (`./match.ts`).
 *
 * In this order:
 *  1. A governed seat (the local agent, a personal API token, a plugin call, a `user` of kind `agent`) holds no right
 *     of its own: it is refused every write person-only at the door, and it reads only when a person named it
 *     (D304 point 3, rule 4 below). It is never the file holder.
 *  2. The served stranger (an attested subject no `user` row knows) is never one.
 *  3. A SERVED member (`member:<user_id>`, or any caller the transport marked `served_subject`) is judged by the list,
 *     whatever its identity source says: it is one when an entry of the built-in role `instance_admin` matches it
 *     (`./match.ts`): its e-mail is in `instance.admins`, or a dated entry names it (`instance_admins`). An internal
 *     replay (the automation invoker, the scheduler, a composed engine call) that carries a member's actor without its
 *     served marker is judged the same way, never as the file holder (critic M1). The e-mail is written by the inviter and matched to the attested subject at the invite,
 *     never chosen by the session. The default list is empty, so with no row no served person is one: today.
 *  4. The FILE HOLDER is named positively, by the house's clause 5 (`isFileHolder`, D278): an explicit `local_client`
 *     identity AND the host's local-file grant (`till up` hands it only to a local, loopback bind; `till instance`
 *     on the host holds it) AND not an internal replay. A missing identity is unknown, never local: a LAN-paired
 *     Studio, a scheduler tick or an automation firing is never the file holder (critic M1).
 *  5. Anyone else holds nothing.
 *
 * D304 point 3: an AGENT identity (a `user` of kind `agent`) whose e-mail a PERSON put on the list reads as an
 * instance admin (`instance_admins`), but it never writes: every instance write is person-only, so an agent can
 * never add itself or another agent.
 */
import type { SqliteStore } from '../store/sqlite-store.js';
import type { IdentitySource } from '../access/actors.js';
import { SERVED_STRANGER_ACTOR } from '../access/actors.js';
import { isGovernedSeat } from '../access/capability.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { adminEmails, BUILTIN_ROLE_ID, matchCaller, namedKinds, normaliseIdentifier } from './match.js';

/** Under which right an instance admin acts; recorded on every change (`instance_setting_change.admin_by`). */
export type InstanceAdminRight = 'file_holder' | 'instance_admins';

/** How the transport established the caller. Every field is host-set, never request input. */
export interface InstanceIdentity {
  readonly identitySource?: IdentitySource | undefined;
  /** The host's local-file grant reached this face (`ApiDeps.localFiles` present): clause 5's second leg. */
  readonly fileHolder?: boolean | undefined;
  /** The call is an internal replay (an automation firing, a scheduler tick): never the file holder. */
  readonly replay?: boolean | undefined;
}

const MEMBER_PREFIX = 'member:';

/** Clause 5 for the instance: explicit `local_client`, the local-file grant, no replay, no governed seat. */
export function isInstanceFileHolder(store: SqliteStore, actor: string, who: InstanceIdentity): boolean {
  if (actor.startsWith(MEMBER_PREFIX) || actor === SERVED_STRANGER_ACTOR) return false;
  return who.identitySource === 'local_client' && who.fileHolder === true && who.replay !== true && !isGovernedSeat(store, actor);
}

/**
 * The right `actor` holds as an instance ADMIN, or null: the recorded `admin_by`. A holder of a custom role only is no
 * instance admin (null here); what it may read is `instanceRightsOf`'s to say.
 */
export function instanceAdminRight(store: SqliteStore, actor: string, who: InstanceIdentity = {}): InstanceAdminRight | null {
  // A member, an agent identity a person named and the served stranger are judged by the entries, whatever identity
  // source a path carries; everybody else can only be the file holder.
  if (matchCaller(store, actor)?.entries.some((e) => e.roleId === BUILTIN_ROLE_ID) === true) return 'instance_admins';
  return isInstanceFileHolder(store, actor, who) ? 'file_holder' : null;
}

/** Is `actor` an instance admin? `instanceAdminRight`, as a yes or no. */
export function isInstanceAdmin(store: SqliteStore, actor: string, who: InstanceIdentity = {}): boolean {
  return instanceAdminRight(store, actor, who) !== null;
}

/** Is `email` (any case) named in `instance.admins`? */
export function isNamedInstanceAdmin(store: SqliteStore, email: string): boolean {
  return adminEmails(store).includes(normaliseIdentifier('email', email));
}

/**
 * How any instance entry, of any role and whatever its marks, names `email` (any case): `person`, `agent`, `both`, or
 * null when none does (US-M01.45 «The M2 class»; S2a asked `instance.admins` alone).
 */
export function namedInstanceAdminKind(store: SqliteStore, email: string): 'person' | 'agent' | 'both' | null {
  const named = namedKinds(store, email);
  if (named.person) return named.agent ? 'both' : 'person';
  return named.agent ? 'agent' : null;
}

/**
 * The invite guard (critics M2 and M-A; US-M01.45): the first invite fixes an identity's kind, so an address an
 * instance entry names is minted only as the kind it was named as. The refusal says HOW it is listed (`named`) only to
 * a caller who is an instance admin (critic N2): a company owner learns that the address cannot be this kind, no more.
 */
export function inviteKindProblem(store: SqliteStore, email: string, kind: 'human' | 'agent', actor: string, who: InstanceIdentity): Err | null {
  const named = namedInstanceAdminKind(store, email);
  if (named === null || named === (kind === 'agent' ? 'agent' : 'person')) return null;
  return err('instance_admin_address', { email, ...(isInstanceAdmin(store, actor, who) ? { named } : {}) });
}
