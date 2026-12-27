/**
 * G22 §13: a company's own steps, and the notes at a step. A leaf file (no imports), concatenated onto `SCHEMA_SQL`.
 * No figure and nothing on the money path. All three tables carry `workspace_id` (§H-TENANT).
 *
 *   - `checklist_own_step`: the step as the company planned it, for one template. Taken away means `removed_at`, never a
 *     DELETE, so a list of last year still names what it asked.
 *   - `checklist_run_own_step`: what one stored list asks. Copied when the step joins the list, so a later change of the
 *     plan never rewrites a step somebody already answered.
 *   - `checklist_item_note`: APPEND-ONLY. The newest row of a step in a list is its note, an empty text takes it away.
 */
export const CHECKLIST_OWN_STEP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS checklist_own_step (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  template_id    TEXT NOT NULL,
  title          TEXT NOT NULL,
  instruction    TEXT,
  -- The shipped step it stands behind; NULL: at the end, before the step that closes the period.
  after_item_id  TEXT,
  -- human | agent, as on a shipped step.
  owner_kind     TEXT NOT NULL,
  user_id        TEXT REFERENCES user(id),
  -- Days after the end of the period; NULL: no date.
  due_days       INTEGER,
  -- Month numbers, comma separated; NULL: every month.
  months         TEXT,
  holds_close    INTEGER NOT NULL DEFAULT 0,
  -- The first day a period may end on to carry the step.
  from_day       TEXT NOT NULL,
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_by     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  removed_at     TEXT
);

CREATE INDEX IF NOT EXISTS checklist_own_step_by_template
ON checklist_own_step (workspace_id, template_id);

CREATE TABLE IF NOT EXISTS checklist_run_own_step (
  run_item_id    TEXT PRIMARY KEY REFERENCES checklist_run_item(id),
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  run_id         TEXT NOT NULL REFERENCES checklist_run(id),
  step_id        TEXT NOT NULL REFERENCES checklist_own_step(id),
  title          TEXT NOT NULL,
  instruction    TEXT,
  after_item_id  TEXT,
  owner_kind     TEXT NOT NULL,
  user_id        TEXT REFERENCES user(id)
);

CREATE INDEX IF NOT EXISTS checklist_run_own_step_by_run
ON checklist_run_own_step (workspace_id, run_id);

CREATE TABLE IF NOT EXISTS checklist_item_note (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  run_id         TEXT NOT NULL REFERENCES checklist_run(id),
  item_id        TEXT NOT NULL,
  text           TEXT NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS checklist_item_note_by_item
ON checklist_item_note (workspace_id, run_id, item_id);

CREATE TRIGGER IF NOT EXISTS checklist_item_note_no_update
BEFORE UPDATE ON checklist_item_note
BEGIN
  SELECT RAISE(ABORT, 'checklist_item_note_append_only');
END;

CREATE TRIGGER IF NOT EXISTS checklist_item_note_no_delete
BEFORE DELETE ON checklist_item_note
BEGIN
  SELECT RAISE(ABORT, 'checklist_item_note_append_only');
END;
`;
