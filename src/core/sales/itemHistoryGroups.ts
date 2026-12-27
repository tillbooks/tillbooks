/**
 * D00 US-D00.25: the groups of the item history. A LEAF: the pins and the landscape read it while they load, and the item
 * writes reach `itemHistory.ts` too (US-D00.72 asks it which costs a caller may not see), so it must stand before them.
 */
/** The groups a history is filtered by, and the columns of each. */
export const ITEM_HISTORY_GROUPS = {
  basics: ['name', 'item_sku', 'kind', 'status', 'archived', 'unit', 'category_id', 'variant_of_id'],
  texts: ['description', 'note'],
  prices: ['default_unit_price_minor', 'currency', 'unit_price', 'credit_price_minor', 'price_group', 'discount_group', 'kit_discount_bp'],
  costs: ['cost_price_minor'],
  booking: ['default_tax_code', 'revenue_account_id', 'expense_account_id', 'purchase_tax_code', 'margin_scheme'],
  sales: ['is_sold', 'sale_block', 'sale_block_reason', 'unit_sales', 'unit_ship', 'commission_group'],
  purchase: ['is_purchased', 'unit_purchase'],
  stock: ['stock_type', 'tracking_mode'],
  planning: ['reorder_point_qty'],
  other: [],
} as const satisfies Record<string, readonly string[]>;
export type ItemHistoryGroup = keyof typeof ITEM_HISTORY_GROUPS;
