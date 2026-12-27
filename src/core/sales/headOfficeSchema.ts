/**
 * US-C00.H1 (D344): which company belongs to which head office, and whether the head office pays its invoices.
 *
 * One row per branch, set and ended by a person's word (`headOffice.ts`); no row means "as today, everybody pays for
 * themselves". The table says what holds NOW and is no record of a booking: a payment is judged against it when its money
 * is recorded, and the audit log says who set or ended a relation and when. The CHECK holds the one shape no writer may
 * store; the one-level rule needs other rows and is the engine's.
 */
export const HEAD_OFFICE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS contact_head_office (
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  contact_id       TEXT NOT NULL REFERENCES contact(id),
  head_office_id   TEXT NOT NULL REFERENCES contact(id),
  head_office_pays INTEGER NOT NULL DEFAULT 0 CHECK (head_office_pays IN (0, 1)),
  set_by           TEXT NOT NULL,
  set_at           TEXT NOT NULL,
  PRIMARY KEY (workspace_id, contact_id),
  CHECK (contact_id <> head_office_id)
);

CREATE INDEX IF NOT EXISTS contact_head_office_head
ON contact_head_office (workspace_id, head_office_id);
`;
