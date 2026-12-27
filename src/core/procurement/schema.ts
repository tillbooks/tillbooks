/**
 * I00, the REQUISITION tables: the controlled internal-demand document that opens the procure-to-pay
 * chain (requisition -> D02 purchase order -> goods receipt -> vendor bill). Wave 14, cluster I root.
 *
 * The DDL sits in its own module and is joined into the applied schema by `core/store/schema.ts`
 * (the A14/A19/B00/H00 module-owned pattern), so concurrent capability branches never edit one giant
 * string. Columns are snake_case; the engine and MCP/REST interfaces are camelCase and map at the
 * `requisition.ts` boundary only. Money is stored as INTEGER Rappen and quantity as INTEGER milli-units
 * (1000 = one whole unit), never a float (P2). Every row carries `workspace_id` (§H-TENANT).
 *
 * PLAIN OPERATIONAL DOCUMENT, no money path: nothing here posts a journal entry and nothing emits an
 * outward artifact. A requisition's estimated costs are operational estimates only; VAT and the ledger
 * arise later on the vendor bill (A17 -> A02). The approval trail and the conversion links are
 * INSERT-ONLY (§H-AUDIT): a decision or a conversion is a new row, never a rewrite of an old one.
 *
 * The three GL-free references (item, cost centre, project, preferred supplier) point into the tables
 * D00/A01/B00/C00 own, so a requisition can never name a row that does not exist, and those modules'
 * archive/delete guards see the requisition line as a live reference.
 */

export const PROCUREMENT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS requisition (
  id                     TEXT PRIMARY KEY,
  workspace_id           TEXT NOT NULL REFERENCES workspace(id),
  number                 TEXT NOT NULL,
  -- The controlled lifecycle state (§H-ENUM: draft | pending_approval | approved | rejected |
  -- partially_converted | converted | cancelled | closed). Enforced by the engine against
  -- REQUISITION_STATUSES, not a CHECK, so a later status can be added in one place (the §D0 convention).
  status                 TEXT NOT NULL,
  requester_id           TEXT NOT NULL,
  needed_by              TEXT NOT NULL,
  -- §H-ENUM: normal | high | critical. Affects policy routing and visual priority only.
  urgency                TEXT NOT NULL,
  cost_center_id         TEXT REFERENCES cost_center(id),
  project_id             TEXT REFERENCES project(id),
  description            TEXT,
  currency               TEXT NOT NULL,
  -- The pure sum of the line estimated totals, in base-currency Rappen; recomputed on every line
  -- upsert and NEVER edited by hand (§4 money correctness).
  total_estimated_rappen INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL,
  created_by             TEXT,
  updated_at             TEXT NOT NULL,
  submitted_at           TEXT,
  approved_at            TEXT,
  closed_at              TEXT
);

CREATE TABLE IF NOT EXISTS requisition_line (
  id                          TEXT PRIMARY KEY,
  workspace_id                TEXT NOT NULL REFERENCES workspace(id),
  requisition_id              TEXT NOT NULL REFERENCES requisition(id),
  line_no                     INTEGER NOT NULL,
  item_id                     TEXT REFERENCES item(id),
  description                 TEXT NOT NULL,
  -- INTEGER milli-units, strictly > 0 (enforced in the verb). One whole unit is 1000.
  qty_milli                   INTEGER NOT NULL,
  uom                         TEXT,
  estimated_unit_cost_rappen  INTEGER NOT NULL,
  -- The value of what the line will order (order_qty_milli), else trunc(qty_milli * estimated_unit_cost_rappen / 1000).
  estimated_total_rappen      INTEGER NOT NULL,
  preferred_supplier_id       TEXT REFERENCES contact(id),
  -- 0..qty_milli, maintained ONLY by requisition_convert_to_po. open = qty_milli - converted_qty_milli.
  converted_qty_milli         INTEGER NOT NULL DEFAULT 0
);

-- The append-only approval trail (§H-AUDIT). A submit, an auto-approve, an approve, a reject and a
-- return are each a new row; nothing here is ever updated or deleted, so the full decision history of
-- a requisition (across re-submission cycles) is always reconstructable.
CREATE TABLE IF NOT EXISTS requisition_approval_event (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  requisition_id TEXT NOT NULL REFERENCES requisition(id),
  task_id        TEXT,
  actor_id       TEXT,
  -- §H-ENUM: submitted | auto_approved | approved | rejected | returned | above_approval.
  decision       TEXT NOT NULL,
  comment        TEXT,
  created_at     TEXT NOT NULL
);

-- The open approval tasks a pending requisition materialises at submit. A task is COMPLETED, CANCELLED
-- or stays OPEN; the requisition becomes approved when no open task remains. Not append-only (its
-- status changes), but every decision that changes it also writes an approval_event, which is.
CREATE TABLE IF NOT EXISTS requisition_approval_task (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  requisition_id      TEXT NOT NULL REFERENCES requisition(id),
  -- The A24 capability whose holder may decide this task (the role/user routing OP17 would resolve).
  required_capability TEXT NOT NULL,
  -- §H-ENUM: open | completed | cancelled.
  status              TEXT NOT NULL,
  step_no             INTEGER NOT NULL,
  created_at          TEXT NOT NULL,
  decided_at          TEXT,
  decided_by          TEXT
);

-- The immutable conversion link (§H-AUDIT): one row per requisition_convert_to_po call, recording the
-- D02 purchase order the selected quantities flowed into. Its line detail lives in the child table
-- below, so an auditor can retrace exactly which requisition units became which PO.
CREATE TABLE IF NOT EXISTS requisition_conversion (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL REFERENCES workspace(id),
  requisition_id   TEXT NOT NULL REFERENCES requisition(id),
  purchase_order_id TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  created_by       TEXT
);

CREATE TABLE IF NOT EXISTS requisition_conversion_line (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  conversion_id       TEXT NOT NULL REFERENCES requisition_conversion(id),
  requisition_line_id TEXT NOT NULL REFERENCES requisition_line(id),
  qty_milli           INTEGER NOT NULL
);

-- §H-TENANT + the status filter the Einkauf list and the approval inbox both read.
CREATE INDEX IF NOT EXISTS requisition_workspace_status
ON requisition (workspace_id, status);

-- The reverse lookup "the lines of requisition X", read on every get/convert.
CREATE INDEX IF NOT EXISTS requisition_line_by_requisition
ON requisition_line (workspace_id, requisition_id);

-- The approval inbox read: the open tasks a workspace still owes a decision on.
CREATE INDEX IF NOT EXISTS requisition_task_open
ON requisition_approval_task (workspace_id, status);

-- D236 ek-use-backorder: where a requisition came from when no person raised it by hand (a sales-order
-- line's backorder). INSERT-ONLY; one requisition per source, so a repeated sweep raises nothing twice.
CREATE TABLE IF NOT EXISTS requisition_source (
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  requisition_id TEXT NOT NULL REFERENCES requisition(id),
  -- §H-ENUM: sales_order_line.
  source_kind    TEXT NOT NULL,
  source_id      TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (workspace_id, requisition_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS requisition_source_once
ON requisition_source (workspace_id, source_kind, source_id);

-- D236 ek-need-max, ek-need-location, ek-need-mto: the reorder policy of an item, per location when
-- \`purchasing.reorder_by_location\` is on (location_id '' is the item-wide row). Area 08 Lager owns the
-- item's own \`reorder_point_qty\`; this table only ADDS what Einkauf needs beside it and never changes it.
-- Quantities are whole units (the D01 stock unit). A NULL member means "not set".
CREATE TABLE IF NOT EXISTS reorder_policy (
  workspace_id      TEXT NOT NULL REFERENCES workspace(id),
  item_id           TEXT NOT NULL REFERENCES item(id),
  location_id       TEXT NOT NULL DEFAULT '',
  reorder_point_qty INTEGER,
  max_qty           INTEGER,
  order_multiple    INTEGER,
  -- 1 = bought for each sales order (make-to-order), never from stock (ek-need-mto).
  buy_on_order      INTEGER NOT NULL DEFAULT 0,
  -- ek-need-list "dismiss": hidden from the reorder list until this date (ISO), NULL = shown.
  dismissed_until   TEXT,
  updated_at        TEXT NOT NULL,
  updated_by        TEXT,
  PRIMARY KEY (workspace_id, item_id, location_id)
);

-- D236 ek-rfq-alternatives (decision e10): an RFQ is a D02 draft, not a new document type. This table
-- links the drafts that ask several suppliers for the same lines: one group per original draft, the
-- original's row has role 'origin', every copy 'alternative'. \`ordered_po_id\` is the draft the person
-- finally ordered (ek-rfq-close-others). INSERT-ONLY except \`closed_at\` / \`ordered_po_id\` on the origin.
CREATE TABLE IF NOT EXISTS po_rfq_group (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  origin_po_id  TEXT NOT NULL,
  ordered_po_id TEXT,
  created_at    TEXT NOT NULL,
  created_by    TEXT,
  closed_at     TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS po_rfq_group_origin ON po_rfq_group (workspace_id, origin_po_id);

CREATE TABLE IF NOT EXISTS po_rfq_member (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  group_id     TEXT NOT NULL REFERENCES po_rfq_group(id),
  po_id        TEXT NOT NULL,
  -- §H-ENUM: origin | alternative.
  role         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, po_id)
);
CREATE INDEX IF NOT EXISTS po_rfq_member_by_group ON po_rfq_member (workspace_id, group_id);

-- D236 ek-need-auto: the reorder drafts the scheduler made by itself, one per (item, crossing day), so a
-- second tick on the same day drafts nothing twice even before the draft counts as incoming.
CREATE TABLE IF NOT EXISTS reorder_auto_run (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  run_key      TEXT NOT NULL,
  po_id        TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (workspace_id, run_key)
);
`;

// --- D236 Einkauf (slice REQVAT, ek-use-vat-required) ------------------------------------------
/**
 * The additive columns of the requisition tables (U4: add, migrate, contract), spread into
 * `ADDITIVE_COLUMNS` (`src/core/store/schema.ts`) as one line. `requisition_line.tax_code` is the VAT
 * code the person chose for the line (a purchase code or the explicit `none`); NULL for every row
 * written before it, which leaves the code to the PO chokepoint at conversion, exactly as before.
 */
export const REQUISITION_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'requisition_line', column: 'tax_code', ddl: 'tax_code TEXT' },
  // The price behind the estimate as the exact ratio it is: `price_rappen` buys `price_main_milli` thousandths of the
  // item's main unit (60.00 for 12 pieces). Set on every item line that counts in the main unit; NULL on a free-text
  // line, on a line in a unit of its own (`uom`) and on every row written before: such a line orders as it reads.
  { table: 'requisition_line', column: 'price_rappen', ddl: 'price_rappen INTEGER' },
  { table: 'requisition_line', column: 'price_main_milli', ddl: 'price_main_milli INTEGER' },
  // The main units one `uom` of the line is (1 Karton = 12), read when the line is written. NULL: the line names no unit
  // of its own, or nobody could say (the conversion asks again and refuses `unit_unknown_to_supplier`).
  { table: 'requisition_line', column: 'uom_factor', ddl: 'uom_factor INTEGER' },
  // What the line will order, beside what it needs: `order_qty_milli` thousandths of `order_unit`, each `order_factor` main
  // units (1 Palette of 144). `estimated_total_rappen` is the value of that. NULL on a line that orders as it reads.
  { table: 'requisition_line', column: 'order_qty_milli', ddl: 'order_qty_milli INTEGER' },
  { table: 'requisition_line', column: 'order_unit', ddl: 'order_unit TEXT' },
  { table: 'requisition_line', column: 'order_factor', ddl: 'order_factor INTEGER' },
  // 1: nobody stated or found a price, so the line's amounts are 0 and mean "not known". NULL: they are a price, a typed 0.00
  // too, and on every row written before (an old empty cost was stored as 0 and stays 0.00).
  { table: 'requisition_line', column: 'price_unknown', ddl: 'price_unknown INTEGER' },
  // 1: TILL made this price itself, converted from another currency or taken from the item's own cost (`requisitionPrice.ts`), so
  // the order it becomes signs it as nobody's word (`purchase/priceStatement.ts`). NULL: stated, his own, or from before.
  { table: 'requisition_line', column: 'price_of_till', ddl: 'price_of_till INTEGER' },
  // What a conversion ordered for the line, held against the approved amount by the next one. NULL on a row written before.
  { table: 'requisition_conversion_line', column: 'order_total_rappen', ddl: 'order_total_rappen INTEGER' },
  { table: 'requisition_conversion_line', column: 'order_main_milli', ddl: 'order_main_milli INTEGER' },
];
// --- end D236 Einkauf (slice REQVAT) -------------------------------------------------------------
