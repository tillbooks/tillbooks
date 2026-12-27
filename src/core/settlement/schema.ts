/**
 * The settlement socket's tables (D185): the owner's booking TEMPLATE per settlement source, its
 * append-only change history, and the append-only record of every event a settlement import booked.
 *
 * `settlement_template` holds ONE live row per (workspace, source system, source processor): the clearing
 * account and, per event kind, what the import does with it (`template_json`, the shape `template.ts`
 * reads). It is booking configuration that names accounts and tax codes, the `bank_csv_mapping` precedent
 * (D178 point 4: one structured row per thing it configures), not a D172 registry entry: the registry holds
 * scalar behaviour choices, and a template is a map of kinds to accounts. A later save replaces the row;
 * `settlement_template_change` keeps old and new, the actor and when (the `workspace_setting_change` shape,
 * because the A03 audit chain row carries no payload). Immutable by trigger.
 *
 * `settlement_event` is the idempotency on the EXTERNAL id: one row per booked event, unique per
 * (workspace, system, processor, event id), with the money the entry was booked from, so a re-import of
 * the same event is `already_imported` and the same id with different money is `event_amended`, never a
 * second entry and never an edit. Append-only by trigger, like the entries it points at.
 *
 * D198, the settlement FEED: `settlement_source` holds ONE live row per (workspace, system, processor) with
 * the producer's base URL, the first day TILL pulls, and `token_ref`, a LOCATOR into the host's secret store
 * (the macOS Keychain), never the token. `settlement_source_change` keeps every save (old and new, actor,
 * when; no token in either). `settlement_pull` is the append-only log of every pull (the range, outcome,
 * counts): the watermark and the last result are read from it, never stored twice. `settlement_feed_event`
 * keeps every event a pull SAW, the kinds the template skips included (`bank_payout`, `reserve`), unique per
 * external id: `settlement_event` records only events with an entry, and the payout link (`payoutLink.ts`)
 * and the pre-filing check (`vatFindings.ts`) need the payouts too. Its `description` (the producer's words for
 * the event, the first sighting's) names a payout's part in the Studio and is read for nothing else. All three history tables are immutable
 * by trigger. `settlement_feed_payout_ref` keeps every `refs.payoutId` an event was seen with, on ANY
 * sighting (critic r1 F5: a producer may add the payout to an event on a later, overlapping pull, and the
 * first-sighting row is immutable), so the exact composition reads every stated link.
 *
 * D198 RE-CUT (12.11.2026, after three critic FAILs and eight paper critics). `pull_id` on the observed record
 * and the payout links is NULL for a file import: `import_settlement` is the ONE writer of both, on both
 * doors (paper critic r8 L5), so a pack's events are observed too. Three more append-only tables:
 *  - `settlement_feed_flag`: one row per (event, transaction key) plus one keyless row per event, each with
 *    the event's `refs.test` of that sighting, read from the RAW event before refs truncation. Unique over
 *    every column (NULLs folded by `ifnull`), so a repeated sighting adds nothing and a later `test: true`
 *    is kept beside an earlier `false`: the test status is sticky (R1).
 *  - `settlement_feed_outcome`: the import's LOG, one row per event of every imported document (pull id, or
 *    NULL for a file), plus one `restated` row (code `event_amended`) per arrival whose figures differ from
 *    the producer's latest stated ones (the owner's answer of 12.11.2026: one comparison on arrival). The
 *    pre-filing check reads the facts of a reader refusal and the `restated` rows, in arrival order.
 *  - `settlement_test_resolution`: a person's test track (S5: `not_test`, `reopen_test`).
 *  - `settlement_event_override`: a person's OVERRIDE of one event (the owner's answer of 12.11.2026,
 *    `handled_outside` / `withdraw_handled`, latest row per event wins): handled outside the import, so the
 *    import books nothing for it and the check does not list it missing. It books nothing and links to no
 *    entry. `amendments_seen` is how many `restated` rows the event had when the row was written, so a
 *    restatement arriving later lists the event `override_check`. D216 W3: `entry_id` names the entry that booked
 *    the event when TILL booked it with its payout (a bank line or a 0.00 payout, `payoutBreakdown.ts`); such an
 *    override is active only while that entry stands (a reversal brings the event back to the import), and a
 *    person cannot withdraw it while it does. NULL for a person's own override (every row from before).
 *  - `settlement_event_inclusion`: A42, the Umsatz review's answer per event (`ignored` | `included`, latest
 *    row per event wins, a reason optional and never asked, D203). `ignored` acts like the
 *    override above (the import skips the event, reason `ignored`, and the check does not list it missing);
 *    `included` only withdraws an ignore: it never lifts the test default (a test payment is included with
 *    `resolve_settlement_event not_test`, which reaches its whole transaction), the from-date or a template skip.
 *    `amendments_seen` as above.
 *
 * A43 §2, the TABLE DOOR: `settlement_table_mapping` holds ONE live row per (workspace, system, processor), the
 * column mapping a CSV or XLSX export of that source is read by (`tableMapping.ts`) and the headers it was made
 * for (a file with other headers refuses `table_mapping_mismatch`). `settlement_table_mapping_change` keeps every
 * save, old and new, actor and time, the `settlement_template_change` shape. Immutable by trigger.
 *
 * A43 §2a, ONE SOURCE READ IN TWO WAYS (`readings.ts`): `settlement_source_statement` holds what a person stated about a
 * reading, `settlement_reading_row` the events of a reading that are not on the books, or came there by an answer.
 * §2b, AN INVOICE PAID THROUGH A SOURCE (`saleInvoice.ts`): `settlement_event_document` and `settlement_sale_answer`.
 * A42 §18, WHICH CLEARING ACCOUNT ON WHICH DAY (`clearingDays.ts`): `settlement_clearing_day`. One version is a source's
 * whole list, its first account open to the past; the highest version counts, the others are the history. Immutable by trigger.
 * WHOSE MONEY STANDS ON IT (`clearingMoney.ts`): `settlement_clearing_entry`, written with every booking.
 *
 * Every table carries `workspace_id` (§H-TENANT). Plain `CREATE ... IF NOT EXISTS`: new tables change the
 * book's shape (`store/schemaShape.ts`); the generation moves where an older TILL would write a wrong booking (52: the clearing days).
 */
export const SETTLEMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settlement_template (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  template_json    TEXT NOT NULL,
  updated_by       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_template_one_per_source
  ON settlement_template (workspace_id, source_system, source_processor);

CREATE TABLE IF NOT EXISTS settlement_template_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  template_id   TEXT NOT NULL REFERENCES settlement_template(id),
  old_json      TEXT,
  new_json      TEXT NOT NULL,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_template_change_by_template
  ON settlement_template_change (workspace_id, template_id, at);
CREATE TRIGGER IF NOT EXISTS settlement_template_change_no_update
  BEFORE UPDATE ON settlement_template_change
  BEGIN SELECT RAISE(ABORT, 'settlement_template_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_template_change_no_delete
  BEFORE DELETE ON settlement_template_change
  BEGIN SELECT RAISE(ABORT, 'settlement_template_change is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_clearing_day (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  version          INTEGER NOT NULL,
  position         INTEGER NOT NULL,
  account_id       TEXT NOT NULL REFERENCES account(id),
  starts_on        TEXT,
  reason           TEXT,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL,
  CHECK ((position = 0) = (starts_on IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_clearing_day_place
  ON settlement_clearing_day (workspace_id, source_system, source_processor, version, position);
CREATE TRIGGER IF NOT EXISTS settlement_clearing_day_no_update
  BEFORE UPDATE ON settlement_clearing_day
  BEGIN SELECT RAISE(ABORT, 'settlement_clearing_day is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_clearing_day_no_delete
  BEFORE DELETE ON settlement_clearing_day
  BEGIN SELECT RAISE(ABORT, 'settlement_clearing_day is append-only'); END;

-- A42 §18: what one entry left on a source's clearing account, once per entry, source and account (clearingMoney.ts). The source
-- it was booked for always has a row, 0 included; an entry that pays another source has one for that source too. link_id: the
-- settlement_event_override row of a person's link, which can be taken back.
CREATE TABLE IF NOT EXISTS settlement_clearing_entry (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  entry_id         TEXT NOT NULL REFERENCES journal_entry(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  account_id       TEXT NOT NULL REFERENCES account(id),
  amount_minor     INTEGER NOT NULL,
  link_id          TEXT,
  at               TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_clearing_entry_once
  ON settlement_clearing_entry (workspace_id, entry_id, source_system, source_processor, account_id, COALESCE(link_id, ''));
CREATE INDEX IF NOT EXISTS settlement_clearing_entry_by_source
  ON settlement_clearing_entry (workspace_id, source_system, source_processor, account_id);
CREATE TRIGGER IF NOT EXISTS settlement_clearing_entry_no_update
  BEFORE UPDATE ON settlement_clearing_entry
  BEGIN SELECT RAISE(ABORT, 'settlement_clearing_entry is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_clearing_entry_no_delete
  BEFORE DELETE ON settlement_clearing_entry
  BEGIN SELECT RAISE(ABORT, 'settlement_clearing_entry is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_event (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  kind             TEXT NOT NULL,
  day              TEXT NOT NULL,
  currency         TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  net_minor        INTEGER NOT NULL,
  vat_minor        INTEGER,
  entry_id         TEXT NOT NULL REFERENCES journal_entry(id),
  document_number  TEXT,
  counterparty     TEXT,
  refs_json        TEXT,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_event_one_per_external_id
  ON settlement_event (workspace_id, source_system, source_processor, event_id);
CREATE INDEX IF NOT EXISTS settlement_event_by_entry
  ON settlement_event (workspace_id, entry_id);
CREATE TRIGGER IF NOT EXISTS settlement_event_no_update
  BEFORE UPDATE ON settlement_event
  BEGIN SELECT RAISE(ABORT, 'settlement_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_event_no_delete
  BEFORE DELETE ON settlement_event
  BEGIN SELECT RAISE(ABORT, 'settlement_event is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_source (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  base_url         TEXT NOT NULL,
  feed_path        TEXT,
  from_date        TEXT NOT NULL,
  token_ref        TEXT,
  -- D213 R2: the full feed address token_ref was saved for; the pull sends the token nowhere else.
  token_address    TEXT,
  updated_by       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_source_one_per_source
  ON settlement_source (workspace_id, source_system, source_processor);

CREATE TABLE IF NOT EXISTS settlement_source_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  source_id     TEXT NOT NULL REFERENCES settlement_source(id),
  old_json      TEXT,
  new_json      TEXT NOT NULL,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_source_change_by_source
  ON settlement_source_change (workspace_id, source_id, at);
CREATE TRIGGER IF NOT EXISTS settlement_source_change_no_update
  BEFORE UPDATE ON settlement_source_change
  BEGIN SELECT RAISE(ABORT, 'settlement_source_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_source_change_no_delete
  BEFORE DELETE ON settlement_source_change
  BEGIN SELECT RAISE(ABORT, 'settlement_source_change is append-only'); END;

-- turnover-2: the board of the Umsatz page everyone starts with (./turnoverBoard.ts), one row per time a person who may
-- change the settings set it. The newest row counts, NULL is the board TILL drafts; the rows are the history, too.
CREATE TABLE IF NOT EXISTS turnover_start (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  charts_json   TEXT,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS turnover_start_by_workspace ON turnover_start (workspace_id, at);
CREATE TRIGGER IF NOT EXISTS turnover_start_no_update
  BEFORE UPDATE ON turnover_start
  BEGIN SELECT RAISE(ABORT, 'turnover_start is append-only'); END;
CREATE TRIGGER IF NOT EXISTS turnover_start_no_delete
  BEFORE DELETE ON turnover_start
  BEGIN SELECT RAISE(ABORT, 'turnover_start is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_pull (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_id        TEXT NOT NULL REFERENCES settlement_source(id),
  range_from       TEXT NOT NULL,
  range_to         TEXT NOT NULL,
  outcome          TEXT NOT NULL,
  error_code       TEXT,
  trigger_kind     TEXT NOT NULL,
  events_seen      INTEGER NOT NULL DEFAULT 0,
  events_new       INTEGER NOT NULL DEFAULT 0,
  amended_seen     INTEGER NOT NULL DEFAULT 0,
  booked           INTEGER NOT NULL DEFAULT 0,
  already_imported INTEGER NOT NULL DEFAULT 0,
  skipped          INTEGER NOT NULL DEFAULT 0,
  refused          INTEGER NOT NULL DEFAULT 0,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_pull_by_source
  ON settlement_pull (workspace_id, source_id, at);
CREATE TRIGGER IF NOT EXISTS settlement_pull_no_update
  BEFORE UPDATE ON settlement_pull
  BEGIN SELECT RAISE(ABORT, 'settlement_pull is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_pull_no_delete
  BEFORE DELETE ON settlement_pull
  BEGIN SELECT RAISE(ABORT, 'settlement_pull is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_feed_event (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  kind             TEXT NOT NULL,
  day              TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  net_minor        INTEGER NOT NULL,
  vat_minor        INTEGER,
  payout_ref       TEXT,
  test             INTEGER NOT NULL DEFAULT 0,
  refs_json        TEXT,
  pull_id          TEXT,
  created_at       TEXT NOT NULL,
  description      TEXT,
  counterparty     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_feed_event_one_per_external_id
  ON settlement_feed_event (workspace_id, source_system, source_processor, event_id);
CREATE INDEX IF NOT EXISTS settlement_feed_event_by_kind_day
  ON settlement_feed_event (workspace_id, kind, day);
CREATE TRIGGER IF NOT EXISTS settlement_feed_event_no_update
  BEFORE UPDATE ON settlement_feed_event
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_event is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_feed_event_no_delete
  BEFORE DELETE ON settlement_feed_event
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_event is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_feed_payout_ref (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  payout_ref       TEXT NOT NULL,
  pull_id          TEXT,
  created_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_feed_payout_ref_once
  ON settlement_feed_payout_ref (workspace_id, source_system, source_processor, event_id, payout_ref);
CREATE INDEX IF NOT EXISTS settlement_feed_payout_ref_by_ref
  ON settlement_feed_payout_ref (workspace_id, source_system, source_processor, payout_ref);
CREATE TRIGGER IF NOT EXISTS settlement_feed_payout_ref_no_update
  BEFORE UPDATE ON settlement_feed_payout_ref
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_payout_ref is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_feed_payout_ref_no_delete
  BEFORE DELETE ON settlement_feed_payout_ref
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_payout_ref is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_feed_flag (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  key_kind         TEXT,
  key_value        TEXT,
  test             INTEGER NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_feed_flag_once
  ON settlement_feed_flag (workspace_id, source_system, source_processor, event_id, ifnull(key_kind, ''), ifnull(key_value, ''), test);
CREATE INDEX IF NOT EXISTS settlement_feed_flag_by_value
  ON settlement_feed_flag (workspace_id, source_system, source_processor, key_value);
CREATE TRIGGER IF NOT EXISTS settlement_feed_flag_no_update
  BEFORE UPDATE ON settlement_feed_flag
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_flag is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_feed_flag_no_delete
  BEFORE DELETE ON settlement_feed_flag
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_flag is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_feed_outcome (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT,
  pull_id          TEXT,
  outcome          TEXT NOT NULL,
  code             TEXT,
  changed_json     TEXT,
  kind             TEXT,
  day              TEXT,
  amount_minor     INTEGER,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_feed_outcome_by_event
  ON settlement_feed_outcome (workspace_id, source_system, source_processor, event_id);
CREATE INDEX IF NOT EXISTS settlement_feed_outcome_by_pull
  ON settlement_feed_outcome (workspace_id, pull_id);
CREATE TRIGGER IF NOT EXISTS settlement_feed_outcome_no_update
  BEFORE UPDATE ON settlement_feed_outcome
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_outcome is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_feed_outcome_no_delete
  BEFORE DELETE ON settlement_feed_outcome
  BEGIN SELECT RAISE(ABORT, 'settlement_feed_outcome is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_test_resolution (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  resolution       TEXT NOT NULL,
  key_values_json  TEXT NOT NULL,
  reason           TEXT NOT NULL,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_test_resolution_by_source
  ON settlement_test_resolution (workspace_id, source_system, source_processor);
CREATE TRIGGER IF NOT EXISTS settlement_test_resolution_no_update
  BEFORE UPDATE ON settlement_test_resolution
  BEGIN SELECT RAISE(ABORT, 'settlement_test_resolution is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_test_resolution_no_delete
  BEFORE DELETE ON settlement_test_resolution
  BEGIN SELECT RAISE(ABORT, 'settlement_test_resolution is append-only'); END;

CREATE TABLE IF NOT EXISTS settlement_event_override (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  resolution       TEXT NOT NULL CHECK (resolution IN ('handled_outside', 'withdraw_handled')),
  amendments_seen  INTEGER NOT NULL,
  reason           TEXT NOT NULL,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL,
  entry_id         TEXT REFERENCES journal_entry(id)
);
CREATE INDEX IF NOT EXISTS settlement_event_override_by_event
  ON settlement_event_override (workspace_id, source_system, source_processor, event_id);
CREATE TRIGGER IF NOT EXISTS settlement_event_override_no_update
  BEFORE UPDATE ON settlement_event_override
  BEGIN SELECT RAISE(ABORT, 'settlement_event_override is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_event_override_no_delete
  BEFORE DELETE ON settlement_event_override
  BEGIN SELECT RAISE(ABORT, 'settlement_event_override is append-only'); END;
CREATE TABLE IF NOT EXISTS settlement_event_inclusion (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('ignored', 'included')),
  reason           TEXT,
  amendments_seen  INTEGER NOT NULL,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_event_inclusion_by_event
  ON settlement_event_inclusion (workspace_id, source_system, source_processor, event_id);
CREATE TRIGGER IF NOT EXISTS settlement_event_inclusion_no_update
  BEFORE UPDATE ON settlement_event_inclusion
  BEGIN SELECT RAISE(ABORT, 'settlement_event_inclusion is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_event_inclusion_no_delete
  BEFORE DELETE ON settlement_event_inclusion
  BEGIN SELECT RAISE(ABORT, 'settlement_event_inclusion is append-only'); END;
CREATE TABLE IF NOT EXISTS settlement_table_mapping (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  mapping_json     TEXT NOT NULL,
  headers_json     TEXT NOT NULL,
  updated_by       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_table_mapping_one_per_source
  ON settlement_table_mapping (workspace_id, source_system, source_processor);

CREATE TABLE IF NOT EXISTS settlement_table_mapping_change (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  mapping_id    TEXT NOT NULL REFERENCES settlement_table_mapping(id),
  old_json      TEXT,
  new_json      TEXT NOT NULL,
  actor         TEXT NOT NULL,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_table_mapping_change_by_mapping
  ON settlement_table_mapping_change (workspace_id, mapping_id, at);
CREATE TRIGGER IF NOT EXISTS settlement_table_mapping_change_no_update
  BEFORE UPDATE ON settlement_table_mapping_change
  BEGIN SELECT RAISE(ABORT, 'settlement_table_mapping_change is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_table_mapping_change_no_delete
  BEFORE DELETE ON settlement_table_mapping_change
  BEGIN SELECT RAISE(ABORT, 'settlement_table_mapping_change is append-only'); END;

-- UI pilot unit 2 (D172 per-call override): one row per payout leg a person or an approved agent booked on another
-- account or MWST code than the payout's plan (book_bank_line, target.settlement.overrides), written in the
-- booking's own transaction: the plan's account, code and stated VAT, the booked ones (the VAT recomputed from the
-- leg's gross when the code changed), the gross, the reason (the person's edit by default), who and when. The
-- amounts never change. Append-only by trigger, like the entry it explains; undoing the booking reverses the entry
-- and leaves these rows as the record of what was booked.
CREATE TABLE IF NOT EXISTS settlement_payout_leg_override (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  bank_txn_id      TEXT NOT NULL,
  link_id          TEXT NOT NULL,
  entry_id         TEXT NOT NULL REFERENCES journal_entry(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  payout_event_id  TEXT NOT NULL,
  plan_sha256      TEXT NOT NULL,
  leg_index        INTEGER NOT NULL,
  event_id         TEXT NOT NULL,
  gross_minor      INTEGER NOT NULL,
  plan_account_id  TEXT NOT NULL,
  plan_tax_code    TEXT,
  plan_tax_minor   INTEGER NOT NULL,
  account_id       TEXT NOT NULL,
  tax_code         TEXT,
  tax_minor        INTEGER NOT NULL,
  reason           TEXT NOT NULL,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_payout_leg_override_by_line
  ON settlement_payout_leg_override (workspace_id, bank_txn_id);
CREATE TRIGGER IF NOT EXISTS settlement_payout_leg_override_no_update
  BEFORE UPDATE ON settlement_payout_leg_override
  BEGIN SELECT RAISE(ABORT, 'settlement_payout_leg_override is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_payout_leg_override_no_delete
  BEFORE DELETE ON settlement_payout_leg_override
  BEGIN SELECT RAISE(ABORT, 'settlement_payout_leg_override is append-only'); END;

-- A42 section 19 (equal payouts of one source, docs/planning/design/equal-payouts-paper.md): WHICH PAYOUT A BANK LINE TOOK, and
-- the answer "this line is no payout". One row per answer, the newest row of a line holds (rowid order):
--   answer 'payout': written in the transaction that books a payout from the bank line (book_bank_line with a settlement
--     target), with the source, the payout event, the entry, how the payout came to the line ('answered' by the rule or
--     'picked' by a person against it) and the days between line and payout. It counts while the line's decision that
--     booked it stands and its entry is live (reopen_bank_line reverses the entry and frees both, with no row to write).
--   answer 'none': a person said the line is no payout; the payout rung is silent for it from then on.
--   answer 'ask': takes a 'none' back.
-- A payout a line has taken is never offered to a second line (payoutPairs.ts). Append-only by trigger.
CREATE TABLE IF NOT EXISTS settlement_payout_line (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  bank_txn_id      TEXT NOT NULL,
  answer           TEXT NOT NULL CHECK (answer IN ('payout', 'none', 'ask')),
  source_system    TEXT,
  source_processor TEXT,
  payout_event_id  TEXT,
  entry_id         TEXT REFERENCES journal_entry(id),
  how              TEXT CHECK (how IS NULL OR how IN ('answered', 'picked')),
  day_distance     INTEGER,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL,
  CHECK (
    (answer = 'payout' AND source_system IS NOT NULL AND source_processor IS NOT NULL AND payout_event_id IS NOT NULL AND entry_id IS NOT NULL AND how IS NOT NULL AND day_distance IS NOT NULL)
    OR (answer <> 'payout' AND source_system IS NULL AND source_processor IS NULL AND payout_event_id IS NULL AND entry_id IS NULL AND how IS NULL AND day_distance IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS settlement_payout_line_by_line
  ON settlement_payout_line (workspace_id, bank_txn_id);
CREATE INDEX IF NOT EXISTS settlement_payout_line_by_payout
  ON settlement_payout_line (workspace_id, source_system, source_processor, payout_event_id);
CREATE TRIGGER IF NOT EXISTS settlement_payout_line_no_update
  BEFORE UPDATE ON settlement_payout_line
  BEGIN SELECT RAISE(ABORT, 'settlement_payout_line is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_payout_line_no_delete
  BEFORE DELETE ON settlement_payout_line
  BEGIN SELECT RAISE(ABORT, 'settlement_payout_line is append-only'); END;

-- D221: the PAYOUT RULE of one settlement source ("Freigeben und künftig automatisch" on a payout's bank line,
-- core/settlement/payoutRule.ts). A later payout of the same source (system, processor) is booked with all its
-- parts through the source's template, as always, and the rule adds two things only: the account changes the
-- person made, kept per part KIND and the account the template books it on (overrides_json, a canonical array of
-- { kind, fromAccountId, accountId }), and the rule's certainty (bank.buchungsregel_mode). It never names an
-- amount, a leg or a VAT code. APPEND-ONLY like bank_standard: a new rule supersedes the live one of its source
-- (superseded_at, superseded_by = the actor), a clear only stamps the supersession, replaces_id chains the
-- versions; one live row per source by the partial unique index; every column but the stamp frozen by trigger.
CREATE TABLE IF NOT EXISTS settlement_payout_rule (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  source_system      TEXT NOT NULL,
  source_processor   TEXT NOT NULL,
  counterparty_key   TEXT,
  counterparty_label TEXT,
  label              TEXT,
  overrides_json     TEXT NOT NULL,
  from_bank_txn_id   TEXT NOT NULL,
  set_by             TEXT,
  set_at             TEXT NOT NULL,
  superseded_at      TEXT,
  superseded_by      TEXT,
  replaces_id        TEXT REFERENCES settlement_payout_rule(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_payout_rule_one_live
  ON settlement_payout_rule (workspace_id, source_system, source_processor) WHERE superseded_at IS NULL;
CREATE TRIGGER IF NOT EXISTS settlement_payout_rule_no_delete
  BEFORE DELETE ON settlement_payout_rule
  BEGIN SELECT RAISE(ABORT, 'settlement_payout_rule rows are never deleted: supersede the rule instead'); END;
CREATE TRIGGER IF NOT EXISTS settlement_payout_rule_supersede_only
  BEFORE UPDATE ON settlement_payout_rule
  WHEN OLD.superseded_at IS NOT NULL
    OR NEW.superseded_at IS NULL
    OR NEW.id IS NOT OLD.id
    OR NEW.workspace_id IS NOT OLD.workspace_id
    OR NEW.source_system IS NOT OLD.source_system
    OR NEW.source_processor IS NOT OLD.source_processor
    OR NEW.counterparty_key IS NOT OLD.counterparty_key
    OR NEW.counterparty_label IS NOT OLD.counterparty_label
    OR NEW.label IS NOT OLD.label
    OR NEW.overrides_json IS NOT OLD.overrides_json
    OR NEW.from_bank_txn_id IS NOT OLD.from_bank_txn_id
    OR NEW.set_by IS NOT OLD.set_by
    OR NEW.set_at IS NOT OLD.set_at
    OR NEW.replaces_id IS NOT OLD.replaces_id
  BEGIN SELECT RAISE(ABORT, 'settlement_payout_rule: only the supersession stamp may be written, and only once'); END;

-- D213 R2: the one-time paste page for a settlement feed token (core/secrets/pasteSession.ts). The URL token
-- is stored HASHED (sha256), never in clear; the row holds no secret (the token the person pastes goes to the
-- host's Keychain under locator, and only the reference keychain:till-settlement-feed/<locator> is ever
-- recorded). Bound to one workspace, one source and the address it was minted for; single-use; expires at
-- expires_at (secrets.paste_page_minutes). attach = 1 when a PERSON minted it for a saved source: the paste
-- then records the reference on that source, if its address is still the one minted for. Ephemeral: a used
-- or expired row is deleted when the next session of the workspace is minted.
CREATE TABLE IF NOT EXISTS secret_paste_session (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  token_hash       TEXT NOT NULL,
  purpose          TEXT NOT NULL CHECK (purpose IN ('settlement_feed')),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  base_url         TEXT NOT NULL,
  feed_path        TEXT,
  locator          TEXT NOT NULL,
  attach           INTEGER NOT NULL DEFAULT 0,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  used_at          TEXT,
  attempts         INTEGER NOT NULL DEFAULT 0,
  -- Security review (20.11.2026): the redeemed binding is single-use and revocable. Set when a save first
  -- names the minted reference, or when the source stops naming it (cleared, replaced, moved).
  consumed_at      TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS secret_paste_session_token ON secret_paste_session (token_hash);
CREATE INDEX IF NOT EXISTS secret_paste_session_by_source
  ON secret_paste_session (workspace_id, source_system, source_processor);

-- A43 §2a: WHAT A READING OF A SOURCE IS, as a person stated it (readings.ts): from which day it counts and which
-- readings stop there (days), that it has sales of its own (beside), or that it was only read to compare (never). The
-- newest row of a reading holds. topic 'reading', or 'numbers' (§2b: whose numbers the source's sales carry, reading ''). base: the reading was on the books before it was first stated.
-- 'pair' (§2c: what this source and other_system / other_processor show of each other, from_day on), or 'in_use' (one row per source with sales when the book was upgraded: never held).
CREATE TABLE IF NOT EXISTS settlement_source_statement (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  topic            TEXT NOT NULL CHECK (topic IN ('reading', 'numbers', 'pair', 'in_use')),
  reading          TEXT NOT NULL,
  answer           TEXT NOT NULL,
  from_day         TEXT,
  to_day           TEXT,
  instead_json     TEXT NOT NULL DEFAULT '[]',
  other_system     TEXT,
  other_processor  TEXT,
  base             INTEGER NOT NULL DEFAULT 0,
  reason           TEXT,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_source_statement_by_source
  ON settlement_source_statement (workspace_id, source_system, source_processor, topic);
CREATE TRIGGER IF NOT EXISTS settlement_source_statement_no_update
  BEFORE UPDATE ON settlement_source_statement
  BEGIN SELECT RAISE(ABORT, 'settlement_source_statement is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_source_statement_no_delete
  BEFORE DELETE ON settlement_source_statement
  BEGIN SELECT RAISE(ABORT, 'settlement_source_statement is append-only'); END;

-- A43 §2a: an event of a second reading that is not on the books (waiting, outside, seen), one that came there under
-- another id than its own or by hand (taken_in). Append-only; the newest row of one (reading, minted_id) counts.
CREATE TABLE IF NOT EXISTS settlement_reading_row (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  reading          TEXT NOT NULL,
  -- The id the reading gives the event, and the id it has on the books (NULL while it is not there).
  minted_id        TEXT NOT NULL,
  event_id         TEXT,
  state            TEXT NOT NULL CHECK (state IN ('waiting', 'outside', 'seen', 'taken_in')),
  by_hand          INTEGER NOT NULL DEFAULT 0,
  kind             TEXT NOT NULL,
  day              TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  net_minor        INTEGER NOT NULL,
  vat_minor        INTEGER,
  document_number  TEXT,
  payout_ref       TEXT,
  -- The event as it was read, while it is not on the books (names the payer: shown to nobody from here).
  event_json       TEXT,
  pull_id          TEXT,
  reason           TEXT,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_reading_row_by_minted
  ON settlement_reading_row (workspace_id, source_system, source_processor, reading, minted_id);
CREATE INDEX IF NOT EXISTS settlement_reading_row_by_event
  ON settlement_reading_row (workspace_id, source_system, source_processor, event_id, state);
CREATE TRIGGER IF NOT EXISTS settlement_reading_row_no_update
  BEFORE UPDATE ON settlement_reading_row
  BEGIN SELECT RAISE(ABORT, 'settlement_reading_row is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_reading_row_no_delete
  BEFORE DELETE ON settlement_reading_row
  BEGIN SELECT RAISE(ABORT, 'settlement_reading_row is append-only'); END;

-- A43 §2b: the document number each sighting of a sale or refund stated ('' when it stated none), once per number:
-- settlement_feed_event keeps the first sighting only and has no number of its own.
CREATE TABLE IF NOT EXISTS settlement_event_document (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  number           TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_event_document_once
  ON settlement_event_document (workspace_id, source_system, source_processor, event_id, number);
CREATE TRIGGER IF NOT EXISTS settlement_event_document_no_update
  BEFORE UPDATE ON settlement_event_document
  BEGIN SELECT RAISE(ABORT, 'settlement_event_document is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_event_document_no_delete
  BEFORE DELETE ON settlement_event_document
  BEGIN SELECT RAISE(ABORT, 'settlement_event_document is append-only'); END;

-- A43 §2c: what a sale or refund was booked as, once per booking, from the lines the entry posted (bookings.ts). of_system /
-- of_processor name the source whose sale it pays. made_by 'hand': a person linked an entry of their own.
CREATE TABLE IF NOT EXISTS settlement_booking (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  entry_id         TEXT NOT NULL REFERENCES journal_entry(id),
  booked_as        TEXT NOT NULL CHECK (booked_as IN ('turnover', 'payment_of', 'pays_invoice', 'other')),
  of_system        TEXT,
  of_processor     TEXT,
  made_by          TEXT NOT NULL CHECK (made_by IN ('import', 'payout', 'payment', 'hand')),
  word             TEXT CHECK (word IN ('answer', 'statement', 'template', 'hand')),
  amount_minor     INTEGER,
  vat_minor        INTEGER,
  at               TEXT NOT NULL,
  CHECK ((booked_as = 'payment_of') = (of_system IS NOT NULL AND of_processor IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_booking_once
  ON settlement_booking (workspace_id, source_system, source_processor, event_id, entry_id);
CREATE INDEX IF NOT EXISTS settlement_booking_by_entry
  ON settlement_booking (workspace_id, entry_id);
CREATE TRIGGER IF NOT EXISTS settlement_booking_no_update
  BEFORE UPDATE ON settlement_booking
  BEGIN SELECT RAISE(ABORT, 'settlement_booking is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_booking_no_delete
  BEFORE DELETE ON settlement_booking
  BEGIN SELECT RAISE(ABORT, 'settlement_booking is append-only'); END;

-- A43 §2b: what was said about one sale with the number of an invoice. The newest row of an event is its answer; a
-- payment is known by payment_id, by_statement = 1 when the statement for the source paid it.
-- 'payment_of' (§2c): the sale is a payment of of_system / of_processor, or was booked as one (by_statement = 1).
CREATE TABLE IF NOT EXISTS settlement_sale_answer (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  source_system    TEXT NOT NULL,
  source_processor TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  answer           TEXT NOT NULL CHECK (answer IN ('pays_invoice', 'payment_of', 'own', 'left_out', 'withdraw')),
  document_id      TEXT REFERENCES document(id),
  payment_id       TEXT REFERENCES payment(id),
  of_system        TEXT,
  of_processor     TEXT,
  by_statement     INTEGER NOT NULL DEFAULT 0,
  reason           TEXT,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settlement_sale_answer_by_event
  ON settlement_sale_answer (workspace_id, source_system, source_processor, event_id);
CREATE TRIGGER IF NOT EXISTS settlement_sale_answer_no_update
  BEFORE UPDATE ON settlement_sale_answer
  BEGIN SELECT RAISE(ABORT, 'settlement_sale_answer is append-only'); END;
CREATE TRIGGER IF NOT EXISTS settlement_sale_answer_no_delete
  BEFORE DELETE ON settlement_sale_answer
  BEGIN SELECT RAISE(ABORT, 'settlement_sale_answer is append-only'); END;
`;
