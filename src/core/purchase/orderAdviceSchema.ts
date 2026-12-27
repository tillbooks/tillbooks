/**
 * D352 (D02 §7f): the supplier's minimum order value, and the hold on an order (D353). A leaf module.
 *
 * One row per supplier: an amount in one currency, replaced by `supplier_minimum_set`, taken away with null. No row is
 * today's behaviour.
 */

export const ORDER_ADVICE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // D353 (D02 §7g): the hold on an order, its last one and its last release. NULL and 0 alike: not held.
  { table: 'purchase_order', column: 'on_hold', ddl: 'on_hold INTEGER' },
  { table: 'purchase_order', column: 'hold_reason', ddl: 'hold_reason TEXT' },
  { table: 'purchase_order', column: 'hold_at', ddl: 'hold_at TEXT' },
  { table: 'purchase_order', column: 'hold_by', ddl: 'hold_by TEXT' },
  { table: 'purchase_order', column: 'release_note', ddl: 'release_note TEXT' },
  { table: 'purchase_order', column: 'release_at', ddl: 'release_at TEXT' },
  { table: 'purchase_order', column: 'release_by', ddl: 'release_by TEXT' },
  // D352: why a person sent the order below the minimum, while the minimum stops. NULL otherwise.
  { table: 'purchase_order', column: 'minimum_override_reason', ddl: 'minimum_override_reason TEXT' },
  // When and by whom it was sent like that. NULL: it went out at the minimum, or nothing stopped it.
  { table: 'purchase_order', column: 'minimum_override_at', ddl: 'minimum_override_at TEXT' },
  { table: 'purchase_order', column: 'minimum_override_by', ddl: 'minimum_override_by TEXT' },
];

export const ORDER_ADVICE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS supplier_order_minimum (
  workspace_id        TEXT NOT NULL REFERENCES workspace(id),
  supplier_contact_id TEXT NOT NULL REFERENCES contact(id),
  currency            TEXT NOT NULL,
  amount_rappen       INTEGER NOT NULL CHECK (amount_rappen > 0),
  updated_at          TEXT NOT NULL,
  updated_by          TEXT,
  PRIMARY KEY (workspace_id, supplier_contact_id)
);
`;
