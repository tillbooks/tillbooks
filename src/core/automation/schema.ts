/**
 * G01's tables, kept in G01's own module.
 *
 * The pattern A14 established and A24 and G00 followed: the DDL a capability writes sits beside the
 * code that writes it, and concurrent capability branches do not all edit one long string in
 * `store/schema.ts`. The store concatenates this onto `SCHEMA_SQL`.
 *
 * `automation_run_once` IS THE IDEMPOTENCY GUARANTEE, AND IT IS A ROW CONSTRAINT RATHER THAN A CODE
 * PATH. §H-IDEMPOTENT on an engine that fires unattended cannot be a check somebody remembers to
 * write: a redelivered event has to be unable to produce a second firing even if every line of
 * `fire.ts` were wrong. `event_ref` identifies the OCCURRENCE (`invoice.issued:<invoiceId>`, not the
 * delivery), so a replayed write computes the same value and the second INSERT is refused by SQLite
 * before any action is invoked.
 *
 * WHY `status` IS WRITTEN TWICE ON ONE ROW AND WHY THAT IS STILL §H-AUDIT. The row is INSERTed as
 * `running` BEFORE the action is invoked and UPDATEd exactly once to its terminal status, under
 * `WHERE status = 'running'`. That is a claim-then-settle: no run row is ever deleted and no terminal
 * status is ever rewritten. It makes the engine deliberately AT-MOST-ONCE. If the process dies between
 * the claim and the settle the row stays `running` for ever, the rule never re-fires for that
 * occurrence, and a human sees a stuck row in the Verlauf tab. On an append-only ledger a missed
 * follow-up is visible and repairable by hand, while a double post is a correction entry in the books.
 *
 * NO CHECK CONSTRAINT ON `status` OR ON `trigger_event`, matching the §D0 convention the core schema
 * states: the enums live at their single §H-ENUM sources (`fire.ts` and `events.ts`), so adding a
 * status or an event is one edit in one file with no migration. A CHECK here would be a second
 * enumeration point.
 *
 * NO CASCADE ANYWHERE. A rule is archived, never deleted, so a run row can never be orphaned; the FK
 * refuses rather than silently taking the history with it.
 *
 * THE ONE REWRITE OF A SETTLED RUN: the contact erasure (C00 US-C00.9, `contacts_anonymise`) redacts the
 * person's words out of `action_input`, the resolved input a rule's template copied from the event. Whole
 * tokens in JSON string values only; ids and the derived idempotency key stay, so a retry still answers from
 * the target verb's memo. Every other column of the row (the status included) is still written once.
 */

export const AUTOMATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS automation_rule (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  name           TEXT NOT NULL,
  -- An AUTOMATION_EVENTS registry id (core/automation/events.ts). Not a CHECK: the registry is the enum.
  trigger_event  TEXT NOT NULL,
  -- JSON predicate, or the literal 'null' meaning "always". Validated at save, never at first fire.
  condition      TEXT NOT NULL,
  -- The registered WRITE verb this rule invokes, and the JSON input template it invokes it with.
  action_tool    TEXT NOT NULL,
  action_input   TEXT NOT NULL,
  -- P8: a rule written by the 'agent' actor lands 0 here and cannot fire until a human enables it.
  enabled        INTEGER NOT NULL DEFAULT 1,
  archived       INTEGER NOT NULL DEFAULT 0,
  -- THE ACTOR EVERY FIRING RUNS AS. Never a system identity: see fire.ts.
  created_by     TEXT NOT NULL,
  -- Who wrote trigger, condition, tool and inputs as they stand. NULL before the column: the author.
  written_by     TEXT,
  -- The cadence bookmark for a schedule trigger. NULL until the rule has fired once.
  last_fired_at  TEXT,
  -- The days, the hour or the days of waiting beside the trigger, as JSON (when.ts). NULL: as the event alone says.
  trigger_at     TEXT,
  -- Since when trigger_at counts: a Monday before it was chosen, or while the rule was off, is not made up for.
  trigger_since  TEXT,
  -- The day and hour a cadence served last, by its name on the wall (2026-03-16T07:00). NULL: read from last_fired_at.
  last_served    TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS automation_rule_by_event
ON automation_rule (workspace_id, trigger_event, enabled, archived);

CREATE TABLE IF NOT EXISTS automation_run (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  rule_id        TEXT NOT NULL REFERENCES automation_rule(id),
  trigger_event  TEXT NOT NULL,
  -- The OCCURRENCE key. Two deliveries of one occurrence share it; two occurrences never do.
  event_ref      TEXT NOT NULL,
  -- waiting | cancelled | running | ok | failed | skipped_condition | suppressed_loop | suppressed_depth | suppressed_same (fire.ts owns the enum).
  status         TEXT NOT NULL,
  action_tool    TEXT NOT NULL,
  -- The template AFTER resolution: what was really sent, not what was configured.
  action_input   TEXT NOT NULL,
  -- The target verb's own rejection code, verbatim, or NULL. Never a stack trace.
  error_code     TEXT,
  -- Who the action ran as. Always the rule's created_by, restated here so the log stands alone.
  actor          TEXT NOT NULL,
  -- HOW MANY TIMES THIS OCCURRENCE WAS DELIVERED AGAIN AFTER IT WAS ACCOUNTED FOR.
  -- The claim INSERT is refused by automation_run_once on a redelivery, which is the guarantee and
  -- stays the guarantee. What was missing is that the refusal left NO trace: the fire path returned
  -- silently, so "this rule fired nothing and said nothing" and "nothing was due" were the same
  -- observation. That is the property that made the event_ref collapse invisible for as long as it
  -- was. A monotonic counter is not a status rewrite and does not weaken H-AUDIT: the terminal status
  -- and every other fact on the row are still written exactly once and never revised.
  redeliveries   INTEGER NOT NULL DEFAULT 0,
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  -- A24 US-A24.15: the personnel needs of what action_input copied from the event, decided when the row
  -- is claimed (disclosure.ts). NULL on a row from before the column: judged by its event, fail closed.
  needs_json     TEXT,
  -- The work of this run: what the rule did, and on which occasion (sameRule.ts). NULL when it is not compared
  -- and on a row from before the column. One run that acts per key: automation_run_one_work (store/schema.ts).
  work_key       TEXT,
  -- US-G01.6: when a waiting run is due. Kept after it ran; NULL on a run that never waited.
  due_at         TEXT,
  -- The cascade a waiting run was born in ({depth, fired}), so a chain of rules does not start afresh by waiting.
  cascade_json   TEXT,
  -- The places of the template that the event did not carry when this run was made (condition.ts, emptyPlaces), as a
  -- JSON list of paths. NULL: none, or a run from before the column.
  empty_json     TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS automation_run_once
ON automation_run (workspace_id, rule_id, event_ref);

CREATE INDEX IF NOT EXISTS automation_run_by_rule
ON automation_run (workspace_id, rule_id, started_at);

-- A tick of the scheduler the book refused (timedRules.ts): one row from the first refusal until the clock gets through
-- again. No rule_id: the refusal comes before any rule is looked at. Closed once (ended_at), never deleted.
CREATE TABLE IF NOT EXISTS automation_tick_refusal (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  error_code     TEXT NOT NULL,
  started_at     TEXT NOT NULL,
  ended_at       TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS automation_tick_refusal_open
ON automation_tick_refusal (workspace_id) WHERE ended_at IS NULL;
`;
