/**
 * D243, cluster R: the `book` slice's tables, concatenated onto `CASH_SCHEMA_SQL` by `../schema.ts`.
 * Plain `CREATE ... IF NOT EXISTS`, every table carries `workspace_id` (§H-TENANT).
 *
 * `cash_reason` is configuration (a Grund: its direction, counter account and VAT code), changed in place and
 * archived, never deleted (a booked entry keeps the figures it was booked with in its own row and in the journal).
 *
 * `cash_book_entry` is R01's SIDECAR to one posted A02 entry: the reason, the party, the purpose, the Beleg ids,
 * the Eigenbeleg mark and the per-Kasse number. It records a money fact, so it is APPEND-ONLY: the triggers abort
 * any UPDATE or DELETE (GeBüV Art. 3, the `hausbuch` shape). A correction is a reversing entry in the journal; the
 * cash book reads the journal, so the reversal shows there without touching this row. The per-Kasse number
 * (`cash_number`, ka-book-series) is unique per register and assigned as MAX + 1 inside the write transaction:
 * gapless because a row is never deleted, never reused for the same reason.
 */
export const CASH_BOOK_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cash_reason (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  code                   TEXT NOT NULL,
  name                   TEXT NOT NULL,
  direction              TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  kind                   TEXT NOT NULL DEFAULT 'normal' CHECK (kind IN ('normal', 'private', 'transit', 'private_goods')),
  counter_account_number TEXT,
  vat_code               TEXT,
  archived               INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL,
  created_by             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  updated_by             TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_reason_code_per_workspace ON cash_reason (workspace_id, code);

CREATE TABLE IF NOT EXISTS cash_book_entry (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  register_id        TEXT NOT NULL REFERENCES cash_register(id),
  entry_id           TEXT NOT NULL REFERENCES journal_entry(id),
  direction          TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  amount_minor       INTEGER NOT NULL CHECK (amount_minor > 0),
  date               TEXT NOT NULL,
  reason_id          TEXT,
  counter_account_id TEXT NOT NULL REFERENCES account(id),
  vat_code           TEXT,
  party              TEXT,
  purpose            TEXT,
  text               TEXT,
  beleg_file_ids     TEXT NOT NULL DEFAULT '[]',
  eigenbeleg         INTEGER NOT NULL DEFAULT 0,
  cash_number        INTEGER,
  idempotency_key    TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  created_by         TEXT NOT NULL
);
-- kasse-2: the parts of a slip split by VAT rate or Grund, only where there is more than one. The parts add up to the
-- entry's amount, and the row above keeps the Grund and the VAT code only where every part shares it.
CREATE TABLE IF NOT EXISTS cash_book_entry_part (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  cash_entry_id      TEXT NOT NULL REFERENCES cash_book_entry(id),
  seq                INTEGER NOT NULL,
  amount_minor       INTEGER NOT NULL CHECK (amount_minor > 0),
  reason_id          TEXT,
  counter_account_id TEXT NOT NULL REFERENCES account(id),
  vat_code           TEXT,
  text               TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS cash_book_entry_part_seq ON cash_book_entry_part (workspace_id, cash_entry_id, seq);
CREATE TRIGGER IF NOT EXISTS cash_book_entry_part_no_update BEFORE UPDATE ON cash_book_entry_part
BEGIN SELECT RAISE(ABORT, 'cash_book_entry_part is append-only: book a reversing entry'); END;
CREATE TRIGGER IF NOT EXISTS cash_book_entry_part_no_delete BEFORE DELETE ON cash_book_entry_part
BEGIN SELECT RAISE(ABORT, 'cash_book_entry_part is append-only: book a reversing entry'); END;
CREATE UNIQUE INDEX IF NOT EXISTS cash_book_entry_by_entry ON cash_book_entry (workspace_id, entry_id);
CREATE UNIQUE INDEX IF NOT EXISTS cash_book_entry_number ON cash_book_entry (workspace_id, register_id, cash_number)
  WHERE cash_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS cash_book_entry_by_register ON cash_book_entry (workspace_id, register_id, date);
CREATE TRIGGER IF NOT EXISTS cash_book_entry_no_update BEFORE UPDATE ON cash_book_entry
BEGIN SELECT RAISE(ABORT, 'cash_book_entry is append-only: book a reversing entry'); END;
CREATE TRIGGER IF NOT EXISTS cash_book_entry_no_delete BEFORE DELETE ON cash_book_entry
BEGIN SELECT RAISE(ABORT, 'cash_book_entry is append-only: book a reversing entry'); END;
`;
