/**
 * «Diese Kosten haben keine MWST», said by a person or an agent (gap chk-no-code, 24.12.2026). Its own leaf file (no imports)
 * so `store/schema.ts` can concatenate it. The verbs live in `./noCode.ts`, the reading in `./missingCode.ts`.
 *
 * Append-only: a `stated` row stands until a `withdrawn` row names it (`withdraws`), nothing else ends it. `entry` answers for the
 * cost lines of that one booking. `supplier` answers for one cost account (`account_id`) of every booking the bank printed the
 * same counterparty name on as on `bank_txn_id`, the line it was said for: a bank line never changes, a booking can be matched to another
 * one. The name itself is read from that line and never copied here, so there is no second place that holds it.
 */
export const VAT_NO_CODE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vat_no_code_statement (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL REFERENCES workspace(id),
  action          TEXT NOT NULL CHECK (action IN ('stated', 'withdrawn')),
  scope           TEXT NOT NULL CHECK (scope IN ('entry', 'supplier')),
  entry_id        TEXT NOT NULL REFERENCES journal_entry(id),
  account_id      TEXT REFERENCES account(id),
  bank_txn_id     TEXT REFERENCES bank_txn(id),
  withdraws       TEXT UNIQUE REFERENCES vat_no_code_statement(id),
  reason          TEXT,
  request         TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor           TEXT NOT NULL,
  recorded_at     TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key),
  CHECK ((action = 'withdrawn') = (withdraws IS NOT NULL)),
  CHECK ((scope = 'supplier') = (account_id IS NOT NULL)),
  CHECK ((scope = 'supplier') = (bank_txn_id IS NOT NULL))
);

CREATE TRIGGER IF NOT EXISTS vat_no_code_statement_no_update
BEFORE UPDATE ON vat_no_code_statement
BEGIN
  SELECT RAISE(ABORT, 'vat_no_code_statement_append_only');
END;

CREATE TRIGGER IF NOT EXISTS vat_no_code_statement_no_delete
BEFORE DELETE ON vat_no_code_statement
BEGIN
  SELECT RAISE(ABORT, 'vat_no_code_statement_append_only');
END;
`;
