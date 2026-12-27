/**
 * D03 US-D03.55 (row stock-days): how many days the goods of a customer must still be good for. A leaf module, joined into
 * the applied schema by `core/store/schema.ts`. Every row carries `workspace_id` (§H-TENANT). Nothing here books.
 */
export const CUSTOMER_DAYS_LEFT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS customer_days_left (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  contact_id    TEXT NOT NULL REFERENCES contact(id),
  -- Null: every item of this customer that has no row of its own.
  item_id       TEXT REFERENCES item(id),
  days          INTEGER NOT NULL,
  created_at    TEXT NOT NULL,
  created_by    TEXT
);
-- Not unique: two merged customers may both have asked, and then the longer time counts.
CREATE INDEX IF NOT EXISTS customer_days_left_of ON customer_days_left (workspace_id, contact_id, item_id);
`;
