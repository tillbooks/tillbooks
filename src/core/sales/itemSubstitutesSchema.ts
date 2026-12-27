/**
 * D03 US-D03.42, D00 US-D00.52 (row orders-swap, xref-substitute): what may stand in for an item. A leaf module, joined
 * into the applied schema by `core/store/schema.ts`. Every row carries `workspace_id` (§H-TENANT). Nothing here books.
 */
export const ITEM_SUBSTITUTE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS item_substitute (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  item_id             TEXT NOT NULL REFERENCES item(id),
  substitute_item_id  TEXT NOT NULL REFERENCES item(id),
  -- substitute | successor (SUBSTITUTE_KINDS in itemSubstitutes.ts, no CHECK).
  kind                TEXT NOT NULL,
  -- 1: each stands in for the other. Never for a successor.
  both_ways           INTEGER NOT NULL DEFAULT 0,
  -- First and last day it is offered; null is open.
  valid_from          TEXT,
  valid_to            TEXT,
  position            INTEGER NOT NULL,
  created_at          TEXT NOT NULL,
  created_by          TEXT,
  UNIQUE (workspace_id, item_id, substitute_item_id)
);
CREATE INDEX IF NOT EXISTS item_substitute_other_way ON item_substitute (workspace_id, substitute_item_id);
`;
