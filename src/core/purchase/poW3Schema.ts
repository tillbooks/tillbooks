/**
 * D236 Einkauf, slice W3PO (the purchase order's off-by-default depth): the additive columns of blanket orders,
 * drop shipment and purchase units, spread into `ADDITIVE_COLUMNS` (`src/core/store/schema.ts`) as one line. A leaf
 * module (it imports nothing).
 *
 * Every column is nullable or carries a default that reads an existing row as what it was: an order without `kind`
 * is an ordinary order, without `dropship` it is delivered to us, a line without a purchase unit is ordered in the
 * item's stock unit (factor 1).
 *
 *  - ek-blanket (decision e10): a blanket order is a `purchase_order` of `kind = 'blanket'`, never a new record
 *    kind. `valid_from` / `valid_to` are its term. A call-off is an ordinary order with `blanket_id`, and each of its
 *    lines names the agreement line it draws on (`blanket_line_id`). The remaining quantity is DERIVED from the
 *    call-off lines, never stored.
 *  - ek-drop-order: `dropship = 1` and the sales order it serves (`sales_order_id`); each line names its sales
 *    order line (`so_line_id`). A receipt on such an order writes no stock movement.
 *  - ek-line-unit: the purchase unit (a label such as Karton) and its factor in stock units, on the supplier price
 *    row and on the order line. The receipt books `qty x factor` stock units.
 */

export const PO_W3_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  // ek-blanket, ek-blanket-calloff.
  { table: 'purchase_order', column: 'kind', ddl: "kind TEXT NOT NULL DEFAULT 'order'" },
  { table: 'purchase_order', column: 'valid_from', ddl: 'valid_from TEXT' },
  { table: 'purchase_order', column: 'valid_to', ddl: 'valid_to TEXT' },
  { table: 'purchase_order', column: 'blanket_id', ddl: 'blanket_id TEXT' },
  { table: 'po_line', column: 'blanket_line_id', ddl: 'blanket_line_id TEXT' },
  // ek-drop-order, ek-drop-deliver.
  { table: 'purchase_order', column: 'dropship', ddl: 'dropship INTEGER NOT NULL DEFAULT 0' },
  { table: 'purchase_order', column: 'sales_order_id', ddl: 'sales_order_id TEXT' },
  { table: 'po_line', column: 'so_line_id', ddl: 'so_line_id TEXT' },
  // ek-line-unit.
  { table: 'po_line', column: 'purchase_unit', ddl: 'purchase_unit TEXT' },
  { table: 'po_line', column: 'purchase_factor', ddl: 'purchase_factor INTEGER' },
  { table: 'supplier_item_price', column: 'purchase_unit', ddl: 'purchase_unit TEXT' },
  { table: 'supplier_item_price', column: 'purchase_factor', ddl: 'purchase_factor INTEGER' },
  // ek-drop-order: how much of the sales line this order line covers, in the SALES line's own thousandths. An order in
  // whole cartons brings more than the customer ordered, and only this much is delivered to the sales line. NULL (a row
  // written before): the ordered quantity times its factor, read in the sales line's unit, as before.
  { table: 'po_line', column: 'so_qty_milli', ddl: 'so_qty_milli INTEGER' },
  // ek-use-item-cost: the exact cost behind the item's whole-Rappen `cost_price_minor`, as the ratio it came from (20.00
  // for 24 pieces). Read only while its rounding still equals `cost_price_minor`, so a price typed later always wins.
  { table: 'item', column: 'cost_exact_minor', ddl: 'cost_exact_minor INTEGER' },
  { table: 'item', column: 'cost_exact_milli', ddl: 'cost_exact_milli INTEGER' },
];

/** The two order kinds (e10). `order` is every order there was before. */
export const PO_KINDS = ['order', 'blanket'] as const;
export type PoKind = (typeof PO_KINDS)[number];

export function isPoKind(v: unknown): v is PoKind {
  return typeof v === 'string' && (PO_KINDS as readonly string[]).includes(v);
}
