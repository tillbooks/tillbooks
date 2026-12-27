/**
 * A15's three tables, kept in A15's own module (the pattern A14/A17/E00 established: a capability's
 * DDL sits beside the code that writes it and is concatenated onto `SCHEMA_SQL` at the store, so
 * concurrent capability branches never all edit one long string in `store/schema.ts`).
 *
 * WHAT IS STORED AND WHAT IS DERIVED, because dunning sits on top of three other capabilities'
 * truth and must not copy any of it:
 *
 *  - **Overdue-ness is never stored.** A run's items are a FROZEN SNAPSHOT of what A16's open-item
 *    derivation said on `run_date`, kept so the letter a person issued remains the letter that was
 *    issued (a reminder is evidence of what was demanded, §H-AUDIT-adjacent). Whether an invoice is
 *    STILL open is always A16's live answer, which is why `propose` reads A16 fresh every time and
 *    a paid invoice simply never appears again.
 *  - **The fee's money effect lives in the LEDGER**, as one posted `journal_entry`
 *    (`source='dunning'`) whose id is `fee_entry_id`. The `fee_minor` per item is the letter's
 *    figure and A16's per-document attribution key; the Rappen that move are the entry's, and a
 *    mistaken run's fee is reversed by `dunning_fee_reverse` (D169), never by editing a row here.
 *  - **The Verzugszins note is display-only** (`interest_minor`, frozen at issue): Art. 104 OR
 *    default interest is computed for the debtor's information and never posted. The "never booked"
 *    rule is §6b-fixed; there is deliberately no column that could carry an interest entry id.
 *  - **The letter's DEMAND freezes at issue (D73, owner-decided 31.07.2026).** `principal_minor`
 *    (the invoice's own open amount, net of earlier fees) and `demanded_fee_minor` (the fee the
 *    letter actually asks for: the fee IF it booked at issue, 0 when a period lock deferred it)
 *    are the issue-time snapshot `renderDunningPdf` renders every FIGURE from, always.
 *    `fee_booked` remains the LEDGER's attribution flag and may flip later (the C8 recovery); the
 *    demand columns never move, so a reprint states exactly the amounts the debtor's letter
 *    states (the party blocks render current master data, critic S4), and a fee recovered after
 *    sending joins the NEXT escalation letter (through A16's open item) rather than rewriting a
 *    mailed one. On a row ISSUED before these columns existed both read the ALTER default 0:
 *    `demanded_fee_minor = 0` honestly under-demands, `principal_minor = 0` means NOT SNAPSHOTTED
 *    and the renderer falls back to `overdue_minor` (critic S2).
 *
 * `dunning_config` is one row per level (1..3), replaced in place like `aging_bucket_config`: a
 * dunning policy is current, not historical. The levels an item has actually been through ARE
 * historical and live in `dunning_item` rows of issued runs. `min_interval_days` (K-60) is the
 * per-level SPACING gate the absolute `days_overdue` threshold alone never gave: without it an
 * invoice already past all three thresholds escalated 1->2->3 in three daily runs. It is
 * constant-defaulted 10 so a pre-K-60 file widens on open with the safe cadence, never 0.
 *
 * D233 (P2, the letter): `deadline_days` freezes the level's payment window at issue (US-A15.8; the
 * pay-by date is the letter date plus these days, derived, never stored twice); `interest_from` and
 * `interest_days` freeze the Verzugszins start and its day count (US-A15.9, `dunning.interest_from`);
 * `party_snapshot` freezes the creditor block, the creditor IBAN, the debtor block and the locale per
 * debtor (US-A15.7, D233 decision 2), the same JSON on every item of the debtor's group, written once in
 * the issue transaction and never rewritten. All four are NULL on a row issued before this build: the
 * renderer then reads live data and says so ("Stand heute").
 *
 * D251 (decisions 2 and 3): `reminder_account` freezes, PER ITEM (a run can dun one debtor in several
 * currencies), the account the reminder asks this invoice to be paid into where D251 decides it, together with
 * the mode the item was issued under: the reminder of an invoice issued before S1a
 * (`dunning.legacy_reminder_account`: `freeze` or `profile_only`) and the reminder of a frozen QR-IBAN invoice on a
 * non-CHF bill, whatever the run date (`dunning.reminder_account_after_cutover`: `currency_account` or `frozen`;
 * before the cutover `currency_account` holds the mode alone, the invoice's own account, until a re-issue dated
 * from the cutover resolves it). JSON (`ReminderAccount` in `./pdf.ts`): the rule, the mode, and under `freeze` or
 * `currency_account` the IBAN, the reference type and the reference, or the named reason there is no payment
 * part. Written in the issue transaction, by the same UPDATE that freezes the figures, and rewritten only by the
 * D174 re-freeze of a letter nothing of which has left (a re-issued letter is a new letter: the same rule and
 * mode, the account resolved again from its new party snapshot on its letter date). NULL on every item D251 does
 * not decide and on every run issued before D251: that item keeps the path it had, a re-issue included.
 *
 * `send_error` and `sent_at` on the item carry the per-debtor outbound outcome (P9: a run whose
 * relay failed for one debtor stays `issued`, and a retry sends only what has not gone out).
 *
 * D254 item 5 (a letter sent by post): `dunning_posting` is the FACT that a person put one debtor's letter in the
 * post, one row per item of that letter, with the day it went out (`posted_on`) and who recorded it when. The same
 * transaction stamps the items' `sent_at` with the moment of recording (the module's one "this letter has left"
 * state, so `send_dunning_run` answers `already_sent`, a fee reversal never re-freezes it and the run turns `sent`
 * when every letter has left), so a posted letter IS a sent one everywhere, and `dunning_posting` tells it apart
 * from an emailed one and carries its real day. APPEND-ONLY by trigger (the `payment_plan` precedent): a posting is
 * never edited or deleted, and UNIQUE per item, so a second posting of one letter cannot exist (idempotent on rows).
 * A new table rather than new `dunning_item` columns: `CREATE TABLE IF NOT EXISTS` widens an existing book on open,
 * and the item row an emailed letter shares keeps its shape. It names no contact (the letter's debtor is its items').
 * `email_in_flight` keeps what the posting's `send_error = NULL` would otherwise erase: the letter's email was on the
 * wire (`dispatching`) when it was posted, so the liquidity forecast (A40) can still treat that email as possibly
 * reaching the customer (critic r2 MAJOR). `changed_items` and `reason` are the audited override of owner answer C.
 */

import { DUNNING_EDIT_SCHEMA_SQL } from './editSchema.js';

export const DUNNING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dunning_config (
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  level                  INTEGER NOT NULL CHECK (level IN (1, 2, 3)),
  days_overdue           INTEGER NOT NULL,
  min_interval_days      INTEGER NOT NULL DEFAULT 10,
  deadline_days          INTEGER NOT NULL DEFAULT 10,
  fee_minor              INTEGER NOT NULL DEFAULT 0,
  book_fee               INTEGER NOT NULL DEFAULT 0,
  fee_income_account_id  TEXT,
  tax_code               TEXT,
  show_interest          INTEGER NOT NULL DEFAULT 0,
  interest_bp            INTEGER NOT NULL DEFAULT 500,
  template_key           TEXT NOT NULL DEFAULT 'standard',
  updated_at             TEXT NOT NULL,
  PRIMARY KEY (workspace_id, level)
);

CREATE TABLE IF NOT EXISTS dunning_run (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  run_date            TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'issued', 'sent')),
  fee_entry_id        TEXT,
  fee_skipped_reason  TEXT,
  created_by          TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  issued_at           TEXT,
  sent_at             TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS dunning_run_per_day
  ON dunning_run (workspace_id, run_date);

CREATE TABLE IF NOT EXISTS dunning_item (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  run_id          TEXT NOT NULL REFERENCES dunning_run(id),
  document_id     TEXT NOT NULL,
  debtor_id       TEXT NOT NULL,
  level           INTEGER NOT NULL CHECK (level IN (1, 2, 3)),
  currency        TEXT NOT NULL,
  overdue_minor   INTEGER NOT NULL,
  fee_minor       INTEGER NOT NULL DEFAULT 0,
  fee_booked      INTEGER NOT NULL DEFAULT 0,
  principal_minor INTEGER NOT NULL DEFAULT 0,
  demanded_fee_minor INTEGER NOT NULL DEFAULT 0,
  days_overdue    INTEGER NOT NULL,
  due_date        TEXT,
  number          TEXT,
  interest_minor  INTEGER,
  sent_at         TEXT,
  send_error      TEXT,
  deadline_days   INTEGER,
  interest_from   TEXT,
  interest_days   INTEGER,
  party_snapshot  TEXT,
  reminder_account TEXT,
  letter_text      TEXT,
  taken_back_on    TEXT
);

CREATE INDEX IF NOT EXISTS dunning_item_run ON dunning_item (workspace_id, run_id);
CREATE INDEX IF NOT EXISTS dunning_item_document ON dunning_item (workspace_id, document_id);

CREATE TABLE IF NOT EXISTS dunning_posting (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  run_id       TEXT NOT NULL REFERENCES dunning_run(id),
  item_id      TEXT NOT NULL REFERENCES dunning_item(id),
  posted_on    TEXT NOT NULL,
  recorded_by  TEXT NOT NULL,
  recorded_at  TEXT NOT NULL,
  -- D254 critic r2: 1 when the letter's email was on the wire (dispatching) when it was posted; a later dispatch
  -- record settles it, else the email may still have reached the customer.
  email_in_flight INTEGER NOT NULL DEFAULT 0,
  -- D254 owner C: the invoices that had changed since issue on the posting day ([{documentId, reason}], JSON) and the
  -- person's reason for posting the letter anyway; NULL when nothing had changed (a reason given anyway is kept).
  changed_items TEXT,
  reason        TEXT,
  UNIQUE (workspace_id, item_id)
);

-- US-A15.20: what a customer still had with us when a reminder was issued ('named'), or that covered everything so no
-- reminder went out ('left_out'), and a one-time override of dunning.net_credits with its reason ('override'; no run
-- when it left everyone out). Written
-- once, never edited; a discarded proposal takes its rows with it, as it takes its items.
CREATE TABLE IF NOT EXISTS dunning_credit (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  run_id          TEXT REFERENCES dunning_run(id),
  kind            TEXT NOT NULL CHECK (kind IN ('named', 'left_out', 'override')),
  debtor_id       TEXT,
  currency        TEXT,
  asked_minor     INTEGER,
  credit_minor    INTEGER,
  prepaid_minor   INTEGER,
  document_ids    TEXT,
  override_mode   TEXT,
  override_reason TEXT,
  recorded_by     TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  CHECK (kind = 'override' OR (run_id IS NOT NULL AND debtor_id IS NOT NULL AND currency IS NOT NULL AND asked_minor IS NOT NULL
         AND credit_minor IS NOT NULL AND prepaid_minor IS NOT NULL AND document_ids IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS dunning_credit_run ON dunning_credit (workspace_id, run_id);
CREATE UNIQUE INDEX IF NOT EXISTS dunning_credit_named_once ON dunning_credit (workspace_id, run_id, debtor_id, currency) WHERE kind = 'named';

CREATE TRIGGER IF NOT EXISTS dunning_credit_no_update
BEFORE UPDATE ON dunning_credit
BEGIN
  SELECT RAISE(ABORT, 'dunning_credit is written once');
END;

CREATE TRIGGER IF NOT EXISTS dunning_credit_no_delete
BEFORE DELETE ON dunning_credit
WHEN OLD.run_id IS NULL OR EXISTS (SELECT 1 FROM dunning_run r WHERE r.id = OLD.run_id AND r.status <> 'proposed')
BEGIN
  SELECT RAISE(ABORT, 'dunning_credit of an issued run stands');
END;

CREATE INDEX IF NOT EXISTS dunning_posting_run ON dunning_posting (workspace_id, run_id);

CREATE TRIGGER IF NOT EXISTS dunning_posting_no_update
BEFORE UPDATE ON dunning_posting
BEGIN
  SELECT RAISE(ABORT, 'dunning_posting is append-only');
END;

CREATE TRIGGER IF NOT EXISTS dunning_posting_no_delete
BEFORE DELETE ON dunning_posting
BEGIN
  SELECT RAISE(ABORT, 'dunning_posting is append-only');
END;
${DUNNING_EDIT_SCHEMA_SQL}`;
