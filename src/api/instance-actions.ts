/**
 * D278.7, M01 US-M01.10 and .46 to .49: the instance verbs, spread into `ACTIONS` as one line (the `groupActions`
 * precedent). No verb takes a `workspaceId`: the instance is the layer above the workspaces, and a workspace verb
 * never reads or writes it.
 *
 * Every verb is judged by the instance rights (`src/core/instance/rights.ts`), never by A24's
 * `assertActionCapability`: no workspace role gives anybody an instance right. The door is ONE function per verb
 * (`ActionDef.door`), asked by the run and by `explain_permission`. A write is a full instance admin's act and
 * person-only (`human_only`, reason `person_only`, for the agent, a token, a plugin call or a replay), and runs under
 * its argument claim keyed on the calling seat (`seatClaim`, the group precedent), then the engine's own memo; a
 * refusal is never memoised.
 *
 * `INSTANCE_VERBS` is the instance verb table (lanes I58, I61): one row per verb that answers at the instance level,
 * with its DOOR KIND. A verb without a row does not load, and `test/instance/instance-roles-guard.test.mjs` asks every
 * door of `ACTIONS` for a row, holds every write row on the G01 denylist and pins the delegable list empty.
 */
import type { ActionDef, ApiDeps } from './registry.js';
import { err, type Result } from '../core/result.js';
import { undeclaredField } from './input-boundary.js';
import {
  ADMIN_BY_TEXT,
  delegationProblem,
  fullAdminDoor,
  INSTANCE_RIGHTS,
  INSTANCE_VIEWS,
  instanceRoleAssign,
  instanceRoleDefine,
  instanceRoleGet,
  instanceRoleHistory,
  instanceRoleList,
  instanceRoleRetire,
  instanceRoleUnassign,
  instanceSettingsGet,
  instanceSettingsHistory,
  instanceSettingsList,
  instanceSettingsReset,
  instanceSettingsSet,
  instanceWhoami,
  keyReadDoor,
  MATCH_BY_IN_FORCE,
  readDoor,
  unassignDoor,
  type InstanceArea,
  type InstanceCaller,
  type InstanceDelegation,
  type InstanceDoor,
  type InstanceInput,
} from '../core/instance/index.js';

type Input = Parameters<ActionDef['run']>[1];
type Schema = ActionDef['inputSchema'];
type InstanceKind = 'read' | 'write:reversible:human-only';

export interface InstanceActionHelpers {
  depsAction(name: string, kind: InstanceKind, summary: string, inputSchema: Schema, call: (deps: ApiDeps, input: Input) => Result): ActionDef;
  depsSchema(props: Record<string, unknown>, required: string[]): Schema;
  /** Run a write under its argument claim, keyed on the calling seat (`seatClaim` in `registry.ts`). */
  claim(deps: ApiDeps, verb: string, input: Input, run: () => Result): Result;
  /** Is `actor` a governed seat (the agent, a token, a plugin call, a user of kind agent)? `isGovernedSeat`. */
  governedSeat(deps: ApiDeps, actor: string): boolean;
}

/**
 * How a verb's caller is judged (US-M01.46):
 *  - `area`: one area, its read right for a read, a full admin for a write (the area's manage right only where the row
 *    is marked `delegable`: none);
 *  - `per_key`: the `instance_settings_*` verbs, by the area of the key a read names, a full admin for a write;
 *  - `per_part`: a profile's instance part (slice S5), by every area it touches;
 *  - `self`: answers every caller about itself;
 *  - `own_act`: a subject's own act, no instance right (`accept_terms` and the setup redeem, slices E3);
 *  - `host_only`: the host's machine writer, never reachable through a door (slice S6).
 */
export const INSTANCE_DOOR_KINDS = ['area', 'per_key', 'per_part', 'self', 'own_act', 'host_only'] as const;

export interface InstanceVerbRow extends InstanceDelegation {
  readonly door: (typeof INSTANCE_DOOR_KINDS)[number];
  readonly access: 'read' | 'write';
  /** Required for door kind `area`. */
  readonly area?: InstanceArea;
}

/** The instance verb table. A verb of a later slice gets its row with the verb. */
export const INSTANCE_VERBS: Readonly<Record<string, InstanceVerbRow>> = {
  instance_settings_list: { door: 'per_key', access: 'read' },
  instance_settings_get: { door: 'per_key', access: 'read' },
  instance_settings_history: { door: 'per_key', access: 'read' },
  instance_settings_set: { door: 'per_key', access: 'write' },
  instance_settings_reset: { door: 'per_key', access: 'write' },
  instance_role_list: { door: 'area', access: 'read', area: 'roles' },
  instance_role_get: { door: 'area', access: 'read', area: 'roles' },
  instance_role_history: { door: 'area', access: 'read', area: 'roles' },
  instance_role_define: { door: 'area', access: 'write', area: 'roles' },
  instance_role_retire: { door: 'area', access: 'write', area: 'roles' },
  instance_role_assign: { door: 'area', access: 'write', area: 'roles' },
  instance_role_unassign: { door: 'area', access: 'write', area: 'roles' },
  instance_whoami: { door: 'self', access: 'read' },
};

/** Why a row of the verb table is malformed, or null. Asked at load for every row and every verb defined here. */
export function instanceVerbProblem(row: InstanceVerbRow | undefined): string | null {
  if (row === undefined) return 'no row in the instance verb table';
  if (!INSTANCE_DOOR_KINDS.includes(row.door)) return 'a row names one door kind';
  if (row.access !== 'read' && row.access !== 'write') return 'a row says read or write';
  if (row.door === 'area' && row.area === undefined) return 'an area verb names its area';
  if (row.delegable === true && row.access !== 'write') return 'only a write can be delegable';
  return delegationProblem(row.area, row);
}

for (const [verb, row] of Object.entries(INSTANCE_VERBS)) {
  const problem = instanceVerbProblem(row);
  if (problem !== null) throw new Error(`instance verb ${verb}: ${problem}`);
}

const STR = { type: 'string' } as const;
/** An instance value: the key's schema decides (a boolean, an enum word, or a list of e-mail addresses). */
const VALUE = { type: ['boolean', 'string', 'array'], items: { type: 'string' } } as const;

function callerOf(h: InstanceActionHelpers, deps: ApiDeps): InstanceCaller {
  return {
    store: deps.store,
    actor: deps.actor,
    ...(deps.identitySource !== undefined ? { identitySource: deps.identitySource } : {}),
    // Clause 5's second leg: the host handed this face the local-file grant (`localFileGrantFor`, loopback, local).
    fileHolder: deps.localFiles !== undefined,
    ...(deps.replay === true ? { replay: true } : {}),
    clock: deps.clock,
    ids: deps.ids,
    governed: h.governedSeat(deps, deps.actor),
  };
}

const READ_WHO =
  'Read by an instance admin, and by any holder of an instance role that reads the area (permission_denied names the right it needs). No workspace role gives an instance right: a caller with none is refused with role null.';
const WRITE_WHO =
  "Only a full instance admin writes: whoever holds the file (a local install, the till instance host command) or a person with an open-ended entry of the built-in role instance_admin (instance.admins). A dated or narrower role is refused permission_denied, needs full_admin. A person's act only: an agent, a token, a plugin call or an automation is refused human_only (person_only) and is never drafted.";
const KEYED =
  'reason is recorded, and required while instance.require_reason asks for one (reason_required). Idempotent per idempotencyKey: a replay answers the first result, other arguments under the same key are idempotency_key_conflict. The right to write is asked first, on a replay too. A field this verb does not know, at any depth, is invalid_input naming it (unknown_field), and so is a workspaceId: the write counts for every company.';
const CLOSES =
  " While instance.unassign_given is close, the entries a full admin gave end with the write that takes that admin's open-ended entry away, an agent that admin named included (closedGiven).";
const SELF_ROW = 'Nobody writes an entry naming itself (self_bound).';

export function instanceActions(h: InstanceActionHelpers): ActionDef[] {
  /**
   * One verb of the table: its kind from the row, its `ActionDef.door` the function the engine asks too, a write under
   * its argument claim keyed on the calling seat.
   */
  const depsAction = (
    name: string,
    door: ((c: InstanceCaller, input: InstanceInput) => InstanceDoor) | null,
    summary: string,
    schema: Schema,
    call: (c: InstanceCaller, input: InstanceInput) => Result,
  ): ActionDef => {
    const row = INSTANCE_VERBS[name];
    const problem = instanceVerbProblem(row);
    if (problem !== null || row === undefined) throw new Error(`instance verb ${name}: ${problem ?? ''}`);
    const write = row.access === 'write';
    const published: Schema = write ? { ...schema, additionalProperties: false } : schema;
    const def = h.depsAction(name, write ? 'write:reversible:human-only' : 'read', summary, published, (deps, input) => {
      const caller = callerOf(h, deps);
      if (!write) return call(caller, input);
      return h.claim(deps, name, input, () => {
        // Critic L3: a field this verb does not know (a misspelt `until`, or one inside `match`) is refused, never
        // dropped: dropping it could give more than was asked. The door answers first, so a caller without the right
        // learns nothing else.
        // A `workspaceId` is a transport field elsewhere; here it would say «only there» of a write that counts everywhere (R2-L2).
        const unknown = input['workspaceId'] === undefined ? undeclaredField(schema, input) : { field: 'workspaceId', didYouMean: null };
        if (unknown === null) return call(caller, input);
        const { field, didYouMean } = unknown;
        return def.door?.(deps, input) ?? err('invalid_input', { field, reason: 'unknown_field', ...(didYouMean === null ? {} : { didYouMean }) });
      });
    });
    if (door !== null) {
      def.door = (deps, input) => {
        const answer = door(callerOf(h, deps), input);
        return 'refusal' in answer ? answer.refusal : undefined;
      };
    }
    return def;
  };
  const roles = (c: InstanceCaller): InstanceDoor => readDoor(c, 'roles');

  return [
    depsAction(
      'instance_settings_list',
      keyReadDoor,
      `List the instance settings (Instanz-Einstellungen, D278.7) the caller may read: the keys that hold for every company on this TILL install, one level above the workspace settings. Each carries key, area, value in force, default, overridden, schema, story, an en and de-CH label and description, humanOnly (always true), updatedAt, updatedBy and stale. viewer.adminBy says why the caller may read them: ${ADMIN_BY_TEXT}. ${READ_WHO}`,
      h.depsSchema({}, []),
      instanceSettingsList,
    ),
    depsAction(
      'instance_settings_get',
      keyReadDoor,
      `Read one instance setting by key (for example instance.admins): the value in force, the default, who changed it and when. instance.admins also shows the dated entries of the built-in role (home: assignment). An unknown key is unknown_setting. ${READ_WHO}`,
      h.depsSchema({ key: STR }, ['key']),
      instanceSettingsGet,
    ),
    depsAction(
      'instance_settings_history',
      keyReadDoor,
      `Read the instance log of setting changes, newest first, optionally for one key: id, key, kind (set | reset), oldValue and newValue (null: the default), actor, adminBy (${ADMIN_BY_TEXT}), the roles the writer held and the reason, if one was given. limit 1 to 200 (default 50); pass nextBefore as before for the next page. ${READ_WHO}`,
      h.depsSchema({ key: STR, limit: { type: 'integer' }, before: STR }, []),
      instanceSettingsHistory,
    ),
    depsAction(
      'instance_settings_set',
      fullAdminDoor,
      `Change one instance setting for every company on this install. instance.admins takes a list of e-mail addresses (trimmed and lower-cased). An address of an agent identity is recorded as an agent the person named (namedAgents in the history) unless instance.agent_admins is never; such an agent reads as an instance admin and never writes, and the address stays named as an agent across every save, whoever holds it now, until a person takes it off the list. An entry that names the other kind of identity is void (entries[].void) and matches nobody. A signed-in instance admin must leave at least one open-ended instance admin who has already signed in (instance.served_admin_floor any_entry also counts an address nobody has used yet); otherwise last_instance_admin. ${SELF_ROW}${CLOSES} A value outside the key's schema is invalid_setting_value naming the reason. Setting the value in force records nothing (changed: false). ${KEYED} ${WRITE_WHO}`,
      h.depsSchema({ key: STR, value: VALUE, reason: STR, idempotencyKey: STR }, ['key', 'value', 'idempotencyKey']),
      instanceSettingsSet,
    ),
    depsAction(
      'instance_settings_reset',
      fullAdminDoor,
      `Put one instance setting back to its default (today's behaviour), removing the instance's own value. A key with no own value changes nothing (changed: false). A signed-in instance admin cannot reset instance.admins to its empty default (last_instance_admin).${CLOSES} ${KEYED} ${WRITE_WHO}`,
      h.depsSchema({ key: STR, reason: STR, idempotencyKey: STR }, ['key', 'idempotencyKey']),
      instanceSettingsReset,
    ),
    depsAction(
      'instance_role_list',
      roles,
      `List the instance roles (Instanz-Rollen, M01) with their entries: roleId, name, builtin, rights, views (null: every panel its rights read), retired, holders and entries. An entry names an identity by e-mail and carries id, home, kind, until (inclusive, Europe/Zurich; null: open-ended), the identity it resolves to now, assignedBy and a mark where it names nobody (void, dormant, expired) or its giver is gone (grantorGone). assignedBy filters the entries to one giver. ${READ_WHO}`,
      h.depsSchema({ assignedBy: STR }, []),
      instanceRoleList,
    ),
    depsAction(
      'instance_role_get',
      roles,
      `Read one instance role by roleId, retired or not, in the shape of instance_role_list. An unknown id is role_not_found. ${READ_WHO}`,
      h.depsSchema({ roleId: STR }, ['roleId']),
      instanceRoleGet,
    ),
    depsAction(
      'instance_role_history',
      roles,
      `Read the instance role log, newest first, optionally for one role: id, kind (define | redefine | retire | assign | unassign), roleId, before, after, actor, adminBy, the roles the writer held, reason and at. It also holds every entry added to or taken off instance.admins. limit 1 to 200 (default 50); pass nextBefore as before for the next page. ${READ_WHO}`,
      h.depsSchema({ roleId: STR, limit: { type: 'integer' }, before: STR }, []),
      instanceRoleHistory,
    ),
    depsAction(
      'instance_role_define',
      fullAdminDoor,
      `Define an instance role, or reshape the one roleId names (a retired one is revived). The definition is absolute: name, rights and optional views (${INSTANCE_VIEWS.join(', ')}; absent: every panel the rights read). Rights are ${INSTANCE_RIGHTS.filter((r) => r.endsWith('_read')).join(', ')}; a manage right opens nothing yet (unknown_capability, not_delegable_yet). instance_admin is builtin_fixed. A name that reads like another live role's is taken: case and invisible characters do not count. A direction override, a tab or a line break in a name is refused (invisible_character). Nobody adds a right to a role it holds (self_bound). The same definition again records nothing (changed: false). ${KEYED} ${WRITE_WHO}`,
      h.depsSchema(
        {
          roleId: STR,
          name: STR,
          rights: { type: 'array', items: { type: 'string', enum: [...INSTANCE_RIGHTS] } },
          views: { type: 'array', items: { type: 'string', enum: [...INSTANCE_VIEWS] } },
          reason: STR,
          idempotencyKey: STR,
        },
        ['name', 'rights', 'idempotencyKey'],
      ),
      instanceRoleDefine,
    ),
    depsAction(
      'instance_role_retire',
      fullAdminDoor,
      `Retire an instance role nobody holds (soft: the log keeps resolving; instance_role_define with its roleId revives it). A role with any live entry, a void or expired one included, is role_in_use: take the entries away first. instance_admin is builtin_fixed. ${KEYED} ${WRITE_WHO}`,
      h.depsSchema({ roleId: STR, reason: STR, idempotencyKey: STR }, ['roleId', 'idempotencyKey']),
      instanceRoleRetire,
    ),
    depsAction(
      'instance_role_assign',
      fullAdminDoor,
      `Give a person an instance role: match { by: email, value: the address }, optional until (YYYY-MM-DD, inclusive, Europe/Zurich; absent: open-ended). The person holds it once it has signed in under that address. Another until on the same entry replaces it, so one entry of a role stands per address. An address holding an invisible character is refused (invisible_character). An open-ended entry of instance_admin is written to instance.admins; a dated one reads everything and writes nothing. An agent is named through instance.admins, not here (kind agent is invalid_input). An address of the other kind of identity is member_kind_mismatch. ${SELF_ROW} Putting a date on the last open-ended instance admin is last_instance_admin.${CLOSES} ${KEYED} ${WRITE_WHO}`,
      h.depsSchema(
        {
          roleId: STR,
          match: {
            type: 'object',
            properties: { by: { type: 'string', enum: [...MATCH_BY_IN_FORCE] }, value: STR },
            required: ['by', 'value'],
            additionalProperties: false,
          },
          kind: { type: 'string', enum: ['human', 'agent'] },
          until: STR,
          reason: STR,
          idempotencyKey: STR,
        },
        ['roleId', 'match', 'idempotencyKey'],
      ),
      instanceRoleAssign,
    ),
    depsAction(
      'instance_role_unassign',
      unassignDoor,
      `Take one entry of an instance role away, by the id instance_role_list answers (admins:<address> for a line of instance.admins). One already taken away changes nothing (changed: false). A signed-in admin must leave an open-ended instance admin (last_instance_admin).${CLOSES} A holder of any instance role may take away an entry that names itself. ${KEYED} ${WRITE_WHO}`,
      h.depsSchema({ assignmentId: STR, reason: STR, idempotencyKey: STR }, ['assignmentId', 'idempotencyKey']),
      instanceRoleUnassign,
    ),
    depsAction(
      'instance_whoami',
      null,
      `What the caller itself may do at the instance level: adminBy (${ADMIN_BY_TEXT}; null: nothing), fullAdmin, roles and rights each with their last day (until; null: open-ended), views (the Verwaltung panels) and matchedBy. It answers every caller, never refuses and names nobody else. whoami answers one workspace instead.`,
      h.depsSchema({}, []),
      instanceWhoami,
    ),
  ];
}
