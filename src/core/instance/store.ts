/**
 * D278.7: the instance table's statements and its replay memo. With the schema, the only SQL that names an instance
 * table (`test/instance/instance-guard.test.mjs`). No statement carries a workspace: the instance is not tenant data.
 */
import type { SqliteStore } from '../store/sqlite-store.js';
import { instanceSettingDef, instanceValueProblem, type InstanceSettingDef, type InstanceSettingValue } from './registry.js';

export interface InstanceRow {
  readonly value_json: string;
  readonly updated_at: string;
  readonly updated_by: string;
}

export function instanceRow(store: SqliteStore, key: string): InstanceRow | undefined {
  return store.db.prepare('SELECT value_json, updated_at, updated_by FROM instance_setting WHERE key = ?').get(key) as InstanceRow | undefined;
}

/** The stored value when it parses and fits the key's schema; undefined otherwise (the default applies). */
export function storedInstanceValue(def: InstanceSettingDef, row: InstanceRow | undefined): InstanceSettingValue | undefined {
  if (row === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return undefined;
  }
  return instanceValueProblem(def.schema, parsed) === null ? (parsed as InstanceSettingValue) : undefined;
}

/** The value in force for `key`: the stored row, else the registry default. Throws on a key no row declares. */
export function instanceValue(store: SqliteStore, key: string): InstanceSettingValue {
  const def = instanceSettingDef(key);
  if (def === undefined) throw new Error(`unknown instance setting ${key}`);
  return storedInstanceValue(def, instanceRow(store, key)) ?? def.default;
}

export function writeInstanceRow(store: SqliteStore, key: string, valueJson: string, at: string, by: string): void {
  store.db
    .prepare(
      'INSERT INTO instance_setting (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
    )
    .run(key, valueJson, at, by);
}

export function deleteInstanceRow(store: SqliteStore, key: string): void {
  store.db.prepare('DELETE FROM instance_setting WHERE key = ?').run(key);
}

export interface InstanceChangeRow {
  readonly id: string;
  readonly key: string;
  readonly kind: 'set' | 'reset';
  readonly old_value_json: string | null;
  readonly new_value_json: string | null;
  readonly actor: string;
  readonly admin_by: 'file_holder' | 'instance_admins';
  readonly reason: string | null;
  /** `instance.admins` only: the entries that were agent identities at the write (D304 point 3), as JSON. */
  readonly agents_json: string | null;
  readonly at: string;
  /** The instance roles the writer held, as a JSON list of role ids; null for the file holder (US-M01.46). */
  readonly roles_json: string | null;
}

export function appendInstanceChange(store: SqliteStore, row: InstanceChangeRow): void {
  store.db
    .prepare(
      'INSERT INTO instance_setting_change (id, key, kind, old_value_json, new_value_json, actor, admin_by, reason, agents_json, at, roles_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(row.id, row.key, row.kind, row.old_value_json, row.new_value_json, row.actor, row.admin_by, row.reason, row.agents_json, row.at, row.roles_json);
}

/** Newest first; `before` is a change id (exclusive), `keys` narrows to these keys. One more than `limit` is read. */
export function instanceChanges(store: SqliteStore, opts: { keys?: readonly string[]; before?: string; limit: number }): InstanceChangeRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.keys !== undefined) {
    where.push(`key IN (${opts.keys.map(() => '?').join(', ')})`);
    args.push(...opts.keys);
  }
  if (opts.before !== undefined) {
    where.push('rowid < (SELECT rowid FROM instance_setting_change WHERE id = ?)');
    args.push(opts.before);
  }
  const sql =
    'SELECT id, key, kind, old_value_json, new_value_json, actor, admin_by, reason, agents_json, at, roles_json FROM instance_setting_change' +
    (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
    ' ORDER BY rowid DESC LIMIT ?';
  args.push(opts.limit + 1);
  return store.db.prepare(sql).all(...args) as InstanceChangeRow[];
}

/** The key a change row is about, or undefined when no row has this id. */
export function changeKey(store: SqliteStore, id: string): string | undefined {
  return (store.db.prepare('SELECT key FROM instance_setting_change WHERE id = ?').get(id) as { key: string } | undefined)?.key;
}

/** Every change of one key, oldest first: who put a line on `instance.admins` is read from it (US-M01.48). */
export function changesOfKey(store: SqliteStore, key: string): Pick<InstanceChangeRow, 'kind' | 'new_value_json' | 'actor' | 'admin_by' | 'agents_json' | 'at'>[] {
  return store.db.prepare('SELECT kind, new_value_json, actor, admin_by, agents_json, at FROM instance_setting_change WHERE key = ? ORDER BY rowid').all(key) as Pick<
    InstanceChangeRow,
    'kind' | 'new_value_json' | 'actor' | 'admin_by' | 'agents_json' | 'at'
  >[];
}

/**
 * The agent entries a person named with the value in force (D304 point 3): `agents_json` of the key's latest change,
 * when that change is a set (every write of the row appends its change in the same transaction, so the latest
 * change describes the row). Empty when the key has no row or was last reset.
 */
export function namedAgents(store: SqliteStore, key: string): readonly string[] {
  const row = store.db
    .prepare('SELECT kind, agents_json FROM instance_setting_change WHERE key = ? ORDER BY rowid DESC LIMIT 1')
    .get(key) as { kind: string; agents_json: string | null } | undefined;
  if (row === undefined || row.kind !== 'set' || row.agents_json === null) return [];
  try {
    const parsed: unknown = JSON.parse(row.agents_json);
    return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === 'string') : [];
  } catch {
    return [];
  }
}

// --- the instance roles (US-M01.46 to .48) ----------------------------------------------------------------

export interface RoleRow {
  readonly id: string;
  readonly name: string;
  readonly rights_json: string;
  readonly views_json: string | null;
  readonly retired_at: string | null;
}

const ROLE_COLUMNS = 'id, name, rights_json, views_json, retired_at';

export function roleRow(store: SqliteStore, id: string): RoleRow | undefined {
  return store.db.prepare(`SELECT ${ROLE_COLUMNS} FROM instance_role WHERE id = ?`).get(id) as RoleRow | undefined;
}

export function roleRows(store: SqliteStore): RoleRow[] {
  return store.db.prepare(`SELECT ${ROLE_COLUMNS} FROM instance_role ORDER BY rowid`).all() as RoleRow[];
}

/** Insert or reshape a role; a write always clears `retired_at` (a define of a retired id revives it). */
export function putRole(store: SqliteStore, row: Pick<RoleRow, 'id' | 'name' | 'rights_json' | 'views_json'>, at: string, by: string): void {
  store.db
    .prepare(
      'INSERT INTO instance_role (id, name, rights_json, views_json, retired_at, created_at, created_by, updated_at, updated_by) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?) ' +
        'ON CONFLICT (id) DO UPDATE SET name = excluded.name, rights_json = excluded.rights_json, views_json = excluded.views_json, retired_at = NULL, updated_at = excluded.updated_at, updated_by = excluded.updated_by',
    )
    .run(row.id, row.name, row.rights_json, row.views_json, at, by, at, by);
}

export function retireRole(store: SqliteStore, id: string, at: string, by: string): void {
  store.db.prepare('UPDATE instance_role SET retired_at = ?, updated_at = ?, updated_by = ? WHERE id = ?').run(at, at, by, id);
}

export interface AssignmentRow {
  readonly id: string;
  readonly role_id: string;
  readonly match_by: 'email' | 'user_id' | 'subject';
  readonly match_value: string;
  readonly kind: 'human' | 'agent';
  readonly until: string | null;
  readonly assigned_at: string;
  /** `member:<user id>` of the person who gave it, or `file_holder`. */
  readonly assigned_by: string;
  readonly removed_at: string | null;
}

const ASSIGNMENT_COLUMNS = 'id, role_id, match_by, match_value, kind, until, assigned_at, assigned_by, removed_at';

/** Every entry that is not taken away, whatever its marks (US-M01.48 «Live»), in the order given. */
export function liveAssignments(store: SqliteStore): AssignmentRow[] {
  return store.db.prepare(`SELECT ${ASSIGNMENT_COLUMNS} FROM instance_role_assignment WHERE removed_at IS NULL ORDER BY rowid`).all() as AssignmentRow[];
}

export function assignmentRow(store: SqliteStore, id: string): AssignmentRow | undefined {
  return store.db.prepare(`SELECT ${ASSIGNMENT_COLUMNS} FROM instance_role_assignment WHERE id = ?`).get(id) as AssignmentRow | undefined;
}

export function insertAssignment(store: SqliteStore, row: Omit<AssignmentRow, 'removed_at'>): void {
  store.db
    .prepare('INSERT INTO instance_role_assignment (id, role_id, match_by, match_value, kind, until, assigned_at, assigned_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(row.id, row.role_id, row.match_by, row.match_value, row.kind, row.until, row.assigned_at, row.assigned_by);
}

/** Close an entry. The row stays, so the log keeps resolving. */
export function closeAssignment(store: SqliteStore, id: string, at: string, by: string): void {
  store.db.prepare('UPDATE instance_role_assignment SET removed_at = ?, removed_by = ? WHERE id = ? AND removed_at IS NULL').run(at, by, id);
}

export interface RoleChangeRow {
  readonly id: string;
  readonly kind: 'define' | 'redefine' | 'retire' | 'assign' | 'unassign';
  readonly role_id: string;
  readonly before_json: string | null;
  readonly after_json: string | null;
  readonly actor: string;
  readonly admin_by: 'file_holder' | 'instance_admins' | 'instance_role';
  readonly roles_json: string | null;
  readonly reason: string | null;
  readonly at: string;
}

const ROLE_CHANGE_COLUMNS = 'id, kind, role_id, before_json, after_json, actor, admin_by, roles_json, reason, at';

export function appendRoleChange(store: SqliteStore, row: RoleChangeRow): void {
  store.db
    .prepare(`INSERT INTO instance_role_change (${ROLE_CHANGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.kind, row.role_id, row.before_json, row.after_json, row.actor, row.admin_by, row.roles_json, row.reason, row.at);
}

/** Newest first; `before` is a change id (exclusive), `roleId` narrows to one role. One more than `limit` is read. */
export function roleChanges(store: SqliteStore, opts: { roleId?: string; before?: string; limit: number }): RoleChangeRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.roleId !== undefined) {
    where.push('role_id = ?');
    args.push(opts.roleId);
  }
  if (opts.before !== undefined) {
    where.push('rowid < (SELECT rowid FROM instance_role_change WHERE id = ?)');
    args.push(opts.before);
  }
  const sql = `SELECT ${ROLE_CHANGE_COLUMNS} FROM instance_role_change${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid DESC LIMIT ?`;
  args.push(opts.limit + 1);
  return store.db.prepare(sql).all(...args) as RoleChangeRow[];
}

export function roleChangeExists(store: SqliteStore, id: string): boolean {
  return store.db.prepare('SELECT 1 AS p FROM instance_role_change WHERE id = ?').get(id) !== undefined;
}

// --- the replay memo -------------------------------------------------------------------------------------

export function memoHit(store: SqliteStore, seat: string, verb: string, key: string): { args_hash: string; answer_json: string } | undefined {
  return store.db.prepare('SELECT args_hash, answer_json FROM instance_idempotency WHERE seat = ? AND verb = ? AND key = ?').get(seat, verb, key) as
    | { args_hash: string; answer_json: string }
    | undefined;
}

export function memoInsert(store: SqliteStore, seat: string, verb: string, key: string, argsHash: string, answerJson: string, at: string): void {
  store.db
    .prepare('INSERT INTO instance_idempotency (seat, verb, key, args_hash, answer_json, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(seat, verb, key, argsHash, answerJson, at);
}
