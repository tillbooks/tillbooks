/**
 * B04's two tables, kept in B04's own module and concatenated onto `SCHEMA_SQL` at the store, the
 * pattern A14/A19/A24/G00/C00/E00/B00/B01 established: a capability's DDL sits beside the code that
 * writes it, so concurrent capability branches never all edit one long string in `store/schema.ts`.
 *
 * NO CHECK CONSTRAINT on `period`, `status` or `kind`, matching the §D0 convention: all three enums
 * live at the single §H-ENUM source (`enums.ts`), validated at the verb boundary.
 *
 * `retainer_draws` IS APPEND-ONLY (§H-AUDIT spirit): a correction is a compensating row, never an
 * UPDATE, and there is no `ON DELETE CASCADE` anywhere. The partial UNIQUE index
 * `retainer_draw_fee_once` is the §H-IDEMPOTENT correctness floor for US-B04.2: at most ONE `fee`
 * draw per (retainer, period), so a period can be invoiced exactly once. Amounts are integer Rappen;
 * `minutes` is the rollover conservation currency (US-B04.5), tracked in minutes so no rounding
 * compounds across periods. B04 POSTS NOTHING: `invoice_id`/`invoice_line_id` reference the A11 draft
 * A11 -> A02 own, read here for status display only (P3).
 */

export const RETAINER_SCHEMA_SQL = `
-- B04: the mandate agreement. status is draft|active|ended (validated in enums.ts, never a CHECK);
-- create mints 'active' directly, close moves it to 'ended'. period is monthly|quarterly. fee_rappen
-- is the stored Pauschale (never derived). included_hours/cap_rappen are the coverage/value ceilings;
-- rollover decides whether unused coverage carries into the next period. B04 owns no posting.
CREATE TABLE IF NOT EXISTS retainer (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  contact_id     TEXT NOT NULL REFERENCES contact(id),
  project_id     TEXT REFERENCES project(id),
  period         TEXT NOT NULL,
  fee_rappen     INTEGER NOT NULL,
  included_hours INTEGER NOT NULL DEFAULT 0,
  cap_rappen     INTEGER,
  rollover       INTEGER NOT NULL DEFAULT 0,
  currency       TEXT NOT NULL DEFAULT 'CHF',
  starts_on      TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  tax_code       TEXT,
  fee_item_id    TEXT REFERENCES item(id),
  fee_timing     TEXT,
  overuse        TEXT,
  rollover_max_minutes INTEGER,
  cap_mode       TEXT,
  ends_on        TEXT,
  notice_days    INTEGER,
  name           TEXT,
  fee_text       TEXT,
  due_days       INTEGER,
  included_minutes INTEGER,
  pending_change TEXT
);

-- retainer_list and run_due scan by workspace, status and contact.
CREATE INDEX IF NOT EXISTS retainer_by_status
ON retainer (workspace_id, status, contact_id);

-- B04: the append-only drawdown ledger. kind is fee|time|carryover_in|carryover_out (enums.ts).
-- A 'fee' row records the period's Pauschale invoice; a 'time' row records a covered or overage
-- portion of a B01 entry (invoice_line_id NULL when covered by the fee, set when it is an overage
-- line); carryover_out closes a period's unused minutes and the matching carryover_in opens the next.
-- amount_rappen is integer Rappen; the FX trio (currency/amount_base_rappen/fx_rate) is set only on a
-- foreign-currency draw (§H-FX). A correction is a compensating row, never an UPDATE.
CREATE TABLE IF NOT EXISTS retainer_draws (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  retainer_id       TEXT NOT NULL REFERENCES retainer(id),
  period_key        TEXT NOT NULL,
  kind              TEXT NOT NULL,
  time_entry_id     TEXT REFERENCES time_entry(id),
  minutes           INTEGER NOT NULL DEFAULT 0,
  amount_rappen     INTEGER NOT NULL DEFAULT 0,
  currency          TEXT,
  amount_base_rappen INTEGER,
  fx_rate           TEXT,
  invoice_id        TEXT,
  invoice_line_id   TEXT,
  created_at        TEXT NOT NULL,
  worked_period_key TEXT,
  fee_timing        TEXT,
  draft_seq         INTEGER
);

-- The burn-down read model and the carryover lookup filter by (retainer, period, kind).
CREATE INDEX IF NOT EXISTS retainer_draws_by_period
ON retainer_draws (workspace_id, retainer_id, period_key, kind);

-- US-B04.2 correctness floor: at most ONE fee draw per (retainer, period, draft_seq). The index itself
-- (retainer_draw_fee_once_live) rides ADDITIVE_INDEXES, because it reads draft_seq (critic 0424,
-- generation 27 drops the narrower retainer_draw_fee_once): a deleted or cancelled Mandat draft is
-- VOIDED by one append-only void row carrying its invoice_id, and the period's next draft takes
-- draft_seq = the number of its voided fee draws, so a period is billed again exactly once.

-- Critic 0424 (finding 1): the LIVE draws, every reader's source. A row whose invoice carries a void
-- marker (its draft was deleted or cancelled) is gone from every sum and every once-only check, while
-- the row itself stays (append-only). The marker rows themselves are not live either.
CREATE VIEW IF NOT EXISTS retainer_draws_live AS
SELECT d.* FROM retainer_draws d
 WHERE d.kind <> 'void'
   AND (d.invoice_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM retainer_draws v
         WHERE v.kind = 'void' AND v.workspace_id = d.workspace_id AND v.invoice_id = d.invoice_id));

-- D234 W1 (US-B04.19): the time settlement of a period, at most ONE per (retainer, period). Under
-- fee_timing 'arrears' the fee draw of a period settles its own time (a fee draw with fee_timing NULL);
-- under 'advance' the fee bills at the period's start and the period's time is settled later, on the
-- next period's invoice (or a time-only one), recorded here. invoice_id is NULL when nothing was billed
-- (all time covered). Append-only: the unique index is the no-double-billing floor of the time half.
CREATE TABLE IF NOT EXISTS retainer_time_settlement (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  retainer_id  TEXT NOT NULL REFERENCES retainer(id),
  period_key   TEXT NOT NULL,
  invoice_id   TEXT,
  created_at   TEXT NOT NULL,
  draft_seq    INTEGER
);

-- Critic 0424: the once-only floor of the time half is retainer_time_settled_once_live (ADDITIVE_INDEXES,
-- with draft_seq, generation 27 drops the narrower index); the live settlements exclude a voided draft's.
CREATE VIEW IF NOT EXISTS retainer_time_settlement_live AS
SELECT s.* FROM retainer_time_settlement s
 WHERE s.invoice_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM retainer_draws v
         WHERE v.kind = 'void' AND v.workspace_id = s.workspace_id AND v.invoice_id = s.invoice_id);

-- D234 W1 (US-B04.14): the run log, one row per (retainer, period): the last outcome of drafting it
-- (drafted | failed), the refusal code of a failure, the invoice of a success. A failure that clears on a
-- later run (or a period billed by hand) settles its row to 'drafted'. Not money: a status read model.
CREATE TABLE IF NOT EXISTS retainer_run (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  retainer_id  TEXT NOT NULL REFERENCES retainer(id),
  period_key   TEXT NOT NULL,
  outcome      TEXT NOT NULL,
  error_code   TEXT,
  invoice_id   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS retainer_run_once
ON retainer_run (retainer_id, period_key);
`;

/**
 * D234 slice W0: the columns B04 added after its tables first shipped, spread into the store's
 * `ADDITIVE_COLUMNS` so an existing database gains them on open (nullable, so every row from before
 * reads as it did: no code, no item, worked in its own period).
 *
 *  - `retainer.tax_code` (US-B04.6): the Mandat's own VAT code, required in a VAT-registered book.
 *  - `retainer.fee_item_id` (US-B04.7): the item the fee line carries, so A11 books its revenue account.
 *  - `retainer_draws.worked_period_key` (US-B04.12): set on a Nachtrag, the period a late entry was
 *    worked in, when it draws into a later period than its own.
 */
export const RETAINER_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'retainer', column: 'tax_code', ddl: 'tax_code TEXT' },
  { table: 'retainer', column: 'fee_item_id', ddl: 'fee_item_id TEXT REFERENCES item(id)' },
  { table: 'retainer_draws', column: 'worked_period_key', ddl: 'worked_period_key TEXT' },
  // D234 W1. Every column is nullable, so a row from before reads as today's behaviour (NULL = the default).
  { table: 'retainer', column: 'fee_timing', ddl: 'fee_timing TEXT' }, // US-B04.19: arrears | advance
  { table: 'retainer', column: 'overuse', ddl: 'overuse TEXT' }, // US-B04.21: bill | carry
  { table: 'retainer', column: 'rollover_max_minutes', ddl: 'rollover_max_minutes INTEGER' }, // US-B04.21
  { table: 'retainer', column: 'cap_mode', ddl: 'cap_mode TEXT' }, // US-B04.22: coverage | ceiling
  { table: 'retainer', column: 'ends_on', ddl: 'ends_on TEXT' }, // US-B04.20: the agreed last day
  { table: 'retainer', column: 'notice_days', ddl: 'notice_days INTEGER' }, // US-B04.20: the agreed notice
  { table: 'retainer', column: 'name', ddl: 'name TEXT' }, // US-B04.15
  { table: 'retainer', column: 'fee_text', ddl: 'fee_text TEXT' }, // US-B04.15, with a {Periode} placeholder
  { table: 'retainer', column: 'due_days', ddl: 'due_days INTEGER' }, // US-B04.15
  { table: 'retainer', column: 'included_minutes', ddl: 'included_minutes INTEGER' }, // US-B04.17: NULL = included_hours * 60
  // US-B04.18: ONE pending fee or hours change, JSON {effectiveFrom, feeRappen?, includedMinutes?}.
  { table: 'retainer', column: 'pending_change', ddl: 'pending_change TEXT' },
  { table: 'retainer_draws', column: 'fee_timing', ddl: 'fee_timing TEXT' }, // US-B04.19: 'advance' on an advance fee draw
  // Critic 0424 (finding 1): the draft sequence of a period's fee draw and time settlement; NULL reads 0.
  { table: 'retainer_draws', column: 'draft_seq', ddl: 'draft_seq INTEGER' },
  { table: 'retainer_time_settlement', column: 'draft_seq', ddl: 'draft_seq INTEGER' },
];

/** Critic 0424 (finding 1): the two once-only floors, keyed by draft_seq so a voided draft frees its period. */
export const RETAINER_ADDITIVE_INDEXES: readonly { name: string; ddl: string }[] = [
  {
    name: 'retainer_draw_fee_once_live',
    ddl: "CREATE UNIQUE INDEX IF NOT EXISTS retainer_draw_fee_once_live ON retainer_draws (retainer_id, period_key, COALESCE(draft_seq, 0)) WHERE kind = 'fee'",
  },
  {
    name: 'retainer_time_settled_once_live',
    ddl: 'CREATE UNIQUE INDEX IF NOT EXISTS retainer_time_settled_once_live ON retainer_time_settlement (retainer_id, period_key, COALESCE(draft_seq, 0))',
  },
];
