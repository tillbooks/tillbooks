/**
 * A55, Rücksendung an Lieferanten: the five tables of the supplier return, kept in A55's own module (the pattern every
 * capability follows: the DDL sits beside the code that writes it and is concatenated onto `SCHEMA_SQL` at the store).
 * `CREATE TABLE IF NOT EXISTS` only, so an existing book gains them without a schema generation of its own.
 *
 * Every row carries `workspace_id` (§H-TENANT). Statuses and kinds are A55's §H-ENUM (`supplierReturn.ts`), validated
 * at the verb boundary rather than by a CHECK constraint (the D02 / I02 convention). Money is integer minor units:
 * `_minor` in the order currency, `_rappen` in CHF base.
 */

/** D353 (US-A55.8): what the supplier said before the goods left. NULL everywhere: nobody asked. */
export const SUPPLIER_RETURN_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // asked | agreed | declined
  { table: 'supplier_return', column: 'agreement_state', ddl: 'agreement_state TEXT' },
  { table: 'supplier_return', column: 'agreement_ref', ddl: 'agreement_ref TEXT' },
  { table: 'supplier_return', column: 'agreement_note', ddl: 'agreement_note TEXT' },
  { table: 'supplier_return', column: 'agreement_at', ddl: 'agreement_at TEXT' },
  { table: 'supplier_return', column: 'agreement_by', ddl: 'agreement_by TEXT' },
  { table: 'supplier_return', column: 'agreement_override_reason', ddl: 'agreement_override_reason TEXT' },
  // The lines as they were asked for, [{grLineId, qty, reasonCode}]: asked again, the draft is these once more.
  { table: 'supplier_return', column: 'agreement_asked_json', ddl: 'agreement_asked_json TEXT' },
  { table: 'supplier_return_line', column: 'asked_qty', ddl: 'asked_qty INTEGER' },
  // The net credit per unit of the line, Rappen x 10'000; NULL: the price of the order counts.
  { table: 'supplier_return_line', column: 'agreed_unit_micro', ddl: 'agreed_unit_micro INTEGER' },
  // What the order's price gives for a line with an agreed one: the later returns of the order line count with it.
  { table: 'supplier_return_line', column: 'order_net_minor', ddl: 'order_net_minor INTEGER' },
  // D354 (US-A55.9): the bonus steps above the first, [{fromRappen, rateBp}] ascending; NULL: the one rate counts.
  { table: 'supplier_bonus_agreement', column: 'steps_json', ddl: 'steps_json TEXT' },
  // whole | above; NULL reads as whole
  { table: 'supplier_bonus_agreement', column: 'step_basis', ddl: 'step_basis TEXT' },
];

export const SUPPLIER_RETURN_SCHEMA_SQL = `
-- A55: the return header. A goods return names the posted I02 receipt it sends goods back from; a bonus return
-- (kind 'bonus', ek-ret-bonus) names the supplier's bonus agreement and carries no goods. reopen_mode and
-- credit_mode are the settings in force, frozen at send. The expected_* figures are the sums of the stored line
-- figures, frozen at send; credited_gross_minor is the sum of the linked credits.
CREATE TABLE IF NOT EXISTS supplier_return (
  id                       TEXT PRIMARY KEY,
  workspace_id             TEXT NOT NULL REFERENCES workspace(id),
  number                   TEXT NOT NULL,
  -- goods | bonus
  kind                     TEXT NOT NULL,
  -- draft | sent | credited | closed | cancelled | reversed
  status                   TEXT NOT NULL,
  gr_id                    TEXT REFERENCES goods_receipt_doc(id),
  po_id                    TEXT REFERENCES purchase_order(id),
  agreement_id             TEXT,
  supplier_contact_id      TEXT NOT NULL REFERENCES contact(id),
  return_date              TEXT NOT NULL,
  reason_code              TEXT,
  note                     TEXT,
  currency                 TEXT NOT NULL,
  reopen_mode              TEXT,
  credit_mode              TEXT,
  expected_net_minor       INTEGER NOT NULL DEFAULT 0,
  expected_tax_minor       INTEGER NOT NULL DEFAULT 0,
  expected_gross_minor     INTEGER NOT NULL DEFAULT 0,
  expected_base_net_rappen INTEGER NOT NULL DEFAULT 0,
  credited_gross_minor     INTEGER NOT NULL DEFAULT 0,
  created_at               TEXT NOT NULL,
  created_by               TEXT,
  updated_at               TEXT NOT NULL,
  sent_at                  TEXT,
  sent_by                  TEXT,
  cancelled_at             TEXT,
  cancel_reason            TEXT,
  reversed_at              TEXT,
  reversed_by              TEXT,
  closed_at                TEXT,
  closed_by                TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS supplier_return_number ON supplier_return (workspace_id, number);
CREATE INDEX IF NOT EXISTS supplier_return_by_gr ON supplier_return (workspace_id, gr_id);
CREATE INDEX IF NOT EXISTS supplier_return_by_status ON supplier_return (workspace_id, status, return_date);

-- A55: one return line. A goods line names the I02 receipt line it returns from and snapshots that line's unit
-- cost (CHF base, what the stock leaves at), the order line's VAT code frozen at recognition, and the location,
-- lot and serial the goods sit at. A bonus line carries one VAT code and its share of the volume (volume_base_rappen).
-- movement_id / trail_line_id are written at send, the reversal_* pair at reversal; reopened_qty is what the send
-- gave back to the order (0 under reopen_mode close).
CREATE TABLE IF NOT EXISTS supplier_return_line (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  return_id              TEXT NOT NULL REFERENCES supplier_return(id),
  line_no                INTEGER NOT NULL,
  gr_line_id             TEXT REFERENCES goods_receipt_doc_line(id),
  po_line_id             TEXT REFERENCES po_line(id),
  item_id                TEXT REFERENCES item(id),
  description            TEXT,
  qty                    INTEGER NOT NULL,
  unit_cost_rappen       INTEGER NOT NULL DEFAULT 0,
  tax_code               TEXT,
  location_id            TEXT REFERENCES stock_location(id),
  lot_id                 TEXT REFERENCES lot(id),
  serial_id              TEXT REFERENCES serial(id),
  reason_code            TEXT,
  volume_base_rappen     INTEGER,
  expected_net_minor     INTEGER NOT NULL DEFAULT 0,
  expected_tax_minor     INTEGER NOT NULL DEFAULT 0,
  expected_gross_minor   INTEGER NOT NULL DEFAULT 0,
  base_net_rappen        INTEGER NOT NULL DEFAULT 0,
  movement_id            TEXT REFERENCES stock_movement(id),
  trail_line_id          TEXT REFERENCES goods_receipt_line(id),
  reversal_movement_id   TEXT REFERENCES stock_movement(id),
  reversal_trail_line_id TEXT REFERENCES goods_receipt_line(id),
  reopened_qty           INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS supplier_return_line_by_return ON supplier_return_line (workspace_id, return_id, line_no);
CREATE INDEX IF NOT EXISTS supplier_return_line_by_gr_line ON supplier_return_line (workspace_id, gr_line_id);

-- A55 (ek-ret-credit): the credits linked to a return, INSERT-ONLY. credit_ref is the supplier's credit-note number;
-- entry_id the A02 entry that booked it (optional, until A49 exists); vendor_credit_id the A49 credit note (the seam
-- linkSupplierReturnCredit, written only by A49).
CREATE TABLE IF NOT EXISTS supplier_return_credit (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  return_id        TEXT NOT NULL REFERENCES supplier_return(id),
  credit_ref       TEXT NOT NULL,
  amount_minor     INTEGER NOT NULL,
  entry_id         TEXT REFERENCES journal_entry(id),
  vendor_credit_id TEXT,
  -- A correction of a wrong figure: a NEGATIVE amount naming the link it corrects; the earlier link stays.
  corrects_credit_id TEXT REFERENCES supplier_return_credit(id),
  note             TEXT,
  linked_at        TEXT NOT NULL,
  linked_by        TEXT
);

CREATE INDEX IF NOT EXISTS supplier_return_credit_by_return ON supplier_return_credit (workspace_id, return_id);

-- A55: the APPEND-ONLY decision trail of a return (§H-AUDIT), the goods_receipt_doc_event shape.
CREATE TABLE IF NOT EXISTS supplier_return_event (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  return_id    TEXT NOT NULL REFERENCES supplier_return(id),
  -- created | updated | sent | cancelled | reversed | credit_linked | credited | closed | reopened | asked | agreed | declined | agreement_voided
  event_type   TEXT NOT NULL,
  reason       TEXT,
  actor        TEXT,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS supplier_return_event_by_return ON supplier_return_event (workspace_id, return_id, created_at);

-- A55 (ek-ret-bonus): a supplier's annual bonus on the net purchase volume. rate_bp is basis points of the CHF base
-- net volume (250 = 2.5 %); threshold_rappen the volume below which no bonus is due (0: none). One per supplier and
-- year: a later set replaces the terms while no bonus return of that year is sent.
CREATE TABLE IF NOT EXISTS supplier_bonus_agreement (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  supplier_contact_id TEXT NOT NULL REFERENCES contact(id),
  year                INTEGER NOT NULL,
  rate_bp             INTEGER NOT NULL,
  threshold_rappen    INTEGER NOT NULL DEFAULT 0,
  note                TEXT,
  created_at          TEXT NOT NULL,
  created_by          TEXT,
  updated_at          TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS supplier_bonus_agreement_key ON supplier_bonus_agreement (workspace_id, supplier_contact_id, year);
`;
