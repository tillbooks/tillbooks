/**
 * D00 S6 (narrowed, round 2 and 3): THE ONE DECLARED LIST of the item columns a posting, a valuation, a PO price or
 * a price resolution reads. `ITEM_MONEY_COLUMNS` is every column of `PRAGMA table_info(item)` except the waivers
 * below, each waived with its reason (identity or display, never read for an amount). A NEW COLUMN IS MONEY UNTIL
 * SOMEONE WAIVES IT: `test/sales/item-money-columns.test.mjs` partitions the live table and fails on a column in
 * neither list. Each parked slice (S2, S3a, S3b) adds its own columns when it lands.
 *
 * Readers: the Vorschlag pin digests these columns of a pinned item (`vorschlagPin.ts`, `ITEM_COLUMNS`), and the
 * import's blank-cell rule (`#leer`) applies to them only, never to a hand list.
 *
 * Child tables (price-list rows, the price lists themselves, set components once S4a lands) are a separate list:
 * `ITEM_MONEY_CHILD_TABLES`.
 */

/** Today's item columns that decide an amount, a VAT code, an account or a quantity rule. */
export const ITEM_MONEY_COLUMNS = [
  'default_unit_price_minor',
  'currency',
  'default_tax_code',
  'revenue_account_id',
  'unit',
  'kind',
  'cost_price_minor',
  // The exact cost beside it (20.00 for 24 pieces, D02 section 7b): an order line without a supplier price is priced from it.
  'cost_exact_minor',
  'cost_exact_milli',
  'variant_of_id',
  'track_stock',
  'reorder_point_qty',
  'tracking_mode',
  // D236 Einkauf (slice C2, ek-ch-margin): the margin-scheme flag decides the VAT code of a purchase line.
  'margin_scheme',
  // D00 G1 (US-D00.37): the four unit pointers decide the unit a line is filled in and priced per.
  'unit_purchase',
  'unit_sales',
  'unit_price',
  'unit_ship',
  // D00 G1 (US-D00.48): the price group selects a list's group rows; the credit price prices an unlinked return; the
  // discount group is the tag the discount rules read (an amount).
  'price_group',
  'credit_price_minor',
  'discount_group',
  // D00 G1 (row preis-kit): a set's discount off its component sum decides its base price under kit_mode.
  'kit_discount_bp',
  // D00 slice G3 (US-D00.41, .46): sold and purchased decide whether a line may be written, stock_type decides
  // track_stock (what moves stock and value), sale_block refuses or warns a sales line.
  'is_sold',
  'is_purchased',
  'stock_type',
  'sale_block',
  // US-D00.14a (A13): the expense account and the input VAT code a purchase line of the item starts with.
  'expense_account_id',
  'purchase_tax_code',
] as const;
export type ItemMoneyColumn = (typeof ITEM_MONEY_COLUMNS)[number];

/** The waived columns, each with its reason. Identity or display only; none is read for an amount. */
export const ITEM_COLUMN_WAIVERS: Readonly<Record<string, string>> = {
  id: 'identity: the row key',
  workspace_id: 'identity: the tenant',
  name: 'display: the line text default, never an amount; a rename must not stale every Vorschlag pinning the item',
  item_sku: 'identity: the Artikelnummer an import or upsert matches by',
  archived: 'display and lifecycle: an archived item is refused as a new line, never priced differently',
  category_id: 'display: the grouping tree; no posting, valuation or price reads it',
  created_at: 'identity: when the row was made',
  description: 'display: the sales text a filled line takes (U1, added after the S6 critic listed the waivers)',
  note: 'display: an internal note, never printed and never read for an amount (U1)',
  status: 'display: active or draft (U1); a draft item is offered, never priced differently',
  commission_group: 'display: a tag the commission reports group by (D00 G1, row vk-group); no posting, valuation or price reads it',
  sale_block_reason: 'display: the text a sale block shows on the line; sale_block itself is the money column (G3)',
};

/** The child tables whose rows decide a price an item is sold at (their writers are catalog verbs). */
// D00 S4a: a set's components decide the VAT code it carries (the Art. 19 test); their one writer is item_components_set.
// D00 G1: the units of an item decide a line's factor and price; a group row prices every item of its group.
export const ITEM_MONEY_CHILD_TABLES = ['price_list', 'price_list_item', 'item_component', 'item_unit', 'item_unit_change', 'price_list_group_price'] as const;

/** Whether a column is money (in the list) rather than waived. Unknown columns are money. */
export function isItemMoneyColumn(column: string): boolean {
  return ITEM_COLUMN_WAIVERS[column] === undefined;
}

/**
 * D00 slice G3 (US-D00.44, F30): the twin of `ITEM_MONEY_COLUMNS` for `item_site`. Every column of
 * `PRAGMA table_info(item_site)` is in this list or waived below with its reason; the partition test
 * (`test/masterdata/item-site.test.mjs`) fails a column in neither. An agent write to one of these is a Vorschlag
 * under the dial family `catalog` (`item_site_set` is a catalog verb), never a direct write.
 */
export const ITEM_SITE_MONEY_COLUMNS = ['stock_type', 'purchase_block', 'allow_negative'] as const;

/** The waived `item_site` columns, each with its reason. */
export const ITEM_SITE_COLUMN_WAIVERS: Readonly<Record<string, string>> = {
  id: 'identity: the row key',
  workspace_id: 'identity: the tenant',
  item_id: 'identity: the item the row belongs to',
  warehouse_id: 'identity: the warehouse the row belongs to',
  purchase_block_reason: 'display: the text a purchase block shows on the line; purchase_block is the money column',
  // US-D00.45, the non-money site fields: none decides an amount, a tax code, an account or whether a line may post.
  preferred_supplier_id: 'planning: the supplier a PO suggestion names first; the PO line is priced by the supplier price row, not by this field',
  buyer_id: 'planning: not offered while nothing reads it; the person who buys for this warehouse; no amount',
  planner_id: 'planning: not offered while nothing reads it; the person who plans this warehouse; no amount',
  reorder_point_qty: 'planning: when the reorder list suggests an order; a suggestion never posts',
  min_order_qty: 'planning: the smallest order a suggestion proposes; a suggestion never posts',
  safety_stock_qty: 'planning: the stock the reorder proposal keeps aside; no amount',
  lead_time_days: 'planning: the days a PO date suggestion adds; no amount',
  gr_days: 'planning: not offered while nothing reads it; the days a receipt waits for inspection; no amount',
  default_location_id: 'use-site: the bin a new line of this warehouse pre-fills; the movement meets every site guard at the bin it names',
  origin_country: 'logistics: not offered while nothing reads it; the country of origin; no amount',
  count_cycle_days: 'planning: not offered while nothing reads it; how often the item is counted here; a count posts only through the stocktake',
  commit_rule: 'planning: not offered while nothing reads it; what a reservation commits first; a reservation never posts',
  created_at: 'identity: when the row was made',
  updated_at: 'identity: when the row last changed',
  updated_by: 'identity: who changed it last',
};
