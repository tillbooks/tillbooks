/**
 * C01's three tables, kept in C01's own module and concatenated onto `SCHEMA_SQL` at the store, the
 * pattern A14/A19/A24/G00/C00/E00/B00/E03 established: a capability's DDL sits beside the code that
 * writes it, so concurrent capability branches never all edit one long string in `store/schema.ts`.
 *
 * Every row carries `workspace_id` (§H-TENANT). `deal.status` is the §H-ENUM `DEAL_STATUSES`
 * enforced by the engine, not a CHECK constraint (the single source of truth is `enums.ts`, the C00
 * pattern). The §H-FX trio (`value_minor`, `value_base_minor`, `fx_rate`) is frozen at capture:
 * only a `deals_update` patch naming `valueMinor` or `currency` may re-derive it, and read-time
 * math only ever touches the integer base (spec §4).
 *
 * `pipeline_stage.outcome` is NULL for an open stage or 'won'/'lost' for a terminal one: the flag
 * that lets a WORKSPACE decide which of its configurable stages closes a deal, while the derivation
 * itself (entering one forces `status`) stays fixed mechanism behind `markDeal` (spec §6b Fixed).
 *
 * NO `ON DELETE CASCADE`, deliberately, matching G00's schema rule: a careless DELETE must refuse
 * rather than silently take dependent rows with it. There is no hard-delete verb in C01 at all.
 */

export const DEALS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pipeline (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pipeline_stage (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  pipeline_id   TEXT NOT NULL REFERENCES pipeline(id),
  name          TEXT NOT NULL,
  sort          INTEGER NOT NULL DEFAULT 0,
  probability   INTEGER NOT NULL DEFAULT 0,
  outcome       TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

-- The board renders one pipeline's stages in sort order.
CREATE INDEX IF NOT EXISTS pipeline_stage_board
ON pipeline_stage (workspace_id, pipeline_id, sort);

CREATE TABLE IF NOT EXISTS deal (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  contact_id             TEXT NOT NULL REFERENCES contact(id),
  pipeline_id            TEXT NOT NULL REFERENCES pipeline(id),
  stage_id               TEXT NOT NULL REFERENCES pipeline_stage(id),
  title                  TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'open',
  probability            INTEGER NOT NULL,
  probability_overridden INTEGER NOT NULL DEFAULT 0,
  value_minor            INTEGER NOT NULL,
  currency               TEXT NOT NULL,
  value_base_minor       INTEGER NOT NULL,
  fx_rate                TEXT NOT NULL,
  expected_close_on      TEXT,
  lost_reason            TEXT,
  quote_id               TEXT REFERENCES document(id),
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);

-- The board read (deals_list, P5) filters one pipeline by status.
CREATE INDEX IF NOT EXISTS deal_board
ON deal (workspace_id, pipeline_id, status);

-- The per-contact drawer list, and the C00 merge re-point scan.
CREATE INDEX IF NOT EXISTS deal_contact
ON deal (workspace_id, contact_id);

-- D235 W1 (C01 US-C01.7, row prod-line): what a deal sells, the quote line whitelist (item, text, quantity in
-- thousandths, unit price in Rappen, VAT code). When a deal has lines its value is their net sum, and its quote
-- is seeded from them. Operational, never posted (D92).
CREATE TABLE IF NOT EXISTS deal_line (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  deal_id         TEXT NOT NULL REFERENCES deal(id),
  position        INTEGER NOT NULL,
  item_id         TEXT REFERENCES item(id),
  description     TEXT,
  quantity_milli  INTEGER NOT NULL,
  unit_price_minor INTEGER NOT NULL,
  tax_code        TEXT,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS deal_line_by_deal
ON deal_line (workspace_id, deal_id, position);

-- D235 W3 (C01 US-C01.12, row deal-history): who changed what on a deal and when, APPEND-ONLY (no verb
-- updates or deletes a row). One row per changed field: stage, value, probability, expected close, contact,
-- title, status, archive. The timeline (contact_activity) stays the narrative; this is the field trail.
CREATE TABLE IF NOT EXISTS deal_history (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  deal_id       TEXT NOT NULL REFERENCES deal(id),
  verb          TEXT NOT NULL,
  field         TEXT NOT NULL,
  from_value    TEXT,
  to_value      TEXT,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS deal_history_by_deal
ON deal_history (workspace_id, deal_id, at);

CREATE TRIGGER IF NOT EXISTS deal_history_no_update
BEFORE UPDATE ON deal_history
BEGIN
  SELECT RAISE(ABORT, 'deal_history is append-only');
END;

CREATE TRIGGER IF NOT EXISTS deal_history_no_delete
BEFORE DELETE ON deal_history
BEGIN
  SELECT RAISE(ABORT, 'deal_history is append-only');
END;
`;

/**
 * D235 W3 (C01 US-C01.9 deal-closed-at, US-C01.11 deal-archive): additive columns on `deal`, spread into the
 * store's `ADDITIVE_COLUMNS`. `closed_at` is the won or lost day `deals_mark` writes (a reopen clears it);
 * generation 24 fills it once for a deal closed before it. `archived_at` hides a deal from the board and the
 * open forecast; NULL is not archived, so no backfill.
 */
export const DEALS_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'deal', column: 'closed_at', ddl: 'closed_at TEXT' },
  { table: 'deal', column: 'archived_at', ddl: 'archived_at TEXT' },
  // US-C01.10 (deal-labels): the deal's labels, a JSON array of trimmed texts; NULL is none.
  { table: 'deal', column: 'labels', ddl: 'labels TEXT' },
  // US-C01.15 (pipe-archive): an archived pipeline leaves the picker, an archived stage the board. NULL: active.
  { table: 'pipeline', column: 'archived_at', ddl: 'archived_at TEXT' },
  { table: 'pipeline_stage', column: 'archived_at', ddl: 'archived_at TEXT' },
  // D235 W5, the Add now off rows (each NULL keeps today's behaviour, D172):
  // US-C01.10 (deal-owner, deal-participants, deal-source): the workspace member who owns the deal, the persons
  // of the deal's company (a JSON array of contact ids) and the source from `deals.sources`.
  { table: 'deal', column: 'owner_id', ddl: 'owner_id TEXT' },
  { table: 'deal', column: 'participant_ids', ddl: 'participant_ids TEXT' },
  { table: 'deal', column: 'source', ddl: 'source TEXT' },
  // US-C01.19 (deal-merge): the survivor a merged deal points to; NULL when never merged.
  { table: 'deal', column: 'merged_into', ddl: 'merged_into TEXT' },
  // US-C01.15 (pipe-weighted): 0 shows the pipeline unweighted on the board and in C03; NULL or 1 is weighted.
  { table: 'pipeline', column: 'weighted', ddl: 'weighted INTEGER' },
  // US-C01.16 (lead-inbox): 1 marks the one pipeline that is the lead inbox (a list, not a board); NULL is not.
  { table: 'pipeline', column: 'is_lead_inbox', ddl: 'is_lead_inbox INTEGER' },
  // US-C01.15 (pipe-rot): a card idle longer than this many days in the stage is marked; NULL is off.
  { table: 'pipeline_stage', column: 'rot_days', ddl: 'rot_days INTEGER' },
  // US-C01.20 (act-types): the label of an own activity type beside the stored base kind; NULL is the kind's own.
  { table: 'contact_activity', column: 'type_label', ddl: 'type_label TEXT' },
];
