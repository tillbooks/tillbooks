/**
 * D00's tables, kept in the sales module (the pattern A14/A24/G00 established: a capability's DDL
 * sits beside the code that writes it, and concurrent branches do not all edit one long string in
 * `store/schema.ts`). The store concatenates this onto `SCHEMA_SQL`.
 *
 * D00 EXTENDS A09's `item` table with additive columns (`item_sku` .. `archived_at` are added through
 * `ADDITIVE_COLUMNS` in `store/schema.ts`, not here, because `item` is created in the core schema and
 * `CREATE TABLE IF NOT EXISTS` never widens an existing table). The three tables below are wholly new,
 * so `CREATE TABLE IF NOT EXISTS` both creates them on a fresh database and adds them to an existing
 * one at the next open, with no data migration (there is no stored number whose meaning changes).
 *
 * NO CHECK CONSTRAINT on `kind`, `unit` or `scope`, matching the §D0 convention: the enum lives at the
 * single §H-ENUM source (`itemEnums.ts`), validated at the verb boundary, so adding a unit is one edit
 * in one file with no migration. A CHECK here would be a second enumeration point, which §6b forbids.
 *
 * `price_list_item` is APPEND-ONLY price history keyed by `valid_from`: a new price for a
 * (price_list, item) is a new row, never an update of a past one, so `price_resolve` reads a stored
 * integer at any historical `at` (spec §4, P2/P5). Every table stamps `workspace_id` (§H-TENANT).
 */

export const SALES_SCHEMA_SQL = `
-- D00 US-D00.3: the two-level category tree. parent_id NULL = a root; a child's parent must itself be
-- a root (the two-level fence is enforced in the engine, not by a CHECK). Deleting a category still
-- referenced by an item is refused (category_in_use), so no ON DELETE CASCADE anywhere here.
CREATE TABLE IF NOT EXISTS item_category (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  name         TEXT NOT NULL,
  parent_id    TEXT REFERENCES item_category(id),
  sort         INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);

-- D00 US-D00.4: a price list, scoped to exactly one contact OR one segment (the XOR is checked by
-- the engine, not a CHECK: SQLite cannot express "exactly one of two columns is non-null" without a
-- CHECK that would become a second enumeration point for the scope). contact_id references C00's
-- contact; segment is a free string that C00 will constrain when its segment attribute lands.
CREATE TABLE IF NOT EXISTS price_list (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  name         TEXT NOT NULL,
  contact_id   TEXT REFERENCES contact(id),
  segment      TEXT,
  created_at   TEXT NOT NULL
);

-- D00 US-D00.4: append-only price history. One row per (price_list, item, valid_from). A later price
-- is a new row; a past row is never updated, so price_resolve at any as-of date selects the latest row with
-- valid_from <= at and reads a stored integer (no arithmetic, P2). price_minor is integer Rappen.
CREATE TABLE IF NOT EXISTS price_list_item (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspace(id),
  price_list_id TEXT NOT NULL REFERENCES price_list(id),
  item_id       TEXT NOT NULL REFERENCES item(id),
  price_minor   INTEGER NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'CHF',
  valid_from    TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- price_resolve reads the newest effective row per (price_list, item); this index makes that a b-tree
-- seek rather than a scan of the history. workspace_id first, matching the house §H-TENANT convention.
CREATE INDEX IF NOT EXISTS price_list_item_resolution
ON price_list_item (workspace_id, price_list_id, item_id, valid_from);
-- D00 US-D00.37 (G1, D289): an item's further units, each with its factor to the stock unit (item.unit) as a
-- reduced integer ratio num/den (a box of 12 pieces: 12/1). Read at fill only; every line stamps the factor (R1).
CREATE TABLE IF NOT EXISTS item_unit (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  item_id        TEXT NOT NULL REFERENCES item(id),
  unit           TEXT NOT NULL,
  num            INTEGER NOT NULL,
  den            INTEGER NOT NULL,
  gtin           TEXT,
  changed_reason TEXT,
  created_at     TEXT NOT NULL,
  UNIQUE (workspace_id, item_id, unit)
);

-- D00 US-D00.37 (24.12.2026, «gilt ab»): from a day on, one unit of an item holds another number of stock units. In force
-- on a day: the latest valid_from <= day, else item_unit.num/den, the factor before the first change. One row per day.
-- Read and written by itemUnits.ts alone.
CREATE TABLE IF NOT EXISTS item_unit_change (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  item_id        TEXT NOT NULL REFERENCES item(id),
  item_unit_id   TEXT NOT NULL REFERENCES item_unit(id),
  valid_from     TEXT NOT NULL,
  num            INTEGER NOT NULL,
  den            INTEGER NOT NULL,
  reason         TEXT,
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  UNIQUE (workspace_id, item_unit_id, valid_from)
);

-- D00 US-D00.37 (G1, row kopf-uom-site): a company's own conversions between two units (1 Karton = 6 Flaschen),
-- read under items.units_by_company after an item own factor and before the standards table. One from_unit is
-- num/den to_unit, reduced; one row per pair in either direction.
CREATE TABLE IF NOT EXISTS unit_conversion (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  from_unit      TEXT NOT NULL,
  to_unit        TEXT NOT NULL,
  num            INTEGER NOT NULL,
  den            INTEGER NOT NULL,
  changed_reason TEXT,
  created_by     TEXT,
  created_at     TEXT NOT NULL,
  UNIQUE (workspace_id, from_unit, to_unit)
);

-- D04.4a (spec D04 §4.2): price rules. Only drafts yet: no document, list or deal reads these tables, only
-- price_explain when its caller names a draft. seq is the age of a rule (one number per book, never reused by a later
-- version), rev counts its writes. who_all / what_all: said to be for everybody / on everything; without them and
-- without a price_rule_axis row on that side the rule is unfinished, never general. The columns of the second person
-- and of versions wait for D04.4b and are here so that no column is added to a filled table. One writer:
-- priceRuleStore.ts.
CREATE TABLE IF NOT EXISTS price_rule (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL REFERENCES workspace(id),
  seq                INTEGER NOT NULL,
  rev                INTEGER NOT NULL,
  version_of         TEXT,
  name               TEXT,
  step               TEXT,
  kind               TEXT,
  value_minor        INTEGER,
  value_bp           INTEGER,
  currency           TEXT,
  unit               TEXT,
  who_all            INTEGER NOT NULL DEFAULT 0,
  what_all           INTEGER NOT NULL DEFAULT 0,
  scale_unit         TEXT,
  valid_from         TEXT,
  valid_to           TEXT,
  net                INTEGER NOT NULL DEFAULT 0,
  also_on_net        INTEGER NOT NULL DEFAULT 0,
  state              TEXT NOT NULL,
  created_by         TEXT,
  created_at         TEXT NOT NULL,
  decided_by         TEXT,
  decided_at         TEXT,
  close_requested_by TEXT,
  close_requested_at TEXT,
  stopped_by         TEXT,
  stopped_at         TEXT
);
CREATE INDEX IF NOT EXISTS price_rule_age ON price_rule (workspace_id, seq);
CREATE INDEX IF NOT EXISTS price_rule_state ON price_rule (workspace_id, state);

-- Whom and what a rule names: side who | what | where | except, one row per value.
CREATE TABLE IF NOT EXISTS price_rule_axis (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  rule_id      TEXT NOT NULL REFERENCES price_rule(id),
  side         TEXT NOT NULL,
  axis         TEXT NOT NULL,
  value        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS price_rule_axis_of ON price_rule_axis (workspace_id, rule_id);
CREATE INDEX IF NOT EXISTS price_rule_axis_value ON price_rule_axis (workspace_id, side, axis, value, rule_id);

-- From how much on: of qty (thousandths of price_rule.scale_unit) or amount, counted per line or over the order.
CREATE TABLE IF NOT EXISTS price_rule_scale (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  rule_id      TEXT NOT NULL REFERENCES price_rule(id),
  of           TEXT NOT NULL,
  scope        TEXT NOT NULL,
  from_value   INTEGER NOT NULL,
  value_minor  INTEGER,
  value_bp     INTEGER
);
CREATE INDEX IF NOT EXISTS price_rule_scale_of ON price_rule_scale (workspace_id, rule_id);

-- Every write on a rule, by whom: a second person may be none of them. Append only while the rule exists.
CREATE TABLE IF NOT EXISTS price_rule_edit (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  rule_id      TEXT NOT NULL REFERENCES price_rule(id),
  rev          INTEGER NOT NULL,
  actor        TEXT NOT NULL,
  at           TEXT NOT NULL,
  change_json  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS price_rule_edit_of ON price_rule_edit (workspace_id, rule_id);

-- D04.4b (spec D04 §4.11, rule 3): A STARTED RULE IS NEVER EDITED AND NEVER DELETED, a waiting one included. A draft is
-- free. What may still change: the state along three moves, an earlier last day, a later first day in the move from
-- waiting to live, the marks of who did what, and what names a person when a contact is erased (name, change_json). A
-- row of a draft cannot be moved onto a started rule either. An
-- insert of an axis or scale row on a started rule is refused by the one writer (priceRuleStore.ts), not here: a restore
-- loads the rule before its rows.
CREATE TRIGGER IF NOT EXISTS price_rule_started_no_delete
BEFORE DELETE ON price_rule WHEN OLD.state <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_started_terms
BEFORE UPDATE ON price_rule WHEN OLD.state <> 'draft' AND (
  NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.seq IS NOT OLD.seq OR NEW.version_of IS NOT OLD.version_of
  OR NEW.step IS NOT OLD.step OR NEW.kind IS NOT OLD.kind OR NEW.value_minor IS NOT OLD.value_minor OR NEW.value_bp IS NOT OLD.value_bp
  OR NEW.currency IS NOT OLD.currency OR NEW.unit IS NOT OLD.unit OR NEW.who_all IS NOT OLD.who_all OR NEW.what_all IS NOT OLD.what_all
  OR NEW.scale_unit IS NOT OLD.scale_unit OR NEW.net IS NOT OLD.net OR NEW.also_on_net IS NOT OLD.also_on_net
  OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
)
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_started_name
BEFORE UPDATE ON price_rule WHEN OLD.state <> 'draft' AND NEW.name IS NOT OLD.name AND NEW.name IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_started_state
BEFORE UPDATE ON price_rule WHEN OLD.state <> 'draft' AND NEW.state IS NOT OLD.state
  AND NOT (OLD.state = 'waiting' AND NEW.state IN ('live', 'rejected')) AND NOT (OLD.state = 'live' AND NEW.state = 'withdrawn')
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_started_last_day
BEFORE UPDATE ON price_rule WHEN OLD.state <> 'draft' AND NEW.valid_to IS NOT OLD.valid_to
  AND (NEW.valid_to IS NULL OR (OLD.valid_to IS NOT NULL AND NEW.valid_to > OLD.valid_to))
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_started_first_day
BEFORE UPDATE ON price_rule WHEN OLD.state <> 'draft' AND NEW.valid_from IS NOT OLD.valid_from
  AND NOT (OLD.state = 'waiting' AND NEW.state = 'live' AND NEW.valid_from IS NOT NULL AND (OLD.valid_from IS NULL OR NEW.valid_from > OLD.valid_from))
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_axis_started_no_update
BEFORE UPDATE ON price_rule_axis WHEN (SELECT state FROM price_rule WHERE id = OLD.rule_id) <> 'draft'
  OR (NEW.rule_id IS NOT OLD.rule_id AND (SELECT state FROM price_rule WHERE id = NEW.rule_id) <> 'draft')
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_axis_started_no_delete
BEFORE DELETE ON price_rule_axis WHEN (SELECT state FROM price_rule WHERE id = OLD.rule_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_scale_started_no_update
BEFORE UPDATE ON price_rule_scale WHEN (SELECT state FROM price_rule WHERE id = OLD.rule_id) <> 'draft'
  OR (NEW.rule_id IS NOT OLD.rule_id AND (SELECT state FROM price_rule WHERE id = NEW.rule_id) <> 'draft')
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_scale_started_no_delete
BEFORE DELETE ON price_rule_scale WHEN (SELECT state FROM price_rule WHERE id = OLD.rule_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_edit_started_no_delete
BEFORE DELETE ON price_rule_edit WHEN (SELECT state FROM price_rule WHERE id = OLD.rule_id) <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;
CREATE TRIGGER IF NOT EXISTS price_rule_edit_started_no_update
BEFORE UPDATE ON price_rule_edit WHEN (SELECT state FROM price_rule WHERE id = OLD.rule_id) <> 'draft' AND (
  NEW.id IS NOT OLD.id OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.rule_id IS NOT OLD.rule_id
  OR NEW.rev IS NOT OLD.rev OR NEW.actor IS NOT OLD.actor OR NEW.at IS NOT OLD.at
) OR (NEW.rule_id IS NOT OLD.rule_id AND (SELECT state FROM price_rule WHERE id = NEW.rule_id) <> 'draft')
BEGIN
  SELECT RAISE(ABORT, 'price_rule_started');
END;

-- D00 US-D00.48 (G1, row preis-item-group): one price rule for every item of a price group (item.price_group), in
-- a list. Either a fixed price or an amount off the item's base price (adjust_minor, negative lowers it). Same
-- validity, unit, break and approval columns as price_list_item; an item's own row in the list wins over its group.
-- A third form (row preis-adjust): a percent of the base (adjust_bp, basis points, -1000 is 10 % off), the price per
-- unit rounded once, half-up, to a whole Rappen.
CREATE TABLE IF NOT EXISTS price_list_group_price (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  price_list_id  TEXT NOT NULL REFERENCES price_list(id),
  price_group    TEXT NOT NULL,
  price_minor    INTEGER,
  adjust_minor   INTEGER,
  adjust_bp      INTEGER,
  currency       TEXT NOT NULL DEFAULT 'CHF',
  valid_from     TEXT NOT NULL,
  valid_to       TEXT,
  unit           TEXT,
  min_qty_milli  INTEGER,
  status         TEXT,
  created_by     TEXT,
  decided_by     TEXT,
  decided_at     TEXT,
  -- An open request to end this (accepted) row under items.price.approval: who asked and when. The row keeps
  -- pricing until another person accepts the close (priceRowStore.ts).
  close_requested_by TEXT,
  close_requested_at TEXT,
  -- Who carried the row into this list (the contact merge), one actor per line: a contributor besides created_by,
  -- so neither may decide it (priceRowStore.ts).
  carried_by     TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS price_list_group_price_resolution
ON price_list_group_price (workspace_id, price_list_id, price_group, valid_from);
-- D00 S5a/S6 (US-D00.23, .24, .29): one row per bulk act on the catalog (a bulk set, a bulk archive, a revert,
-- an agent upsert, an import commit). APPEND-ONLY: a row is never updated; a revert is a NEW row naming the act it
-- reverts (revert_of). changes_json holds, per item, the before and after value of every column the act changed,
-- so the way back (items_bulk_update revertOf) restores exactly those values. created_item_ids_json lists the rows
-- an upsert or import created (their way back is archive_item). selection_digest is the hash the dry run answered.
CREATE TABLE IF NOT EXISTS item_bulk_act (
  id                    TEXT PRIMARY KEY,
  workspace_id          TEXT NOT NULL REFERENCES workspace(id),
  kind                  TEXT NOT NULL,
  actor                 TEXT NOT NULL,
  created_at            TEXT NOT NULL,
  reason                TEXT,
  selection_digest      TEXT NOT NULL,
  revert_of             TEXT REFERENCES item_bulk_act(id),
  partial               INTEGER NOT NULL DEFAULT 0,
  changes_json          TEXT NOT NULL,
  created_item_ids_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS item_bulk_act_ws ON item_bulk_act (workspace_id, created_at);
-- The act is the way back's record: never edited, never deleted (integration critic, MINOR). A revert is its own act.
CREATE TRIGGER IF NOT EXISTS item_bulk_act_no_update
BEFORE UPDATE ON item_bulk_act
BEGIN
  SELECT RAISE(ABORT, 'item_bulk_act_immutable');
END;
CREATE TRIGGER IF NOT EXISTS item_bulk_act_no_delete
BEFORE DELETE ON item_bulk_act
BEGIN
  SELECT RAISE(ABORT, 'item_bulk_act_immutable');
END;

-- D04.2: what a line keeps of its price (priceTrace.ts, spec D04 section 4.4): the question, the price, the steps and
-- what did not count, at the moment the line was priced. id is the SHA-256 of the content, so the same answer is one
-- row per book; a line points to it (price_trace_id). Never edited, never deleted.
CREATE TABLE IF NOT EXISTS price_trace (
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  id             TEXT NOT NULL,
  format         INTEGER NOT NULL,
  day            TEXT NOT NULL,
  quantity_milli INTEGER NOT NULL,
  unit           TEXT,
  unit_num       INTEGER NOT NULL,
  unit_den       INTEGER NOT NULL,
  price_minor    INTEGER NOT NULL,
  currency       TEXT NOT NULL,
  source         TEXT NOT NULL,
  stock_unit     TEXT,
  steps_json     TEXT NOT NULL,
  not_used_json  TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE TRIGGER IF NOT EXISTS price_trace_no_update
BEFORE UPDATE ON price_trace
BEGIN
  SELECT RAISE(ABORT, 'price_trace_immutable');
END;
CREATE TRIGGER IF NOT EXISTS price_trace_no_delete
BEFORE DELETE ON price_trace
BEGIN
  SELECT RAISE(ABORT, 'price_trace_immutable');
END;

-- D04.4b (spec D04 §4.11, rule 8): the rules a kept price used, one row each. Written with its trace, never changed.
CREATE TABLE IF NOT EXISTS price_trace_rule (
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  trace_id     TEXT NOT NULL,
  rule_id      TEXT NOT NULL,
  PRIMARY KEY (workspace_id, trace_id, rule_id)
);
CREATE INDEX IF NOT EXISTS price_trace_rule_of ON price_trace_rule (workspace_id, rule_id);
CREATE TRIGGER IF NOT EXISTS price_trace_rule_no_update
BEFORE UPDATE ON price_trace_rule
BEGIN
  SELECT RAISE(ABORT, 'price_trace_immutable');
END;
CREATE TRIGGER IF NOT EXISTS price_trace_rule_no_delete
BEFORE DELETE ON price_trace_rule
BEGIN
  SELECT RAISE(ABORT, 'price_trace_immutable');
END;

-- D00 S6 (US-D00.24): a classified import file, kept until it is committed or expires. rows_json holds every row as
-- classified (new, changed field by field, unchanged, refused) with the matched item id; matched_digest is the
-- digest of the matched items at preview time, which the commit re-checks per row (stale_preview).
CREATE TABLE IF NOT EXISTS item_import_preview (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL REFERENCES workspace(id),
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  rows_json      TEXT NOT NULL,
  matched_digest TEXT NOT NULL,
  committed_act  TEXT
);
`;

/**
 * D00 G1 (US-D00.37, US-D00.48, D289): the additive columns of the units-and-prices slice, spread into
 * `ADDITIVE_COLUMNS` as one line so a parallel slice's merge stays mechanical. Every one is nullable: an older row
 * reads exactly as before (no unit stamp, no validity end, no break, accepted).
 */
export const G1_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // US-D00.37: the four unit pointers (each defaults to the stock unit when null).
  { table: 'item', column: 'unit_purchase', ddl: 'unit_purchase TEXT' },
  { table: 'item', column: 'unit_sales', ddl: 'unit_sales TEXT' },
  { table: 'item', column: 'unit_price', ddl: 'unit_price TEXT' },
  { table: 'item', column: 'unit_ship', ddl: 'unit_ship TEXT' },
  // US-D00.48: the price group, the credit price and the two tags (rows preis-item-group, preis-credit, vk-group).
  { table: 'item', column: 'price_group', ddl: 'price_group TEXT' },
  { table: 'item', column: 'credit_price_minor', ddl: 'credit_price_minor INTEGER' },
  { table: 'item', column: 'discount_group', ddl: 'discount_group TEXT' },
  { table: 'item', column: 'commission_group', ddl: 'commission_group TEXT' },
  // US-D00.48 (row preis-kit): a set's discount off the sum of its components, read under kit_mode sum_discounted.
  { table: 'item', column: 'kit_discount_bp', ddl: 'kit_discount_bp INTEGER' },
  // US-D00.48: validity end, unit, quantity break and the second-person check of a price row.
  { table: 'price_list_item', column: 'valid_to', ddl: 'valid_to TEXT' },
  { table: 'price_list_item', column: 'unit', ddl: 'unit TEXT' },
  { table: 'price_list_item', column: 'min_qty_milli', ddl: 'min_qty_milli INTEGER' },
  { table: 'price_list_item', column: 'status', ddl: 'status TEXT' },
  { table: 'price_list_item', column: 'created_by', ddl: 'created_by TEXT' },
  { table: 'price_list_item', column: 'decided_by', ddl: 'decided_by TEXT' },
  { table: 'price_list_item', column: 'decided_at', ddl: 'decided_at TEXT' },
  { table: 'price_list_item', column: 'close_requested_by', ddl: 'close_requested_by TEXT' },
  { table: 'price_list_item', column: 'close_requested_at', ddl: 'close_requested_at TEXT' },
  { table: 'price_list_item', column: 'carried_by', ddl: 'carried_by TEXT' },
  // US-D00.48 (row preis-adjust): the percent form of a group row (security review: an existing book needs it too).
  { table: 'price_list_group_price', column: 'adjust_bp', ddl: 'adjust_bp INTEGER' },
  // The close request and the carried-by contributor joined the group table after it first shipped on this branch.
  { table: 'price_list_group_price', column: 'close_requested_by', ddl: 'close_requested_by TEXT' },
  { table: 'price_list_group_price', column: 'close_requested_at', ddl: 'close_requested_at TEXT' },
  { table: 'price_list_group_price', column: 'carried_by', ddl: 'carried_by TEXT' },
  // US-D00.48 (row ort-price-site): a price list scoped to a warehouse.
  { table: 'price_list', column: 'warehouse_id', ddl: 'warehouse_id TEXT' },
  // US-D00.37/.48 (R1): the unit, its factor and the price row a line was filled with.
  { table: 'document_line', column: 'unit', ddl: 'unit TEXT' },
  { table: 'document_line', column: 'unit_num', ddl: 'unit_num INTEGER' },
  { table: 'document_line', column: 'unit_den', ddl: 'unit_den INTEGER' },
  { table: 'document_line', column: 'price_row_id', ddl: 'price_row_id TEXT' },
  { table: 'so_line', column: 'unit_num', ddl: 'unit_num INTEGER' },
  { table: 'so_line', column: 'unit_den', ddl: 'unit_den INTEGER' },
  { table: 'so_line', column: 'price_row_id', ddl: 'price_row_id TEXT' },
  // D04.2: what TILL calculated when it priced the line (`price_trace`). NULL: not calculated by TILL, or a line from before.
  { table: 'document_line', column: 'price_trace_id', ddl: 'price_trace_id TEXT' },
  { table: 'so_line', column: 'price_trace_id', ddl: 'price_trace_id TEXT' },
  // V7 (US-A11.38): the account the line was written with (`writtenAccount.ts`). NULL: a line from before; it is never asked about.
  { table: 'document_line', column: 'written_account_id', ddl: 'written_account_id TEXT' },
  { table: 'so_line', column: 'written_account_id', ddl: 'written_account_id TEXT' },
  // N37 (US-A13.10): on a credit note's line, the net a Skonto on the invoice had taken already, so it is not given back. NULL: none.
  { table: 'document_line', column: 'skonto_minor', ddl: 'skonto_minor INTEGER' },
  // US-D00.37 («gilt ab»): calculated, typed or source, as on `document_line`; a trace alone does not say it, because a price typed
  // over a calculated one keeps the trace. NULL: units off, or a line from before.
  { table: 'so_line', column: 'price_origin', ddl: 'price_origin TEXT' },
  // Beside it: 1 when the line came from the offer the order was made from. The size of its box was agreed there and outlives its price.
  { table: 'so_line', column: 'from_offer', ddl: 'from_offer INTEGER' },
  // D04.4b (spec D04 §4.11): the marks of a rule that acts. NULL in every book until a verb starts one (piece B). Who
  // started it, the day a waiting stop asks for, whether it asks for a withdraw, and the reason kept with one.
  { table: 'price_rule', column: 'started_by', ddl: 'started_by TEXT' },
  { table: 'price_rule', column: 'started_at', ddl: 'started_at TEXT' },
  { table: 'price_rule', column: 'close_last_day', ddl: 'close_last_day TEXT' },
  { table: 'price_rule', column: 'close_withdraw', ddl: 'close_withdraw INTEGER' },
  { table: 'price_rule', column: 'stop_reason', ddl: 'stop_reason TEXT' },
  // D04.3a (spec D04 §4.10): a discount typed on one line. All NULL without one. `discount_kind` is percent (basis points),
  // amount or amount_grows (Rappen for the whole line); `discount_qty` is the quantity an amount was agreed for.
  { table: 'document_line', column: 'discount_kind', ddl: 'discount_kind TEXT' },
  { table: 'document_line', column: 'discount_value', ddl: 'discount_value INTEGER' },
  { table: 'document_line', column: 'discount_qty', ddl: 'discount_qty INTEGER' },
  { table: 'so_line', column: 'discount_kind', ddl: 'discount_kind TEXT' },
  { table: 'so_line', column: 'discount_value', ddl: 'discount_value INTEGER' },
  { table: 'so_line', column: 'discount_qty', ddl: 'discount_qty INTEGER' },
  // The part of the order line's net this link used, negative on a credit; NULL when the order line has no discount.
  { table: 'so_line_invoice', column: 'net_minor', ddl: 'net_minor INTEGER' },
];
