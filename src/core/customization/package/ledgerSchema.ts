/**
 * G24 K1 (US-G24.3, D305): THE CONFIGURATION LEDGER's table.
 *
 * One append-only row per configuration write, whatever the area: a setting, a form layout, a custom field
 * definition, a saved view, an automation rule, a document template. The per-area records stay as they are
 * (`workspace_setting_change`, `form_layout_change`, `config_apply_log`, the A03 chain); this table is additive and
 * names the per-area row where one exists (`area_row_id`).
 *
 * The rows of one act share a `change_set` (`cs_...`), ordered by `seq`. `before_json` and `after_json` are the
 * object's state as JSON (null: nothing stored, the default or no object). Nothing ever updates or deletes a row
 * (the two triggers), so a revert is a NEW change set (`source = 'revert'`, `source_ref` the change set it takes
 * back), never an edit of the old one.
 *
 * Additive: a new table riding SCHEMA_SQL (IF NOT EXISTS), nothing existing changes shape, so `SCHEMA_GENERATION`
 * does not move. An older build that opens the book writes no row for its own changes; that is safe because the
 * revert compares the LIVE value with a row's `after_json` before it writes, never the ledger with itself.
 */

export const CONFIG_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS config_change (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  change_set        TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  area              TEXT NOT NULL CHECK (area IN ('settings', 'forms', 'fields', 'views', 'automations', 'templates')),
  object            TEXT NOT NULL,
  op                TEXT NOT NULL CHECK (op IN ('set', 'reset', 'create', 'update', 'delete', 'archive', 'unarchive', 'confirm', 'draft', 'enable', 'disable', 'default')),
  before_json       TEXT,
  after_json        TEXT,
  actor             TEXT NOT NULL,
  seat              TEXT NOT NULL CHECK (seat IN ('person', 'agent', 'plugin', 'system')),
  source            TEXT NOT NULL CHECK (source IN ('direct', 'package', 'revert', 'automation')),
  source_ref        TEXT,
  package_name      TEXT,
  vorschlag         TEXT,
  slider_set_by     TEXT,
  overwrote         TEXT,
  area_row_id       TEXT,
  reason            TEXT NOT NULL,
  at                TEXT NOT NULL,
  UNIQUE (workspace_id, change_set, seq)
);
CREATE INDEX IF NOT EXISTS config_change_by_object ON config_change (workspace_id, object, at);
CREATE INDEX IF NOT EXISTS config_change_by_set ON config_change (workspace_id, change_set, seq);
CREATE TRIGGER IF NOT EXISTS config_change_no_update
  BEFORE UPDATE ON config_change
  BEGIN SELECT RAISE(ABORT, 'config_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS config_change_no_delete
  BEFORE DELETE ON config_change
  BEGIN SELECT RAISE(ABORT, 'config_change is append-only'); END;
-- K1C-9 (ruling R27): the per-book key of the ledger's keyed digests (an automation rule's input template is recorded
-- as an HMAC under it, never as text and never as a bare hash a reader could confirm a guess against). Random, made on
-- first use, held in the book, in no package and no read verb; an environment copy randomises it (landscape SECRET_COLUMNS).
CREATE TABLE IF NOT EXISTS config_ledger_key (
  workspace_id      TEXT PRIMARY KEY REFERENCES workspace(id),
  secret            TEXT NOT NULL,
  created_at        TEXT NOT NULL
);
`;
