/**
 * M01 US-M01.46, .48: THE WRITER OF `instance.admins`, asked by the settings verbs, by the role verbs and by the
 * `close` of `instance.unassign_given`, so the list, its settings log and the role log can never tell two stories.
 */
import { adminsEntry, adminsGivenBy, assignmentEntry, BUILTIN_ROLE_ID } from './match.js';
import { INSTANCE_ADMINS_KEY, instanceSettingDef, type InstanceSettingDef } from './registry.js';
import type { InstanceCaller } from './rights.js';
import { entrySnapshot, logRoleChange, type InstanceWriter } from './roleLog.js';
import { appendInstanceChange, closeAssignment, deleteInstanceRow, instanceRow, liveAssignments, namedAgents, storedInstanceValue, writeInstanceRow } from './store.js';

export interface AdminsWrite {
  /** The new list, or null: reset to the default (the row goes). */
  readonly next: readonly string[] | null;
  readonly agents: readonly string[];
  readonly reason: string | null;
  readonly at: string;
  /** An address whose role-log row the caller writes itself (an entry moving between the two homes is one change). */
  readonly unlogged?: string;
}

/**
 * THE writer of `instance.admins`: the row, its `instance_setting_change`, one role-log row per line it adds, takes
 * away or names as another kind, and the closing of a dated table entry an added address still had (US-M01.46: an
 * entry is never live in both homes). It answers the id of the settings change.
 */
export function applyAdmins(c: InstanceCaller, w: InstanceWriter, change: AdminsWrite): string {
  const row = instanceRow(c.store, INSTANCE_ADMINS_KEY);
  const def = instanceSettingDef(INSTANCE_ADMINS_KEY) as InstanceSettingDef;
  const before = (storedInstanceValue(def, row) ?? def.default) as readonly string[];
  const agentsBefore = namedAgents(c.store, INSTANCE_ADMINS_KEY);
  const givenBefore = adminsGivenBy(c.store);
  const next = change.next ?? (def.default as readonly string[]);
  const changeId = c.ids.next('ichg');
  if (change.next === null) deleteInstanceRow(c.store, def.key);
  else writeInstanceRow(c.store, def.key, JSON.stringify(next), change.at, c.actor);
  appendInstanceChange(c.store, {
    id: changeId,
    key: def.key,
    kind: change.next === null ? 'reset' : 'set',
    old_value_json: row?.value_json ?? null,
    new_value_json: change.next === null ? null : JSON.stringify(next),
    actor: c.actor,
    admin_by: w.settingAdminBy,
    reason: change.reason,
    agents_json: change.next === null ? null : JSON.stringify(change.agents),
    at: change.at,
    roles_json: w.rolesJson,
  });
  const was = (email: string): object => entrySnapshot(adminsEntry(email, agentsBefore), givenBefore.get(email)?.by ?? null);
  const log = (kind: 'assign' | 'unassign', from: object | null, to: object | null): void => {
    logRoleChange(c, w, { kind, roleId: BUILTIN_ROLE_ID, before: from, after: to, reason: change.reason, at: change.at });
  };
  for (const email of before) if (!next.includes(email) && email !== change.unlogged) log('unassign', was(email), null);
  for (const email of next) {
    const stood = before.includes(email);
    const kindMoved = stood && agentsBefore.includes(email) !== change.agents.includes(email);
    if (stood && !kindMoved) continue;
    const dated = liveAssignments(c.store).find((a) => a.role_id === BUILTIN_ROLE_ID && a.match_by === 'email' && a.match_value === email);
    if (dated !== undefined) closeAssignment(c.store, dated.id, change.at, c.actor);
    if (email === change.unlogged) continue;
    const from = kindMoved ? was(email) : dated === undefined ? null : entrySnapshot(assignmentEntry(dated), dated.assigned_by);
    log('assign', from, entrySnapshot(adminsEntry(email, change.agents), w.grantor));
  }
  return changeId;
}
