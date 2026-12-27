/**
 * D343 (C00 §2d): what stands about a customer beside the address: a block, the days they are active, a credit limit.
 * Tables of their own, so the `contact` row of every existing book stays exactly as it is and a customer nobody said
 * anything about has no row here (an empty field changes nothing).
 *
 * `contact_standing`       one row per contact, written only by `customerStandingWrites.ts` (and the contact merge).
 * `contact_limit_change`   every change of a credit limit, one row each: `applied` counted at once; `pending` waits for
 *                          a second person (`contacts.limit_approval` = `by_other`) and becomes `accepted`, `rejected`
 *                          or `withdrawn`. A decided row never changes again. At most one waits per contact.
 * `customer_override`      a document that came into being, or was issued, past a block, a pause, an end day, or a notice
 *                          that asked for a reason: which reasons, on whose word. Written once, never changed (the
 *                          revDSG erasure blanks its text).
 * `customer_record_was`    whose a document, order, project, phase, Mandat or Serie was until it was deleted or given to
 *                          another customer (`customerRecordWas.ts`). No read serves it: only the erasure asks it, to
 *                          find the reasons typed about a person whose record is gone. NULL: it had no customer until
 *                          then. Records that went before this table existed need no row: until D343 no verb took a
 *                          reason about a customer, so nobody could type one beside them.
 */
export const CUSTOMER_STANDING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS contact_standing (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  contact_id         TEXT NOT NULL REFERENCES contact(id),
  -- orders | invoices | all, each holding the one before it; NULL: not blocked.
  block_scope        TEXT,
  block_reason       TEXT,
  blocked_by         TEXT,
  blocked_at         TEXT,
  -- Calendar days of the book (YYYY-MM-DD), both ends inside.
  active_until       TEXT,
  paused_from        TEXT,
  paused_to          TEXT,
  remark             TEXT,
  -- Base currency; NULL: no limit.
  credit_limit_minor INTEGER,
  updated_by         TEXT,
  updated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS contact_standing_contact ON contact_standing (workspace_id, contact_id);

CREATE TABLE IF NOT EXISTS contact_limit_change (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  contact_id   TEXT NOT NULL REFERENCES contact(id),
  before_minor INTEGER,
  limit_minor  INTEGER,
  status       TEXT NOT NULL,
  reason       TEXT,
  asked_by     TEXT NOT NULL,
  asked_at     TEXT NOT NULL,
  decided_by   TEXT,
  decided_at   TEXT,
  note         TEXT
);
CREATE INDEX IF NOT EXISTS contact_limit_change_contact ON contact_limit_change (workspace_id, contact_id, asked_at);
CREATE UNIQUE INDEX IF NOT EXISTS contact_limit_change_waiting
ON contact_limit_change (workspace_id, contact_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS customer_override (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  contact_id   TEXT NOT NULL REFERENCES contact(id),
  entity_kind  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  -- JSON array of the codes that were answered.
  codes        TEXT NOT NULL,
  -- What the document was worth in the base currency when the reason was given; NULL when it could not be said.
  amount_minor INTEGER,
  -- How far over the credit limit that took the customer: the reason holds up to this amount and no further. NULL when
  -- the limit was not among the reasons.
  over_minor   INTEGER,
  reason       TEXT NOT NULL,
  actor        TEXT,
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_override_entity ON customer_override (workspace_id, entity_kind, entity_id);
CREATE INDEX IF NOT EXISTS customer_override_contact ON customer_override (workspace_id, contact_id);

CREATE TABLE IF NOT EXISTS customer_record_was (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  record_id    TEXT NOT NULL,
  contact_id   TEXT REFERENCES contact(id),
  until        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_record_was_record ON customer_record_was (workspace_id, record_id, until);
CREATE INDEX IF NOT EXISTS customer_record_was_contact ON customer_record_was (workspace_id, contact_id);
`;
