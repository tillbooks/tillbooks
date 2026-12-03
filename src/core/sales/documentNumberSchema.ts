/**
 * A10 US-A10.15 (owner, 02.12.2026): the storage-layer walls of the document number series (D32, OR Art. 957 ff.).
 *
 * The engine already hands out a number only inside the issue transaction (`./documentNumbering.ts`). These
 * triggers make the two promises an auditor relies on hold for EVERY path that touches the rows, not only the
 * ones the engine has today:
 *  - an issued number is never changed and never removed: a document row that carries a number keeps exactly
 *    that number, its type and its workspace (critic r1 minor: the series a number belongs to is type and book),
 *    and such a row is never deleted (a draft has no number and is still deleted outright);
 *  - the counter of an A10 series only ever moves forward and is never removed, so a number handed out is never
 *    handed out again, whatever a later start setting says.
 *  - two documents of one type never share a number in a workspace (critic r1, SHOULD 2; per TYPE by the
 *    coordinator's decision of 02.12.2026, so a migrated invoice and credit note may carry one source number): a
 *    migrated open item is stored with its source number verbatim and could otherwise land on one the native
 *    series already handed out, which would give two invoices the same payment reference. A trigger rather than a UNIQUE index, so a book that
 *    already holds such a pair still opens (an index would fail to build on it); the pair is refused from now on.
 *  - the year a start holds for is STORED when the start is set (critic r2 S1): `document_number_start` keeps one
 *    row per type and year, written by the start setting's own change in the zone of that moment, so a later zone
 *    switch can never re-read a start into another year.
 * Fenced to the four A10 types, so the `journal` counter (A02, its own triggers) and the sales-order and
 * delivery-note counters behave exactly as before. The disposable-workspace delete (`hardDeleteWorkspace`) and
 * the landscape copy lift every RAISE trigger for their fenced work and restore it, as they do for the others.
 */

export const DOCUMENT_NUMBER_SCHEMA_SQL = `
CREATE TRIGGER IF NOT EXISTS document_number_immutable
BEFORE UPDATE OF number, type, workspace_id ON document
WHEN OLD.number IS NOT NULL
  AND (NEW.number IS NULL OR NEW.number <> OLD.number OR NEW.type <> OLD.type OR NEW.workspace_id <> OLD.workspace_id)
BEGIN
  SELECT RAISE(ABORT, 'document_number_immutable');
END;

CREATE TRIGGER IF NOT EXISTS document_number_no_delete
BEFORE DELETE ON document
WHEN OLD.number IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'document_number_immutable');
END;

CREATE TRIGGER IF NOT EXISTS document_number_seq_forward
BEFORE UPDATE ON document_number_seq
WHEN OLD.type IN ('invoice', 'quote', 'order', 'credit_note')
  AND (NEW.next_value < OLD.next_value OR NEW.type <> OLD.type OR NEW.year <> OLD.year
       OR NEW.workspace_id <> OLD.workspace_id)
BEGIN
  SELECT RAISE(ABORT, 'document_number_counter_backwards');
END;

CREATE TRIGGER IF NOT EXISTS document_number_seq_no_delete
BEFORE DELETE ON document_number_seq
WHEN OLD.type IN ('invoice', 'quote', 'order', 'credit_note')
BEGIN
  SELECT RAISE(ABORT, 'document_number_counter_backwards');
END;

-- Lookups by number (the uniqueness triggers, numberTaken) stay an index probe, never a scan.
CREATE INDEX IF NOT EXISTS document_by_type_number ON document (workspace_id, type, number) WHERE number IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS document_number_unique_insert
BEFORE INSERT ON document
WHEN NEW.number IS NOT NULL
  AND EXISTS (SELECT 1 FROM document d WHERE d.workspace_id = NEW.workspace_id AND d.type = NEW.type AND d.number = NEW.number)
BEGIN
  SELECT RAISE(ABORT, 'document_number_taken');
END;

CREATE TRIGGER IF NOT EXISTS document_number_unique_update
BEFORE UPDATE OF number, type, workspace_id ON document
WHEN NEW.number IS NOT NULL
  AND EXISTS (SELECT 1 FROM document d WHERE d.workspace_id = NEW.workspace_id AND d.type = NEW.type AND d.number = NEW.number AND d.id <> NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'document_number_taken');
END;

-- The start of a type's series for ONE year, stored with the year it was set for (critic r2 S1). Written only
-- by the start setting's change (settings/settings.ts NUMBER_START_RULE.afterChange); read by numberStartOf.
CREATE TABLE IF NOT EXISTS document_number_start (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  type TEXT NOT NULL CHECK (type IN ('invoice', 'quote', 'order', 'credit_note')),
  year TEXT NOT NULL,
  start INTEGER NOT NULL CHECK (start >= 1),
  set_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, type, year)
);
`;
