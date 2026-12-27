/**
 * A12's two tables, kept in A12's own module (the A14/A17/E00 pattern: a capability's DDL sits
 * beside the code that writes it and is concatenated onto `SCHEMA_SQL` at the store).
 *
 * `recurring_schedule` IS CONFIG, NOT A LEDGER OBJECT: mutable, freely editable, holding no
 * financial truth. The money moves only when the tick invokes `create_document` / `issue_invoice`
 * through the shared dispatch (spec §4).
 *
 * `recurring_run_log` is the append-only record of every occurrence, and its PARTIAL UNIQUE INDEX is
 * the row-level half of §H-IDEMPOTENT: a period can carry many OPEN observations
 * (`skipped_locked`, `failed`) but exactly one SETTLE (`drafted`, `issued`, `discarded`). The index
 * ignores `document_id` entirely, so releasing a pointer never weakens it (critic probe R6).
 *
 * `document_id ... ON DELETE SET NULL` is BELT AND BRACES, not the mechanism (spec §4b, the F6
 * lesson). The first build relied on the FK alone and the retry path inserted a pointer to a
 * document a human had cancelled: the constraint rejected the insert and one operator click killed
 * the whole workspace's tick, forever. The rebuild's tick VERIFIES every memoised document id
 * against the store before it writes a row (invariant I2), so the poisoned insert is
 * unrepresentable; the SET NULL remains for the OTHER direction (a human cancels a draft whose
 * settled row already points at it: the period, outcome and timestamp survive, only the pointer is
 * released, critic probe C3).
 *
 * `due_stamped` records the due date the tick wrote onto the draft at creation (the book's day in `time.zone` +
 * due_days). It is what lets the issue-time re-assert tell a machine stamp from a due date a human
 * negotiated on the waiting draft: equal means machine (re-assert from today), different means human
 * (keep it). The F4 repair, spec §4b.
 *
 * No CHECK constraints on the enum columns, per the §D0 convention: the enums live at their single
 * §H-ENUM source (`enums.ts`), so adding a value is one edit with no migration.
 *
 * The settled index deliberately does NOT lead with `workspace_id`: `recurring_schedule.id` is a
 * global primary key, so `(schedule_id, period_key)` already identifies the tenant and adding the
 * column would WIDEN the constraint (round-2 critic, N1).
 */

export const RECURRING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS recurring_schedule (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  name             TEXT,
  contact_id       TEXT NOT NULL,
  -- The SNAPSHOTTED template positions, stored through the whitelist in recurring.ts: never a live
  -- link to an A10 document, and never carrying a supplyDate (the tick is the single writer of the
  -- Leistungsdatum, critic probes C9/R2).
  lines_json       TEXT NOT NULL,
  currency         TEXT,
  notes            TEXT,
  due_days         INTEGER,
  -- monthly | quarterly | yearly | custom (enums.ts is the enum).
  interval         TEXT NOT NULL,
  custom_days      INTEGER,
  anchor_date      TEXT NOT NULL,
  -- The cursor: the next period this schedule owes. Only ever an occurrence of (anchor, interval).
  next_run_date    TEXT NOT NULL,
  end_date         TEXT,
  max_occurrences  INTEGER,
  occurrences_done INTEGER NOT NULL DEFAULT 0,
  auto_issue       INTEGER NOT NULL DEFAULT 0,
  -- active | paused | ended (enums.ts is the enum). ended is terminal.
  status           TEXT NOT NULL DEFAULT 'active',
  -- THE ACTOR EVERY GENERATION RUNS AS (the G01 fire-path model): resolved live on every tick, so a
  -- demoted or revoked author stops generating with nothing to invalidate.
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS recurring_schedule_due
ON recurring_schedule (workspace_id, status, next_run_date);

CREATE TABLE IF NOT EXISTS recurring_run_log (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  schedule_id   TEXT NOT NULL REFERENCES recurring_schedule(id),
  -- The period being billed (an occurrence date), which is also the Leistungsdatum the tick stamps.
  period_key    TEXT NOT NULL,
  document_id   TEXT REFERENCES document(id) ON DELETE SET NULL,
  -- drafted | issued | discarded | skipped_locked | failed | skipped (enums.ts is the enum).
  outcome       TEXT NOT NULL,
  -- The invoked verb's own rejection code, verbatim, or NULL. Never a stack trace.
  error         TEXT,
  -- The due date the tick stamped on the draft (the book's day (time.zone) + due_days), or NULL. See module note.
  due_stamped   TEXT,
  ran_at        TEXT NOT NULL,
  -- D141 (non-author critic R2, 28.09.2026): the fingerprint of the draft the tick CREATED, on every
  -- row it writes for a waiting auto-issue draft. The next tick issues that draft only while it is
  -- byte-identical (bar the due date), and only a draft a row of this schedule names is the tick's own.
  draft_fingerprint TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS recurring_run_log_settled
ON recurring_run_log (schedule_id, period_key)
WHERE outcome IN ('drafted', 'issued', 'discarded');

CREATE INDEX IF NOT EXISTS recurring_run_log_by_schedule
ON recurring_run_log (workspace_id, schedule_id, ran_at);

-- D234 W2 (US-A12.18, US-A12.19): the settled set gains \`skipped\`. A NEW index name, so an existing book gains it
-- on open with no schema generation (every row it covers is already unique under the index above, which no
-- \`skipped\` row existed for). The index above stays: it is a subset of this one and nothing reads it by name.
CREATE UNIQUE INDEX IF NOT EXISTS recurring_run_log_settled_once
ON recurring_run_log (schedule_id, period_key)
WHERE outcome IN ('drafted', 'issued', 'discarded', 'skipped');

-- US-A12.38 (vat-day-design.md part 3): which periods stand on a document a run made, written once with the document
-- (draftPeriods.ts). One document per period of a Serie. head_key is the period the document was made for. A discarded draft
-- leaves its rows, with no document.
CREATE TABLE IF NOT EXISTS recurring_draft_period (
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  schedule_id   TEXT NOT NULL REFERENCES recurring_schedule(id),
  period_key    TEXT NOT NULL,
  head_key      TEXT NOT NULL,
  document_id   TEXT REFERENCES document(id) ON DELETE SET NULL,
  made_at       TEXT NOT NULL,
  PRIMARY KEY (schedule_id, period_key)
);

-- US-A12.29: the mails of the Serien that send by themselves, append-only; the latest row of an invoice counts (autoSend.ts).
-- outcome: due (written with the settle, before the mail) | sent | failed, with the code of the refusal in error.
CREATE TABLE IF NOT EXISTS recurring_send (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  schedule_id   TEXT NOT NULL REFERENCES recurring_schedule(id),
  period_key    TEXT NOT NULL,
  document_id   TEXT REFERENCES document(id) ON DELETE SET NULL,
  outcome       TEXT NOT NULL,
  error         TEXT,
  at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS recurring_send_by_document
ON recurring_send (workspace_id, document_id);
`;

/**
 * D234 slice W2: the columns A12 adds after its tables first shipped, spread into the store's \`ADDITIVE_COLUMNS\`.
 * Every one is nullable and NULL reads as today's behaviour, so a Serie written before reads as it did.
 *
 *  - \`billing_timing\` (US-A12.7): \`advance\` | \`arrears\`; NULL is advance.
 *  - \`interval_count\`, \`monthly_rule\` (US-A12.17): NULL is 1 and \`day\`.
 *  - \`pending_change\` (US-A12.21): ONE change from a date, JSON {effectiveFrom, lines?, dueDays?, dueDaysRule?, notes?, name?, autoIssue?}.
 *  - \`resume_on\` (US-A12.18): the day a paused Serie resumes by itself.
 *  - \`skip_through\` (US-A12.18): JSON {through, reason}: a resume chose to skip every period due on or before \`through\`.
 *  - \`skip_requests\` (US-A12.19): JSON [{period, reason, by, at}]: single periods a person chose not to bill.
 *  - \`next_only\` (US-A12.10): JSON lines the next billed period carries once. The engine alone writes \`id\`, \`draft\` (the
 *    document a line went with) and \`open\` (a person has to say whether it was billed) on one (\`oneOff.ts\`).
 *  - \`one_off_draft\` (US-A12.10): JSON {documentId, period, ahead} of the last draft a run made, {} when none was made yet.
 *    NULL means one thing only: the documents from before the column have not been looked at.
 *  - \`indexation\`, \`index_proposal\` (US-A12.22): the yearly price clause, and the adjustment waiting to be confirmed.
 *  - \`recurring_run_log.note\`: JSON facts about one run (a skip's reason, the one-off lines consumed, the item prices
 *    used, an unpaid invoice that flagged it, a resume that billed because nobody was there to ask).
 *
 * The tick in \`recurring.ts\` is the one reader that decides with them (D234: every way a period settles is decided
 * in the tick, in one place).
 */
export const RECURRING_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'recurring_schedule', column: 'billing_timing', ddl: 'billing_timing TEXT' },
  { table: 'recurring_schedule', column: 'interval_count', ddl: 'interval_count INTEGER' },
  { table: 'recurring_schedule', column: 'monthly_rule', ddl: 'monthly_rule TEXT' },
  { table: 'recurring_schedule', column: 'pending_change', ddl: 'pending_change TEXT' },
  { table: 'recurring_schedule', column: 'resume_on', ddl: 'resume_on TEXT' },
  { table: 'recurring_schedule', column: 'skip_through', ddl: 'skip_through TEXT' },
  { table: 'recurring_schedule', column: 'skip_requests', ddl: 'skip_requests TEXT' },
  { table: 'recurring_schedule', column: 'next_only', ddl: 'next_only TEXT' },
  { table: 'recurring_schedule', column: 'indexation', ddl: 'indexation TEXT' },
  { table: 'recurring_schedule', column: 'index_proposal', ddl: 'index_proposal TEXT' },
  { table: 'recurring_run_log', column: 'note', ddl: 'note TEXT' },
  // D234 W4 (US-A12.24): the contract terms, shown and reminded, never enforced; and why a Serie ended.
  { table: 'recurring_schedule', column: 'notice_days', ddl: 'notice_days INTEGER' },
  { table: 'recurring_schedule', column: 'minimum_term_end', ddl: 'minimum_term_end TEXT' },
  { table: 'recurring_schedule', column: 'renewal_months', ddl: 'renewal_months INTEGER' },
  { table: 'recurring_schedule', column: 'end_reason', ddl: 'end_reason TEXT' },
  // D234 W5 (US-A12.38, row cyc-prebill): how many periods one invoice bills ahead; NULL is 1 (today's behaviour).
  { table: 'recurring_schedule', column: 'prebill_periods', ddl: 'prebill_periods INTEGER' },
  // US-A12.15: the customer's own reference (the Bestellnummer), put on every invoice of the Serie.
  { table: 'recurring_schedule', column: 'customer_reference', ddl: 'customer_reference TEXT' },
  // US-A12.40: how `due_days` are counted; NULL is plain days.
  { table: 'recurring_schedule', column: 'due_days_rule', ddl: 'due_days_rule TEXT' },
  // US-A12.10: the last draft a run made, and whether the documents from before this column were looked at.
  { table: 'recurring_schedule', column: 'one_off_draft', ddl: 'one_off_draft TEXT' },
  // US-A12.29: the Serie mails the invoices it issues; NULL and 0 are off. And who switched it on.
  { table: 'recurring_schedule', column: 'auto_send', ddl: 'auto_send INTEGER' },
  { table: 'recurring_schedule', column: 'auto_send_by', ddl: 'auto_send_by TEXT' },
];
