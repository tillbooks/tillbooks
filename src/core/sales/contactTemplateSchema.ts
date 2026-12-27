/**
 * C00 US-C00.40: the table of the templates for new customers, beside the code that writes it (`./contactTemplates.ts`).
 *
 * One row per template and its values as one JSON object, keyed by the `create_contact` field each fills, so a field that
 * joins `CONTACT_TEMPLATE_FIELDS` needs no column here. No contact points at a row: the values are copied at creation.
 * One name per company, whatever its case (NOCASE knows the ASCII letters; the engine compares the others).
 */
export const CONTACT_TEMPLATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS contact_template (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  name          TEXT NOT NULL,
  values_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS contact_template_by_name
ON contact_template (workspace_id, name COLLATE NOCASE);
`;
