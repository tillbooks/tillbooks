/**
 * G04 data freedom: the one new table, `backups`, kept in G04's own module and concatenated onto
 * `SCHEMA_SQL` at the store (the A14/E00/G00 pattern: a capability's DDL sits beside the code that
 * writes it, so concurrent capability branches never all edit one long string in `store/schema.ts`).
 *
 * `backups` is a REGISTRY, not a ledger: one row per produced artifact (an export or a backup), each
 * in a terminal `status` (`complete` / `failed`), never mutated after it is written (spec §4). Every
 * row carries `workspace_id` (§H-TENANT), so `list_backups` is fenced to the one workspace the same
 * way every other read model is. The artifact bytes live on disk as a `.tillbackup` / `.tillexport`
 * bundle directory; `storage_ref` is that directory's path. The row records only the metadata a
 * history list and a verify need: the format, the top-level artifact hash, the byte size, the schema
 * and till versions the artifact was written under, and the per-table manifest as JSON.
 *
 * The primary key is `id` and the table is workspace_id-scoped, which is what OP3 registers `backup`
 * as an entity_kind against (`core/customization/entities.ts`): a custom field (a "Reason" select, a
 * "Keep until" date, spec §6b) hangs off a backup row exactly like any other entity kind's fields.
 */

export const DATA_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS backups (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  -- 'export' (a .tillexport jsonl_bundle) or 'backup' (a .tillbackup sqlite_snapshot). The enum's
  -- home is BACKUP_KINDS in core/data/portability.ts (the D0 convention: no CHECK here).
  kind           TEXT NOT NULL,
  -- 'jsonl_bundle' or 'sqlite_snapshot'. Single-sourced as BACKUP_FORMATS in the same module.
  format         TEXT NOT NULL,
  -- The artifact bundle DIRECTORY path (a .tillbackup/ or .tillexport/). Node ships no archiver, so
  -- an artifact is a hashable directory, not a single archive file (spec §0a.5).
  storage_ref    TEXT NOT NULL,
  -- The top-level artifact hash: sha256 of data.sqlite for a backup, of the concatenated manifest for
  -- an export. Re-hashed on write (create) and re-checked on read (verify), the E00 discipline.
  sha256         TEXT NOT NULL,
  -- The hash of the payroll file a backup carries (NULL: none, or a backup taken before 22.12.2026). An agent's restore
  -- takes that file only when it is still the recorded one (D258); no list names it.
  payroll_sha256 TEXT,
  byte_size      INTEGER NOT NULL,
  -- The SCHEMA_GENERATION the artifact was written under. Restore requires an EXACT match (spec
  -- §0a.6): loading unmigrated money rows into the live store would be a filing-grade defect.
  schema_version INTEGER NOT NULL,
  till_version   TEXT NOT NULL,
  -- JSON: { <table>: { rowCount, sha256 } }. The per-table manifest verify sanity-checks against.
  table_manifest TEXT NOT NULL,
  -- 'complete' or 'failed'. A failed run persists the reason inline rather than being recorded as a
  -- silent complete (spec US-G04.2 error path). Single-sourced as BACKUP_STATUSES.
  status         TEXT NOT NULL,
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  -- The last check of the artifact (check_backup): 'intact', or the refusal verify_backup answered. NULL: never checked.
  checked_at     TEXT,
  checked_by     TEXT,
  check_result   TEXT,
  -- The day a backup by the schedule was made for (YYYY-MM-DD, the company's zone), 'ahead' when the clock was wrong; NULL: somebody asked for it.
  due_on         TEXT
);

-- The history list read model (list_backups) is "this workspace's artifacts, newest first".
CREATE INDEX IF NOT EXISTS backups_workspace
ON backups (workspace_id, created_at);

-- G04 item 18: what an agent might do on its own in the company a backup was taken of, switched off by the restore and
-- waiting for a person. 'setting' (ref the key, was_json its stored value), 'autobook' (ref the revoked grant of a booking
-- rule), 'dial' (ref the capability), 'grounding' (ref the contact), 'automation' (a rule),
-- 'schedule' (a Dauerbuchung that posts), 'series' (a Serie that issues): the last three unless a person proved to have written them. A row is settled once and never deleted: 'on' or 'left_off'.
-- A person who opens a right again writes a NEW row.
CREATE TABLE IF NOT EXISTS restored_agent_power (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  kind         TEXT NOT NULL CHECK (kind IN ('setting', 'autobook', 'schedule', 'series', 'dial', 'grounding', 'automation')),
  ref          TEXT NOT NULL,
  was_json     TEXT,
  created_at   TEXT NOT NULL,
  settled_at   TEXT,
  settled_as   TEXT CHECK (settled_as IN ('on', 'left_off')),
  settled_by   TEXT,
  -- Switched on with another value than the backup had: that value (a setting's, a ceiling, a rhythm).
  settled_json TEXT,
  -- Why the last try to switch it on was refused ({error, reason?, at}); the row stays open.
  refused_json TEXT,
  -- A right opened again: the row the restore wrote for it, and the newest grant or schedule at that moment (a later one closes this row).
  reopens      TEXT,
  seen_ref     TEXT,
  CHECK ((settled_at IS NULL) = (settled_as IS NULL))
);

CREATE INDEX IF NOT EXISTS restored_agent_power_open
ON restored_agent_power (workspace_id, settled_at);

CREATE TRIGGER IF NOT EXISTS restored_agent_power_no_delete
BEFORE DELETE ON restored_agent_power
BEGIN
  SELECT RAISE(ABORT, 'restored_agent_power rows are settled, never deleted');
END;

CREATE TRIGGER IF NOT EXISTS restored_agent_power_frozen
BEFORE UPDATE ON restored_agent_power
WHEN OLD.settled_at IS NOT NULL OR NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.kind IS NOT OLD.kind
  OR NEW.ref IS NOT OLD.ref OR NEW.was_json IS NOT OLD.was_json OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'restored_agent_power: only the settling may be written, once');
END;

-- Why the last scheduled backup did not work out, one row per company (backupSchedule.ts): the reason to show and the time
-- the next attempt waits for. Whether a day has its backup is asked of \`backups.due_on\`, never here. A log of this computer.
CREATE TABLE IF NOT EXISTS backup_schedule_failure (
  workspace_id   TEXT PRIMARY KEY REFERENCES workspace(id),
  due_on         TEXT NOT NULL,
  error_code     TEXT NOT NULL,
  attempts       INTEGER NOT NULL,
  first_at       TEXT NOT NULL,
  last_at        TEXT NOT NULL
);
`;
