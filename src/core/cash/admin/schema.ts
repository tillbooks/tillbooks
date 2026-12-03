/**
 * D243, cluster R: the `admin` slice (R06 several Kassen, R07 procedure)'s tables, concatenated onto
 * `CASH_SCHEMA_SQL` by `../schema.ts`. Plain `CREATE ... IF NOT EXISTS`, every table carries `workspace_id`
 * (§H-TENANT).
 *
 * `cash_transfer` is the money fact of R06 ka-multi-transfer: one row per `transfer_cash`, naming the two
 * Kassen, the amount in the Kassen's currency and the journal entry that moved it. Append-only (the triggers
 * below), like every record of a money fact: a wrong transfer is corrected by `reverse_entry` of its entry,
 * which the cash book of both Kassen shows, never by changing this row.
 */
export const CASH_ADMIN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cash_transfer (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  from_register_id TEXT NOT NULL REFERENCES cash_register(id),
  to_register_id   TEXT NOT NULL REFERENCES cash_register(id),
  amount_minor     INTEGER NOT NULL CHECK (amount_minor > 0),
  currency         TEXT NOT NULL,
  date             TEXT NOT NULL,
  text             TEXT NOT NULL,
  entry_id         TEXT NOT NULL REFERENCES journal_entry(id),
  created_at       TEXT NOT NULL,
  created_by       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cash_transfer_by_workspace ON cash_transfer (workspace_id, date);
CREATE TRIGGER IF NOT EXISTS cash_transfer_no_update
  BEFORE UPDATE ON cash_transfer
  BEGIN SELECT RAISE(ABORT, 'cash_transfer is append-only'); END;
CREATE TRIGGER IF NOT EXISTS cash_transfer_no_delete
  BEFORE DELETE ON cash_transfer
  BEGIN SELECT RAISE(ABORT, 'cash_transfer is append-only'); END;
`;
