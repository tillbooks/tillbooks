/**
 * G00's three tables (data model §DG), kept in G00's own module, plus the two per-person preference
 * tables D178 point 7 added (spec §10, `./prefs.ts`).
 *
 * The pattern A14 established and A24 followed: the DDL a capability writes sits beside the code that
 * writes it, and concurrent capability branches do not all edit one long string in `store/schema.ts`.
 * The store concatenates this onto `SCHEMA_SQL`.
 *
 * NO CHECK CONSTRAINT ON `type` OR `layout`, matching the §D0 convention the core schema states: the
 * enum lives at the single §H-ENUM source of truth (`fields.ts` / `views.ts`), so adding a tenth field
 * type is one edit in one file with no migration. A CHECK here would be a second enumeration point,
 * which is exactly what §6b forbids.
 *
 * WHY `custom_field_value` KEYS ON `field_def_id` AND NOT ON (`entity_kind`, `key`). A def's `key` is
 * editable prose; its id is not. Keying the value on the id means renaming a field's label, or
 * re-defining it to add an option, never orphans a single stored value, and the FK makes "a value
 * whose def vanished" unrepresentable rather than merely unlikely.
 *
 * THE VALUES OF AN ARCHIVED DEF ARE NOT DELETED AND THERE IS NO CASCADE ANYWHERE IN HERE. Archiving is
 * a flag on the def. `ON DELETE CASCADE` would turn a future, careless `DELETE FROM custom_field_def`
 * into silent data loss across every record in the workspace, and this ledger does not delete user
 * data casually (§4). A def is archived, never deleted, and the FK enforces that by refusing.
 */

export const CUSTOMIZATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS custom_field_def (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  -- An OP3 registry id (core/customization/entities.ts). Not a CHECK: the registry is the enum.
  entity_kind   TEXT NOT NULL,
  -- The stable machine name, unique per (workspace, entity_kind). Never renamed: rename the label.
  key           TEXT NOT NULL,
  -- { "de-CH": "Segment", "en": "Segment" }. JSON, because a label is per-locale and a column is not.
  label_i18n    TEXT NOT NULL,
  type          TEXT NOT NULL,
  -- JSON array for select/multiselect, NULL otherwise.
  options       TEXT,
  -- K0 fix-field-options: the options a define dropped while stored values still held them (JSON array, NULL
  -- when none). Kept so the records keep and show their value; never offered for a new value.
  retired_options TEXT,
  required      INTEGER NOT NULL DEFAULT 0,
  -- JSON-encoded, so NULL ("no default") and the literal null are distinguishable.
  default_value TEXT,
  sort          INTEGER NOT NULL DEFAULT 0,
  archived      INTEGER NOT NULL DEFAULT 0,
  -- P8: a def written by the 'agent' actor lands here as 1 and is invisible until confirm_field.
  draft         INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS custom_field_def_key
ON custom_field_def (workspace_id, entity_kind, key);

CREATE TABLE IF NOT EXISTS custom_field_value (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  field_def_id  TEXT NOT NULL REFERENCES custom_field_def(id),
  -- Denormalised from the def so a read for one record is one indexed query and never a join.
  entity_kind   TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  -- JSON-encoded in every case, so a typed value round-trips without a per-type column.
  value         TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS custom_field_value_one
ON custom_field_value (field_def_id, entity_id);

CREATE INDEX IF NOT EXISTS custom_field_value_by_record
ON custom_field_value (workspace_id, entity_kind, entity_id);

CREATE TABLE IF NOT EXISTS saved_view (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  entity_kind   TEXT NOT NULL,
  name          TEXT NOT NULL,
  -- NULL means WORKSPACE-SHARED and is the whole access rule: a shared view needs
  -- manage_saved_views to write, a personal one belongs to the actor named here.
  owner_actor   TEXT,
  filters       TEXT NOT NULL,
  sort          TEXT NOT NULL,
  columns       TEXT NOT NULL,
  layout        TEXT NOT NULL,
  is_default    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  -- US-G00.17: the table of the Studio the view belongs to. NULL: a view of the kind's list verb (savedViewId).
  table_id      TEXT,
  -- The columns' widths in px, JSON. NULL: none is set.
  widths        TEXT
);

CREATE INDEX IF NOT EXISTS saved_view_by_kind
ON saved_view (workspace_id, entity_kind);

-- D178 point 7, the per-person preferences (G00 spec §10, ./prefs.ts). ONE ROW PER OVERRIDE: a
-- preference with no row reads its registry default (./prefDefs/), so a later build's new default
-- reaches every person who kept the default. Keyed by the session ACTOR, never by an input, the
-- saved_view.owner_actor rule. Shape only: SCHEMA_GENERATION stays, because an older build that
-- ignores these tables shows the defaults, which is harmless for a look or an arrangement.
--
-- person_pref: a 'person'-scope value, one per actor across every workspace of the book (a theme
-- follows a Treuhänder across mandates). NO workspace_id, deliberately: the actor is the book-wide
-- identity user.actor_id holds, and the registry admits only look-and-arrangement defs here.
CREATE TABLE IF NOT EXISTS person_pref (
  actor       TEXT NOT NULL,
  key         TEXT NOT NULL,
  -- JSON-encoded in every case, so a scalar and a structured value round-trip in one column.
  value_json  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (actor, key)
);

-- person_workspace_pref: a 'workspace'-scope value, one per actor per workspace (the rail arrangement
-- of one mandate, D178 point 6). §H-TENANT on every statement; travels with its workspace in a backup.
CREATE TABLE IF NOT EXISTS person_workspace_pref (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  actor        TEXT NOT NULL,
  key          TEXT NOT NULL,
  value_json   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, actor, key)
);

-- G23 (D230), the form layouts (layer 3, ./forms/layouts.ts). ONE ROW PER CUSTOMIZED FORM: a kind with no
-- row reads its code definition (./forms/defs.ts), so a later build's new group reaches every workspace (U1).
-- layout_json is the canonical layout { order, hidden, required, prefill }; a layout equal to the code
-- default is never stored. Shape only: an older build ignores the table and shows the standard form.
CREATE TABLE IF NOT EXISTS form_layout (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  entity_kind  TEXT NOT NULL,
  layout_json  TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  updated_by   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, entity_kind)
);

-- The history: one append-only row per accepted set or reset, from what to what, who, how.
CREATE TABLE IF NOT EXISTS form_layout_change (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  entity_kind       TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('set', 'reset')),
  old_json          TEXT,
  new_json          TEXT,
  reason            TEXT NOT NULL,
  actor             TEXT NOT NULL,
  at                TEXT NOT NULL,
  seat              TEXT NOT NULL,
  via               TEXT NOT NULL,
  capability        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS form_layout_change_by_kind ON form_layout_change (workspace_id, entity_kind, at);
CREATE TRIGGER IF NOT EXISTS form_layout_change_no_update
  BEFORE UPDATE ON form_layout_change
  BEGIN SELECT RAISE(ABORT, 'form_layout_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS form_layout_change_no_delete
  BEFORE DELETE ON form_layout_change
  BEGIN SELECT RAISE(ABORT, 'form_layout_change is append-only'); END;

-- G23 (D230), the configuration package's apply log (./package/package.ts): one append-only row per apply that
-- changed something, naming the package, the preview it was applied from and the counts.
CREATE TABLE IF NOT EXISTS config_apply_log (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  package_sha256 TEXT NOT NULL,
  preview_sha256 TEXT NOT NULL,
  meta_id        TEXT,
  applied        INTEGER NOT NULL,
  counts_json    TEXT NOT NULL,
  reason         TEXT NOT NULL,
  actor          TEXT NOT NULL,
  at             TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS config_apply_log_no_update
  BEFORE UPDATE ON config_apply_log
  BEGIN SELECT RAISE(ABORT, 'config_apply_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS config_apply_log_no_delete
  BEFORE DELETE ON config_apply_log
  BEGIN SELECT RAISE(ABORT, 'config_apply_log is append-only'); END;
`;
