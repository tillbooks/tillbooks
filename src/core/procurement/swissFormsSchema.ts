/**
 * D236 Einkauf (slice C2, the Swiss forms): the one table and the one additive column the Swiss purchase forms need.
 * A leaf module (it imports nothing), concatenated onto `SCHEMA_SQL` and spread into `ADDITIVE_COLUMNS` at the store
 * as one line each.
 *
 *  - `procurement_evv` (ek-ch-evv): the BAZG Veranlagungsverfügung filed on a goods receipt or a supplier bill, the
 *    proof of the Einfuhrsteuer (MWSTG Art. 28 Abs. 1 lit. c). One row per record (a correction replaces the number
 *    and the file, never a second row). `file_id` names the E00 file holding the electronic original (GeBüV). The
 *    landed-cost voucher keeps its own two columns (`landed_cost_voucher.evv_number`, slice LC).
 *  - `item.margin_scheme` (ek-ch-margin): the item is a Sammlerstück sold under the margin scheme (MWSTG Art. 24a,
 *    MWSTV Art. 48a). 0 for every existing row, so nothing changes until a person flags an item.
 *
 * Every row carries `workspace_id` (§H-TENANT). Nothing here books: both are document facts.
 */

export const SWISS_FORMS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS procurement_evv (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  -- goods_receipt | vendor_bill (EVV_ENTITY_KINDS in swissForms.ts, §H-ENUM in the engine, no CHECK).
  entity_kind   TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  evv_number    TEXT NOT NULL,
  file_id       TEXT,
  filed_at      TEXT NOT NULL,
  filed_by      TEXT,
  UNIQUE (workspace_id, entity_kind, entity_id)
);
`;

export const SWISS_FORMS_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // ek-ch-margin: a Sammlerstück under the margin scheme (Art. 24a MWSTG). Off for every existing item.
  { table: 'item', column: 'margin_scheme', ddl: 'margin_scheme INTEGER NOT NULL DEFAULT 0' },
];
