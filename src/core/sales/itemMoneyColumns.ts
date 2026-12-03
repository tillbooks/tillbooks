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
  'variant_of_id',
  'track_stock',
  'reorder_point_qty',
  'tracking_mode',
  // D236 Einkauf (slice C2, ek-ch-margin): the margin-scheme flag decides the VAT code of a purchase line.
  'margin_scheme',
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
};

/** The child tables whose rows decide a price an item is sold at (their writers are catalog verbs). */
// D00 S4a: a set's components decide the VAT code it carries (the Art. 19 test); their one writer is item_components_set.
export const ITEM_MONEY_CHILD_TABLES = ['price_list', 'price_list_item', 'item_component'] as const;

/** Whether a column is money (in the list) rather than waived. Unknown columns are money. */
export function isItemMoneyColumn(column: string): boolean {
  return ITEM_COLUMN_WAIVERS[column] === undefined;
}
