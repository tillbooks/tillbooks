/**
 * US-A11.36: the bank account somebody chose for one customer's invoices, or for one draft invoice, while it is not the
 * account of the currency (`invoices.bank_account_by_currency`). One row per customer and currency, one per document.
 * A reference and no money: an issue freezes the account on the invoice itself (`document_snapshot`), and a later change
 * here moves nothing issued. `scope_id` is polymorphic (contact.id or document.id), so it carries no REFERENCES.
 */
export const INVOICE_ACCOUNT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS invoice_account_choice (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  -- contact | document (invoiceAccount.ts)
  scope_kind       TEXT NOT NULL,
  scope_id         TEXT NOT NULL,
  currency         TEXT NOT NULL,
  bank_account_id  TEXT NOT NULL REFERENCES bank_account(id),
  chosen_by        TEXT NOT NULL,
  chosen_at        TEXT NOT NULL,
  UNIQUE (workspace_id, scope_kind, scope_id, currency)
);

CREATE INDEX IF NOT EXISTS invoice_account_choice_by_account ON invoice_account_choice (workspace_id, bank_account_id);
`;
