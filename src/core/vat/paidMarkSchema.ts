/**
 * F00 «MWST fällig» (owner, 23.12.2026: «Yes, one click»): what a person, or an agent's approved proposal, SAID about the
 * payment of a MWST period. Its own leaf file (no imports) so `store/schema.ts` can concatenate it (the
 * `dueExtensionSchema.ts` precedent). The verb lives in `./markPaid.ts`, the reading in `./paidWords.ts`.
 *
 * One row per period and statement, never updated or deleted. A `paid` row stands until a `withdrawn` row names it
 * (`withdraws`), or until the booking it names (`entry_id`) is reversed. Nothing else ends it. `net_minor` is what the return
 * said at that moment (null when it was refused), and `vat_method` the method it was computed under: after
 * another method the word counts as that sum (`paidCover`). A statement for several periods is one
 * row each: those of the older ones point at the first with `said_with`. `request` is what was asked under the key.
 */
export const VAT_PAID_MARK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_paid_mark (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  period_label    TEXT NOT NULL,
  vat_method      TEXT,
  action          TEXT NOT NULL CHECK (action IN ('paid', 'withdrawn')),
  entry_id        TEXT REFERENCES journal_entry(id),
  net_minor       INTEGER,
  reason          TEXT,
  said_with       TEXT REFERENCES vat_paid_mark(id),
  withdraws       TEXT UNIQUE REFERENCES vat_paid_mark(id),
  request         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key, period_label),
  CHECK ((action = 'withdrawn') = (withdraws IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS vat_paid_mark_by_period
ON vat_paid_mark (workspace_id, period_label);

CREATE TRIGGER IF NOT EXISTS vat_paid_mark_no_update
BEFORE UPDATE ON vat_paid_mark
BEGIN
  SELECT RAISE(ABORT, 'vat_paid_mark_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_paid_mark_no_delete
BEFORE DELETE ON vat_paid_mark
BEGIN
  SELECT RAISE(ABORT, 'vat_paid_mark_append_only');
END;
`;

/** For a book whose table is older: its rows read NULL, and the label says the method where it can (`standingWords`). */
export const VAT_PAID_MARK_ADDITIVE_COLUMNS = [{ table: 'vat_paid_mark', column: 'vat_method', ddl: 'vat_method TEXT' }] as const;
