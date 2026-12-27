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
 * - `stock_movement_billing` (J02 US-J02.9): goods taken for a project, claimed by an invoice line. A movement is
 *   append-only, so the claim cannot stand on it; one live row per movement (partial unique index), and a row given
 *   back stays as the trail.
 * - `project_ceiling_override`: a draft that answered a Kostendach differently than the setting, with the reason.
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
  actor            TEXT,
  -- US-B02.37: the entry as it was billed (JSON, 'BILLED_FACTS'). NULL on a row from before: the entry's history decides.
  billed_as        TEXT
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
CREATE TABLE IF NOT EXISTS project_ceiling_override (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  project_id       TEXT NOT NULL,
  invoice_id       TEXT NOT NULL,
  mode             TEXT NOT NULL,
  reason           TEXT NOT NULL,
  actor            TEXT NOT NULL,
  at               TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_ceiling_override_project ON project_ceiling_override (workspace_id, project_id, at);
CREATE TRIGGER IF NOT EXISTS project_ceiling_override_no_update BEFORE UPDATE ON project_ceiling_override
BEGIN SELECT RAISE(ABORT, 'project_ceiling_override is append-only'); END;
CREATE TRIGGER IF NOT EXISTS project_ceiling_override_no_delete BEFORE DELETE ON project_ceiling_override
BEGIN SELECT RAISE(ABORT, 'project_ceiling_override is append-only'); END;
CREATE TRIGGER IF NOT EXISTS time_billing_release_no_update BEFORE UPDATE ON time_billing_release
BEGIN SELECT RAISE(ABORT, 'time_billing_release is append-only'); END;
CREATE TABLE IF NOT EXISTS stock_movement_billing (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  movement_id      TEXT NOT NULL REFERENCES stock_movement(id),
  project_id       TEXT NOT NULL REFERENCES project(id),
  invoice_id       TEXT NOT NULL,
  -- Follows a rewritten draft line while the claim is live.
  invoice_line_id  TEXT NOT NULL,
  -- Whole stock units the line bills: what had not come back when it was drafted.
  qty              INTEGER NOT NULL,
  claimed_at       TEXT NOT NULL,
  claimed_by       TEXT,
  released_at      TEXT,
  released_by      TEXT,
  -- The credit note that gave the goods back, when one did.
  credit_note_id   TEXT
);
-- Billed at most once, whatever draft asks.
CREATE UNIQUE INDEX IF NOT EXISTS stock_movement_billing_live
  ON stock_movement_billing (workspace_id, movement_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS stock_movement_billing_line ON stock_movement_billing (workspace_id, invoice_line_id);
CREATE INDEX IF NOT EXISTS stock_movement_billing_project ON stock_movement_billing (workspace_id, project_id);
CREATE TRIGGER IF NOT EXISTS stock_movement_billing_no_mutate BEFORE UPDATE ON stock_movement_billing
WHEN OLD.released_at IS NOT NULL OR OLD.id <> NEW.id OR OLD.workspace_id <> NEW.workspace_id
  OR OLD.movement_id <> NEW.movement_id OR OLD.project_id <> NEW.project_id OR OLD.qty <> NEW.qty
BEGIN SELECT RAISE(ABORT, 'stock_movement_billing is append-only'); END;
CREATE TRIGGER IF NOT EXISTS stock_movement_billing_no_delete BEFORE DELETE ON stock_movement_billing
BEGIN SELECT RAISE(ABORT, 'stock_movement_billing is append-only'); END;
`;

export const BILLING_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // US-B02.35: the project the hours were billed on; an hour given back can move to another one.
  { table: 'time_billing_release', column: 'project_id', ddl: 'project_id TEXT' },
  { table: 'time_entry', column: 'billed_from_status', ddl: 'billed_from_status TEXT' },
  { table: 'time_billing_release', column: 'billed_as', ddl: 'billed_as TEXT' },
  { table: 'document_line', column: 'account_override_id', ddl: 'account_override_id TEXT' },
];
