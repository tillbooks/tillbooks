/**
 * D239 (area 09), B02's own DDL, kept beside the code that writes it (the B00/B01/B04 pattern), so concurrent
 * capability branches never all edit one long string in `store/schema.ts`.
 *
 * - `time_entry.billed_from_status` (pj-appr-lock-bill, n8): the status an entry held when a draft claimed it,
 *   `approved` or `locked`. A release restores it, so a locked hour released from a draft is locked again. NULL on
 *   every row from before reads as `approved`, today's behaviour.
 * - `document_line.account_override_id` (pj-acct-revenue, e6): the revenue account an hours line books when it
 *   carries no item (A11 `revenueAccountFor`: the item's account, then this, then
 *   `invoices.default_revenue_account`). Written by B02's generation only; NULL everywhere else.
 * - `project_fee_billing`: each fixed-fee or milestone line drafted for a project (pj-bill-fixed, pj-bill-milestone).
 * - `time_billing_release`: the audit row of every hour B02 gave back (a cancelled or rewritten draft, a hand
 *   release, a credit note). Never updated; a credit note releases an entry once (unique pair).
 */

export const BILLING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS time_billing_release (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  time_entry_id    TEXT NOT NULL,
  invoice_id       TEXT,
  invoice_line_id  TEXT,
  credit_note_id   TEXT,
  cause            TEXT NOT NULL,
  restored_status  TEXT NOT NULL,
  released_at      TEXT NOT NULL,
  actor            TEXT
);
CREATE INDEX IF NOT EXISTS time_billing_release_entry ON time_billing_release (workspace_id, time_entry_id);
CREATE UNIQUE INDEX IF NOT EXISTS time_billing_release_credit_once
  ON time_billing_release (workspace_id, credit_note_id, time_entry_id) WHERE credit_note_id IS NOT NULL;
-- D239 pj-bill-fixed, pj-bill-milestone: every fee line B02 drafted for a project (the whole fee, the rest, or a
-- phase's fee at its milestone). "Already billed" counts the rows whose invoice still exists and is not cancelled,
-- so a deleted draft gives its fee back without a write here.
CREATE TABLE IF NOT EXISTS project_fee_billing (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  project_id       TEXT NOT NULL,
  phase_id         TEXT,
  kind             TEXT NOT NULL,
  invoice_id       TEXT NOT NULL,
  invoice_line_id  TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_fee_billing_project ON project_fee_billing (workspace_id, project_id);
CREATE TRIGGER IF NOT EXISTS time_billing_release_no_update BEFORE UPDATE ON time_billing_release
BEGIN SELECT RAISE(ABORT, 'time_billing_release is append-only'); END;
`;

export const BILLING_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'time_entry', column: 'billed_from_status', ddl: 'billed_from_status TEXT' },
  { table: 'document_line', column: 'account_override_id', ddl: 'account_override_id TEXT' },
];
