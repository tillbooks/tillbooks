/**
 * D278.7, M01 US-M01.50 and .52: THE ONE WAY AN INSTANCE WRITE RUNS, for the settings verbs and the role verbs alike.
 *
 * The door is asked before anything else and AGAIN inside the write's one transaction (`tx` takes the write lock
 * first), so a right taken away by another process in between is gone. Inside that transaction, in this order: the
 * replay memo (`instance_idempotency`, keyed on the calling seat: the same arguments replay the stored answer and
 * write nothing, other arguments refuse `idempotency_key_conflict`), the reason `instance.require_reason` asks for, the
 * act, then what every accepted act is judged by whatever it changed (`settle`), and the memo row. A refusal at any
 * point is thrown out of the transaction, so nothing of it commits and the key stays unspent.
 *
 * `settle` compares the STATE before and after, never the route: the role verbs, `instance.admins` by set or reset, a
 * date put on an entry, and a changed floor or later key all pass through it.
 *  - THE LAST FULL ADMIN (US-M01.50): a served write that leaves no open-ended person full admin is refused
 *    `last_instance_admin`. The file holder is not bound (D304 point 2).
 *  - THE GRANTS OF A REMOVED FULL ADMIN (US-M01.48, lane I40): under `instance.unassign_given = close` the write that
 *    takes a person's last open-ended `instance_admin` entry away closes every live entry that person gave, except that of
 *    a peer: an open-ended PERSON full admin (so the close never cascades and never empties the instance). An agent the
 *    person named on `instance.admins` is no peer, it can never administer, so its line ends too (lane I72).
 */
import { createHash } from 'node:crypto';
import type { SqliteStore } from '../store/sqlite-store.js';
import { ok, err } from '../result.js';
import type { Err, OkFields, Result } from '../result.js';
import { canonicalJson } from '../store/idempotencyArgs.js';
import { applyAdmins } from './adminsList.js';
import {
  ADMINS_ENTRY_PREFIX,
  adminEmails,
  adminsGivenBy,
  assignmentEntry,
  callerIdentity,
  FILE_HOLDER_GRANTOR,
  Identities,
  isGrantorStanding,
  isOpenAdmin,
  liveEntries,
  openPersonAdmins,
} from './match.js';
import { INSTANCE_ADMINS_KEY, REQUIRE_REASON_KEY, UNASSIGN_GIVEN_KEY } from './registry.js';
import type { InstanceAdminBy, InstanceCaller, InstanceDoor, InstanceInput } from './rights.js';
import { entrySnapshot, logRoleChange, type InstanceWriter } from './roleLog.js';
import { closeAssignment, instanceValue, liveAssignments, memoHit, memoInsert, namedAgents } from './store.js';
import { visibleText } from './text.js';

/** The longest reason a change records (the workspace settings bound). */
export const INSTANCE_REASON_MAX_LENGTH = 500;

/** A refusal thrown out of the write's transaction, so nothing of the call commits. */
class InstanceRefusal extends Error {
  constructor(readonly result: Err) {
    super(result.error);
  }
}

export function reasonOf(input: InstanceInput): { reason: string | null } | { refusal: Err } {
  const r = input.reason;
  if (r === undefined || r === null) return { reason: null };
  if (typeof r !== 'string' || r.length > INSTANCE_REASON_MAX_LENGTH) return { refusal: err('invalid_input', { field: 'reason' }) };
  return { reason: visibleText(r).length === 0 ? null : r.trim() };
}

/**
 * US-M01.52: is a reason owed and missing? Judged by the value in force BEFORE the write, so switching the key back to
 * `optional` still needs one. Every instance write is a full-admin act today (or a holder's own removal, which counts
 * as a role change), so `roles` and `all` bind the same writes; an own act (door kind `own_act`) and a host-only
 * machine writer never come through this wrapper.
 */
function reasonProblem(store: SqliteStore, input: InstanceInput): Err | null {
  if (instanceValue(store, REQUIRE_REASON_KEY) === 'optional') return null;
  const given = reasonOf(input);
  return 'reason' in given && given.reason === null ? err('reason_required', { field: 'reason', setting: REQUIRE_REASON_KEY }) : null;
}

function argsHash(input: InstanceInput): string {
  const { idempotencyKey: _key, ...rest } = input;
  return createHash('sha256').update(canonicalJson(rest)).digest('hex');
}

function writerOf(c: InstanceCaller, door: InstanceDoor & { rights: object }): InstanceWriter {
  const { rights } = door as Extract<InstanceDoor, { rights: unknown }>;
  const file = rights.adminBy === 'file_holder';
  return {
    fullAdmin: rights.fullAdmin,
    adminBy: rights.adminBy as InstanceAdminBy,
    settingAdminBy: file ? 'file_holder' : 'instance_admins',
    rolesJson: file ? null : JSON.stringify(rights.roles.map((r) => r.roleId)),
    grantor: file ? FILE_HOLDER_GRANTOR : c.actor,
    user: file ? undefined : callerIdentity(c.store, c.actor),
  };
}

interface AdminState {
  readonly openPersons: number;
  /** Was this grantor a full admin by an entry in this state? Asked of anybody, for a write may be the first a person gives. */
  readonly standing: (grantor: string) => boolean;
}

/** The lines of `instance.admins` that name an agent, each with the person who named it (or `file_holder`). */
function namedAgentLines(store: SqliteStore): { email: string; by: string }[] {
  const agents = namedAgents(store, INSTANCE_ADMINS_KEY);
  if (agents.length === 0) return [];
  const given = adminsGivenBy(store);
  return adminEmails(store).flatMap((email) => {
    const by = given.get(email)?.by;
    return agents.includes(email) && by !== undefined ? [{ email, by }] : [];
  });
}

function adminState(store: SqliteStore): AdminState {
  const entries = liveEntries(store);
  const identities = new Identities(store);
  return { openPersons: openPersonAdmins(store), standing: (g) => isGrantorStanding(g, entries, identities) };
}

/** US-M01.48, `instance.unassign_given = close`: end what the full admins this write removed had given; the ids. */
function closeGiven(c: InstanceCaller, w: InstanceWriter, before: AdminState): string[] {
  // Read after the act: an admin who gives and leaves in one save is gone too (critic R2-L1).
  const now = adminState(c.store);
  const grantors = [...liveAssignments(c.store).map((a) => a.assigned_by), ...namedAgentLines(c.store).map((l) => l.by)];
  const gone = new Set(grantors.filter((g) => before.standing(g) && !now.standing(g)));
  if (gone.size === 0) return [];
  const identities = new Identities(c.store);
  const at = c.clock.now();
  const reasonFor = (by: string): string => {
    const giver = identities.byId(by.slice(by.indexOf(':') + 1));
    return `vergeben von ${giver?.display_name ?? giver?.email ?? by}`;
  };
  const closed: string[] = [];
  for (const row of liveAssignments(c.store)) {
    const entry = assignmentEntry(row);
    if (!gone.has(row.assigned_by) || isOpenAdmin(entry)) continue;
    closeAssignment(c.store, row.id, at, c.actor);
    logRoleChange(c, w, { kind: 'unassign', roleId: row.role_id, before: entrySnapshot(entry, row.assigned_by), after: null, reason: reasonFor(row.assigned_by), at });
    closed.push(row.id);
  }
  const lines = namedAgentLines(c.store);
  for (const by of gone) {
    const mine = lines.filter((l) => l.by === by).map((l) => l.email);
    if (mine.length === 0) continue;
    const next = adminEmails(c.store).filter((email) => !mine.includes(email));
    const agents = namedAgents(c.store, INSTANCE_ADMINS_KEY).filter((email) => next.includes(email));
    applyAdmins(c, w, { next, agents, reason: reasonFor(by), at });
    closed.push(...mine.map((email) => `${ADMINS_ENTRY_PREFIX}${email}`));
  }
  return closed;
}

/** Judge the accepted act by the state it leaves; answers the ids of the entries it closed on the way. */
function settle(c: InstanceCaller, w: InstanceWriter, before: AdminState, lastAdmin: OkFields): { closed: string[] } | { refusal: Err } {
  const closed = instanceValue(c.store, UNASSIGN_GIVEN_KEY) === 'close' ? closeGiven(c, w, before) : [];
  if (w.adminBy !== 'file_holder' && openPersonAdmins(c.store) === 0 && (w.fullAdmin || before.openPersons > 0)) {
    return { refusal: err('last_instance_admin', lastAdmin) };
  }
  return { closed };
}

/**
 * Run one instance write behind `door`. `act` returns the answer, or a refusal, which rolls the transaction back and is
 * never memoised. `lastAdmin` is what a `last_instance_admin` refusal of this verb names.
 */
export function instanceWrite<T extends OkFields>(
  c: InstanceCaller,
  verb: string,
  input: InstanceInput,
  door: (c: InstanceCaller, input: InstanceInput) => InstanceDoor,
  act: (w: InstanceWriter) => Result<T>,
  lastAdmin: OkFields = { key: INSTANCE_ADMINS_KEY },
): Result<T> {
  const first = door(c, input);
  if ('refusal' in first) return first.refusal;
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const hash = argsHash(input);
  try {
    return c.store.tx((): Result<T> => {
      const again = door(c, input);
      if ('refusal' in again) throw new InstanceRefusal(again.refusal);
      const hit = memoHit(c.store, c.actor, verb, key);
      if (hit !== undefined) {
        if (hit.args_hash !== hash) return err('idempotency_key_conflict', { field: 'idempotencyKey' });
        return JSON.parse(hit.answer_json) as Result<T>;
      }
      const owed = reasonProblem(c.store, input);
      if (owed !== null) throw new InstanceRefusal(owed);
      const w = writerOf(c, again);
      const before = adminState(c.store);
      const answer = act(w);
      if (!answer.ok) throw new InstanceRefusal(answer);
      const settled = settle(c, w, before, lastAdmin);
      if ('refusal' in settled) throw new InstanceRefusal(settled.refusal);
      const { ok: _ok, ...fields } = answer;
      // A `close` may have taken a line off the very list this write set, so its value is read back.
      const value = 'value' in fields && fields.key === INSTANCE_ADMINS_KEY ? { value: [...adminEmails(c.store)] } : {};
      const result = (settled.closed.length === 0 ? answer : ok({ ...fields, ...value, closedGiven: settled.closed })) as Result<T>;
      memoInsert(c.store, c.actor, verb, key, hash, JSON.stringify(result), c.clock.now());
      return result;
    });
  } catch (e) {
    if (e instanceof InstanceRefusal) return e.result;
    throw e;
  }
}
