/**
 * D03 US-D03.43 (D350, row orders-call): what a customer agreed to take over time («Abrufauftrag»). A leaf module, joined into
 * the applied schema by `core/store/schema.ts`. Every row carries `workspace_id` (§H-TENANT). Nothing here books or reserves.
 */
export const SALES_AGREEMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sales_agreement (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  -- RA-YYYY-NNNN, its own row of d03_number_seq.
  number              TEXT NOT NULL,
  contact_id          TEXT NOT NULL REFERENCES contact(id),
  currency            TEXT NOT NULL,
  -- First and last day a call-off is dated; null is open.
  valid_from          TEXT,
  valid_to            TEXT,
  -- The header every call-off starts with.
  title               TEXT,
  customer_reference  TEXT,
  payment_terms_days  INTEGER,
  notes               TEXT,
  created_at          TEXT NOT NULL,
  created_by          TEXT,
  -- Closed: nothing more is called off. Cleared again when it is opened.
  closed_at           TEXT,
  closed_by           TEXT,
  closed_reason       TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS sales_agreement_number ON sales_agreement (workspace_id, number);
CREATE INDEX IF NOT EXISTS sales_agreement_contact ON sales_agreement (workspace_id, contact_id);

CREATE TABLE IF NOT EXISTS sales_agreement_line (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  agreement_id        TEXT NOT NULL REFERENCES sales_agreement(id),
  item_id             TEXT REFERENCES item(id),
  description         TEXT,
  -- Thousandths of the line's own unit; no unit is the item's stock unit.
  qty                 INTEGER NOT NULL,
  unit                TEXT,
  unit_num            INTEGER,
  unit_den            INTEGER,
  -- What one unit costs, in the agreement's currency, as an order line states it.
  unit_price_rappen   INTEGER NOT NULL,
  -- Only a code the agreement states: without one each call-off takes the item's code of its own day.
  tax_code            TEXT,
  sort                INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sales_agreement_line_of ON sales_agreement_line (workspace_id, agreement_id, sort);
`;

/** Which line of an agreement an order line was called off from. NULL on every other line, so no backfill. */
export const SALES_AGREEMENT_ADDITIVE_COLUMNS = [{ table: 'so_line', column: 'agreement_line_id', ddl: 'agreement_line_id TEXT' }] as const;

export const SALES_AGREEMENT_ADDITIVE_INDEXES: readonly { name: string; ddl: string }[] = [
  { name: 'so_line_agreement', ddl: 'CREATE INDEX IF NOT EXISTS so_line_agreement ON so_line (workspace_id, agreement_line_id) WHERE agreement_line_id IS NOT NULL' },
];
