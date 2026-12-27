/**
 * D278.7, M01 US-M01.9: THE INSTANCE TABLE, the layer above the workspaces.
 *
 * `instance_setting` holds one row per instance key a person changed; a key with no row reads its default
 * (`./registry.ts`), which is today's behaviour, so an install that never touched the table behaves exactly as
 * before. `instance_setting_change` is the append-only instance log: every accepted set or reset with the old and
 * the new value, the actor, the right the write ran under (`file_holder` or `instance_admins`), an optional reason
 * and when. For `instance.admins`, `agents_json` lists the entries that were AGENT identities when the person wrote
 * the list (D304 point 3): an agent is an instance admin only when a person named it as one, and this is the record
 * that they did. An entry that became an agent identity after it was named is void (`./admin.ts`).
 * `instance_idempotency` is the replay memo of a keyed write, scoped to the calling seat, so two seats that send the
 * same key never share an answer. A refusal is never stored there. `roles_json` names the instance roles the writer
 * held (NULL for the file holder, and on every row from before M01 R1).
 *
 * M01 R1 (US-M01.46): `instance_role` holds the custom roles (the built-in `instance_admin` has no row),
 * `instance_role_assignment` every entry that is not an open-ended e-mail line of `instance.admins` (a closed entry
 * keeps its row, `removed_at` set), and `instance_role_change` is the append-only role log. `match_by` already admits
 * the identifiers slice R2 matches by; R1 matches by `email` only (`./match.ts`).
 *
 * STORE-WIDE, LIKE `user` AND `workspace`, AND THAT IS NOT AN §H-TENANT LAPSE: the instance is not tenant data.
 * None of the six tables has a `workspace_id` or references a workspace, no workspace verb reads or writes them,
 * and only this folder names them (`test/instance/instance-guard.test.mjs`). A company's own settings stay in
 * `workspace_setting`, behind its own tenant predicate.
 *
 * Plain `CREATE ... IF NOT EXISTS`, appended to the applied schema by `src/core/store/schema.ts`, so every open
 * creates them and no schema generation moves: a missing row is the default and an older runtime ignores the
 * tables (the `GROUP_SCHEMA_SQL` precedent). The triggers call no app-defined function, so any other opener of
 * the file (an older runtime, the sqlite3 CLI) reads them as before.
 */

export const INSTANCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS instance_setting (
  key         TEXT NOT NULL PRIMARY KEY,
  value_json  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instance_setting_change (
  id             TEXT NOT NULL PRIMARY KEY,
  key            TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('set', 'reset')),
  old_value_json TEXT,
  new_value_json TEXT,
  actor          TEXT NOT NULL,
  admin_by       TEXT NOT NULL CHECK (admin_by IN ('file_holder', 'instance_admins')),
  reason         TEXT,
  agents_json    TEXT,
  at             TEXT NOT NULL,
  roles_json     TEXT
);
CREATE INDEX IF NOT EXISTS instance_setting_change_by_key ON instance_setting_change (key, at);

CREATE TRIGGER IF NOT EXISTS instance_setting_change_no_update
BEFORE UPDATE ON instance_setting_change
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS instance_setting_change_no_delete
BEFORE DELETE ON instance_setting_change
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TABLE IF NOT EXISTS instance_idempotency (
  seat        TEXT NOT NULL,
  verb        TEXT NOT NULL,
  key         TEXT NOT NULL,
  args_hash   TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  at          TEXT NOT NULL,
  PRIMARY KEY (seat, verb, key)
);

CREATE TABLE IF NOT EXISTS instance_role (
  id          TEXT NOT NULL PRIMARY KEY,
  name        TEXT NOT NULL,
  rights_json TEXT NOT NULL,
  views_json  TEXT,
  retired_at  TEXT,
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instance_role_assignment (
  id          TEXT NOT NULL PRIMARY KEY,
  role_id     TEXT NOT NULL,
  match_by    TEXT NOT NULL CHECK (match_by IN ('email', 'user_id', 'subject')),
  match_value TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  until       TEXT,
  assigned_at TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  removed_at  TEXT,
  removed_by  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS instance_role_assignment_live
  ON instance_role_assignment (role_id, match_by, match_value) WHERE removed_at IS NULL;

CREATE TABLE IF NOT EXISTS instance_role_change (
  id          TEXT NOT NULL PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('define', 'redefine', 'retire', 'assign', 'unassign')),
  role_id     TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT,
  actor       TEXT NOT NULL,
  admin_by    TEXT NOT NULL CHECK (admin_by IN ('file_holder', 'instance_admins', 'instance_role')),
  roles_json  TEXT,
  reason      TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS instance_role_change_by_role ON instance_role_change (role_id);

CREATE TRIGGER IF NOT EXISTS instance_role_change_no_update
BEFORE UPDATE ON instance_role_change
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;

CREATE TRIGGER IF NOT EXISTS instance_role_change_no_delete
BEFORE DELETE ON instance_role_change
BEGIN
  SELECT RAISE(ABORT, 'append_only');
END;
`;

/** Every table of the instance level: none carries a `workspace_id`, and only `src/core/instance/` names them. */
export const INSTANCE_TABLES = [
  'instance_setting',
  'instance_setting_change',
  'instance_idempotency',
  'instance_role',
  'instance_role_assignment',
  'instance_role_change',
] as const;

/** Columns a later slice added to a table above, for a file that already holds it (`ADDITIVE_COLUMNS`). */
export const INSTANCE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // US-M01.46: the instance roles the writer of a setting held. NULL on every row from before.
  { table: 'instance_setting_change', column: 'roles_json', ddl: 'roles_json TEXT' },
];
