/**
 * D00 US-D00.14a (A13): the three nullable columns of an item's own purchase values. Added by ALTER only: no data is
 * migrated, an item and an order line from before hold null and are filled and billed exactly as before.
 */
export const ITEM_PURCHASE_ADDITIVE_COLUMNS: readonly { table: string; column: string; ddl: string }[] = [
  { table: 'item', column: 'expense_account_id', ddl: 'expense_account_id TEXT REFERENCES account(id)' },
  { table: 'item', column: 'purchase_tax_code', ddl: 'purchase_tax_code TEXT' },
  // The item's expense account, stamped when an order line is NEW and never changed on a line that stands.
  { table: 'po_line', column: 'expense_account_id', ddl: 'expense_account_id TEXT REFERENCES account(id)' },
];
