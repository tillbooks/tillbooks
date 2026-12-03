/**
 * Verkauf S1a (D232, A10 US-A10.6): THE WRITE-ONCE ARTIFACTS OF AN ISSUED INVOICE.
 *
 * One row per issued invoice, written by `writeIssuedArtifacts` (`./issuedArtifacts.ts`) inside the issue
 * transaction and never again: the debtor, creditor and bank blocks as issued, the locale, the head and the
 * lines, the Swiss QR payload string and the pinned PDF. Every egress of an issued invoice serves these
 * artifacts (`issuedArtifacts`) and never rebuilds them from live rows.
 *
 *  - `UNIQUE(workspace_id, document_id)`: one snapshot per invoice; a replay of the issue writes none.
 *  - `qr_reference` (the form the payload carries) is NULL exactly when `qr_payload` is NULL, and UNIQUE per
 *    workspace over the issued snapshots, so two invoices can never freeze the same reference.
 *  - `qrr_reference` and `scor_reference` are BOTH forms the invoice number yields (the pair
 *    `documentReferences` derives, payments/payment.ts), so the encoder's frozen-account check
 *    (`buildQrBillPayload`, ./qrbill.ts) catches a rebuild after the creditor switched IBAN kind.
 *  - `stored_file_id` REFERENCES `stored_file(id)`: `files_delete` answers `file_in_use` for an archived PDF.
 *  - The triggers refuse every UPDATE and DELETE with RAISE(ABORT), the `journal_entry` precedent; that shape
 *    is what the landscape copy suspends while it builds a masked clone (landscape/copy.ts). The DELETE after
 *    `retention_until` is a recorded follow-up (A10 §10), never a hole in the trigger.
 *
 * §H-TENANT: every reader scopes by `workspace_id`.
 */

export const DOCUMENT_SNAPSHOT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS document_snapshot (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  document_id      TEXT NOT NULL REFERENCES document(id),
  origin           TEXT NOT NULL DEFAULT 'issued' CHECK (origin IN ('issued', 'migrated')),
  snapshot_version INTEGER NOT NULL,
  payload_json     TEXT NOT NULL,
  qr_reference     TEXT,
  qrr_reference    TEXT,
  scor_reference   TEXT,
  qr_payload       TEXT,
  stored_file_id   TEXT REFERENCES stored_file(id),
  pdf_sha256       TEXT,
  created_at       TEXT NOT NULL,
  CHECK ((qr_reference IS NULL) = (qr_payload IS NULL)),
  CHECK ((stored_file_id IS NULL) = (pdf_sha256 IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS document_snapshot_one_per_document
  ON document_snapshot (workspace_id, document_id);

CREATE UNIQUE INDEX IF NOT EXISTS document_snapshot_frozen_reference
  ON document_snapshot (workspace_id, qr_reference)
  WHERE qr_reference IS NOT NULL AND origin = 'issued';

CREATE INDEX IF NOT EXISTS document_snapshot_by_qrr
  ON document_snapshot (workspace_id, qrr_reference) WHERE qr_payload IS NOT NULL;

CREATE INDEX IF NOT EXISTS document_snapshot_by_scor
  ON document_snapshot (workspace_id, scor_reference) WHERE qr_payload IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS document_snapshot_no_update
BEFORE UPDATE ON document_snapshot
BEGIN
  SELECT RAISE(ABORT, 'document_snapshot_immutable');
END;

CREATE TRIGGER IF NOT EXISTS document_snapshot_no_delete
BEFORE DELETE ON document_snapshot
BEGIN
  SELECT RAISE(ABORT, 'document_snapshot_immutable');
END;
`;
