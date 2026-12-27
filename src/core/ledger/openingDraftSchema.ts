/**
 * A04 (US-A04.9, ob-draft): the opening position somebody is still typing. Its own leaf file (no imports) so
 * `store/schema.ts` can concatenate it, the `paidMarkSchema.ts` precedent. The verbs live in `./openingDraft.ts`.
 *
 * One row per workspace, because a book starts once: moving the day moves the draft and never leaves a second one
 * behind. It books nothing and no report reads it. `revision` counts the saves of this row; together with the id it is
 * the version a caller sends back, so a draft that was deleted and typed anew never answers to the old one.
 * `lines_json` holds what was typed, in its order: `[{ accountId, debitMinor, creditMinor }]`.
 */
export const OPENING_DRAFT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS opening_draft (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL UNIQUE REFERENCES workspace(id),
  revision              INTEGER NOT NULL,
  as_of                 TEXT NOT NULL,
  lines_json            TEXT NOT NULL,
  difference_account_id TEXT,
  reference             TEXT,
  description           TEXT,
  saved_by              TEXT NOT NULL,
  saved_at              TEXT NOT NULL
);
`;
