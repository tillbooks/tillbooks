/**
 * A07 US-A07.33: the return as it was filed. One append-only row per filing of a span of days, holding the whole answer
 * of `vat_return` as TILL gave it that day, so a later repair of the engine never changes what a filed period shows.
 * Its own leaf file (no imports) so `store/schema.ts` can concatenate it. The writer is `./keptReturn.ts`, the only file
 * that inserts here; the take-over of periods sealed before the table is `./keptTakeOver.ts`.
 *
 * `outcome` is `figures`, or `no_figures` with the code the return answered (`compute_failed` when it threw): a record
 * that the period was marked, never a form. `follows_id` names the row this one comes after. There is no unique index on
 * the idempotency key on purpose: one key may mark two periods.
 */

/**
 * Which state of the computation wrote a row. A build that changes what the return computes from rows that already exist
 * raises it by one. It may be above 0 only once a PUBLISHED version creates the table, so that a book upgraded release by
 * release has kept its filed periods before any figure moves (`ops/kept-return-gate.mjs`, `till.publishedBookGeneration`).
 */
export const VAT_RETURN_REVISION: number = 0;

/** The book generation that creates the table. */
export const VAT_KEPT_GENERATION = 82;

export const VAT_RETURN_KEPT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_return_kept (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  period                TEXT NOT NULL,
  period_start          TEXT NOT NULL,
  period_end            TEXT NOT NULL,
  rhythm                TEXT NOT NULL CHECK (rhythm IN ('monthly', 'quarterly', 'half_yearly', 'annual')),
  seq                   INTEGER NOT NULL CHECK (seq >= 1),
  origin                TEXT NOT NULL CHECK (origin IN ('filed', 'cutover', 'upgrade', 'correction', 'taken_over')),
  follows_id            TEXT REFERENCES vat_return_kept(id),
  outcome               TEXT NOT NULL CHECK (outcome IN ('figures', 'no_figures')),
  refusal_code          TEXT,
  refusal_message       TEXT,
  answer_json           TEXT,
  answer_shape          INTEGER NOT NULL,
  reductions_line       TEXT CHECK (reductions_line IN ('in_200', 'own_line')),
  reductions_base_minor INTEGER,
  correction_way        TEXT CHECK (correction_way IN ('korrekturabrechnung', 'jahresabstimmung', 'other')),
  note                  TEXT,
  till_version          TEXT NOT NULL,
  return_revision       INTEGER NOT NULL,
  store_generation      INTEGER NOT NULL,
  idempotency_key       TEXT,
  actor                 TEXT NOT NULL,
  taken_at              TEXT NOT NULL,
  CHECK ((outcome = 'figures') = (answer_json IS NOT NULL)),
  CHECK ((outcome = 'no_figures') = (refusal_code IS NOT NULL)),
  UNIQUE (workspace_id, period_start, period_end, seq)
);

CREATE TRIGGER IF NOT EXISTS vat_return_kept_no_update
BEFORE UPDATE ON vat_return_kept
BEGIN
  SELECT RAISE(ABORT, 'vat_return_kept_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_return_kept_no_delete
BEFORE DELETE ON vat_return_kept
BEGIN
  SELECT RAISE(ABORT, 'vat_return_kept_append_only');
END;
`;
