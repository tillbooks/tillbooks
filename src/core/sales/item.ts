/**
 * A09 items EXTENDED into the D00 products/items master (a reusable line default, now a real catalog
 * row). D00 does not fork A09: the same `item` table and the same `create_item`/`update_item`/
 * `archive_item`/`unarchive_item` verbs gain the master-data fields (`sku`, `kind`, `category_id`,
 * `cost_price_minor`, `variant_of_id`, `track_stock`, `reorder_point_qty`), which reach the engine
 * because the ctx boundary schema is `additionalProperties: true`. `delete_item` (hard-delete with a
 * reference census) is the one genuinely new item-lifecycle verb, defined here and registered from
 * `src/api/item-actions.ts`.
 *
 * The three money-path references stay fixed (spec §6b): prices are integer Rappen (Pattern P2, never
 * a float), the tax code resolves against the single A05 enum (Pattern P6), and the revenue account
 * must be an A01 income account. There is no ledger posting here (master data only); archive is a soft
 * flag, delete is fenced by the census so posted history stays resolvable forever (§H-AUDIT spirit).
 * Every write accepts an idempotencyKey (§H-IDEMPOTENT); every row and every query carries
 * workspace_id (§H-TENANT).
 *
 * ## `unit` NARROWED, and why that is a validation rule rather than a migration (F1, 2026-07-29)
 *
 * A09 shipped `unit` as free text, so a pre-D00 row may hold anything an operator typed ('Stunde',
 * 'Std.', 'Einheit'). D00 narrows it to the `ITEM_UNITS` enum because D01 movements and D02/D03
 * quantities branch on the exact values. Narrowing it for EVERY write turned every such row into a
 * row that cannot be edited at all: `updateItem` re-validated `unit` even when the patch was only
 * changing a price, and the Studio editor resends every loaded field, so an operator got
 * `invalid_unit` on a field he never touched, on an item he could no longer use as a variant parent.
 *
 * So the enum is enforced on the value being INTRODUCED, never on the value already stored:
 * `updateItem` validates `unit` only when the patch actually CHANGES it, and `createItem` validates
 * only a unit that is not carried over from the variant parent. A legacy value therefore round-trips
 * untouched, and the only way to move it is to move it to an enum member.
 *
 * A rewriting migration was the alternative and was rejected: it can only map the free-text values
 * someone thought to enumerate, so it would need this rule underneath it anyway for the leftovers,
 * and it would silently rewrite an operator's own word on a guess ('Einheit' is not obviously
 * `piece`). Data an operator typed is not the engine's to reinterpret; refusing to break it is.
 */

import { holdsTyped } from '../search/sqlFold.js';
import { mainUnitProblem } from './mainUnitGuard.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { CURRENCIES } from '../setup/enums.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { applySavedView } from '../customization/views.js';
import { isItemKind, isItemStatus, isItemUnit } from './itemEnums.js';
// D00 S4a: a set is never stockable; its components count as references and are read with the item.
import { setStockProblem, readComponents } from './itemComponents.js';
import { rejectIntroducedSalesDefaults, INVALID_SALES_CODE_SQL } from './itemSalesCode.js';
import { rejectIntroducedPurchaseDefaults } from '../purchase/purchaseAccounts.js';
import { deleteSignaturesOfItem } from '../purchase/priceStatement.js';
import { stockUnitOf, unitPointerProblem, unitSaid, UNIT_POINTERS, UNIT_POINTER_COLUMNS, type UnitPointer } from './itemUnits.js';
import { guardItemPrices } from './priceGuard.js';
import { itemStatement, joinItemAct } from './itemHistoryLedger.js';
import { itemNumberDue } from './itemNumbers.js';
import { itemExpectedProblem, itemExpectedShape } from './itemExpected.js';
// D00 slice G3 (US-D00.41, .46): the stock type, sold and purchased flags, and the sale block.
import { isItemStockType, isBlockLevel, effectiveStockType, ITEM_STOCK_TYPES, BLOCK_LEVELS } from './itemSite.js';

/** D00 US-D00.10: the longest description or note an item takes, the peer's bound. */
export const ITEM_TEXT_MAX = 4000;

export interface CreateItemInput {
  name: string;
  /** The SALES price, integer Rappen (D00's `sales_price_rappen`). */
  defaultUnitPriceMinor: number;
  /**
   * What `defaultUnitPriceMinor` is priced in; `costPriceMinor` is always in the base currency. Absent means the workspace base
   * currency, resolved at write time, never a literal (a base currency is a SETTING; `CURRENCIES`
   * admits CHF, EUR and USD).
   */
  currency?: string;
  defaultTaxCode?: string | null;
  revenueAccountId?: string | null;
  /** US-D00.14a: the expense account and the input VAT code a purchase line of this item starts with. Null: none. */
  expenseAccountId?: string | null;
  purchaseTaxCode?: string | null;
  unit?: string | null;
  /** D00: a stable per-workspace article number. Optional; unique across the workspace when set. */
  sku?: string | null;
  /** US-D00.71: `false` leaves an item without a number even while `items.number.auto` is on. Absent: the setting decides. */
  autoNumber?: boolean;
  /** D00: `product` (stockable) or `service` (never stockable). Null when unset (A09 back-compat). */
  kind?: string | null;
  /** D00: the two-level category tree id (`item_category`), or null for uncategorised. */
  categoryId?: string | null;
  /** D00: the Einstandspreis, integer Rappen. Null when not tracked. */
  costPriceMinor?: number | null;
  /** D00: the parent item this is a variant of. Exactly one level (a variant of a variant is refused). */
  variantOfId?: string | null;
  /** D00: whether D01 tracks stock for this item (products only). */
  trackStock?: boolean;
  /** D00: the low-stock threshold in whole units (the stock ledger's qty convention, lg-use-qty-unit). */
  reorderPointQty?: number | null;
  /** D00 US-D00.10: the multi-line sales text a document line takes. Null when none. */
  description?: string | null;
  /** D00 US-D00.10: an internal note, never printed. Null when none. */
  note?: string | null;
  /** D00 US-D00.10: `active` (default) or `draft`. */
  status?: string;
  /** D00 G3 (US-D00.41): sold (default true) and purchased (default true). */
  isSold?: boolean;
  isPurchased?: boolean;
  /** D00 G3 (US-D00.41): `stocked` sets track_stock; any other type clears it. Absent: derived from trackStock. */
  stockType?: string;
  /** D00 G3 (US-D00.46): `none` (default), `warn` or `refuse` on a sales line, with the text the line shows. */
  saleBlock?: string;
  saleBlockReason?: string | null;
  idempotencyKey?: string;
}

export interface ItemPatch {
  name?: string;
  defaultUnitPriceMinor?: number;
  currency?: string;
  defaultTaxCode?: string | null;
  revenueAccountId?: string | null;
  expenseAccountId?: string | null;
  purchaseTaxCode?: string | null;
  unit?: string | null;
  sku?: string | null;
  kind?: string | null;
  categoryId?: string | null;
  costPriceMinor?: number | null;
  trackStock?: boolean;
  reorderPointQty?: number | null;
  description?: string | null;
  note?: string | null;
  status?: string;
  /** D00 G1 (US-D00.37): the unit to buy, sell, price and ship in (null: the stock unit). Needs `items.units`. */
  unitPurchase?: string | null;
  unitSales?: string | null;
  unitPrice?: string | null;
  unitShip?: string | null;
  /** D00 G1 (US-D00.48): the price group a list's group rows price, the credit price, the two tags. */
  priceGroup?: string | null;
  creditPriceMinor?: number | null;
  discountGroup?: string | null;
  commissionGroup?: string | null;
  /** D00 G1 (row preis-kit): a set's discount off its component sum in basis points, read under kit_mode sum_discounted. */
  kitDiscountBp?: number | null;
  isSold?: boolean;
  isPurchased?: boolean;
  stockType?: string;
  saleBlock?: string;
  saleBlockReason?: string | null;
}

/** D00 G1: the item columns of the units-and-prices slice, patch key to column. */
const G1_TEXT_FIELDS = [
  ['priceGroup', 'price_group'],
  ['discountGroup', 'discount_group'],
  ['commissionGroup', 'commission_group'],
] as const;

interface ItemRow {
  id: string;
  workspace_id: string;
  name: string;
  default_unit_price_minor: number;
  currency: string;
  default_tax_code: string | null;
  revenue_account_id: string | null;
  unit: string | null;
  archived: number;
  created_at: string;
  item_sku: string | null;
  kind: string | null;
  category_id: string | null;
  cost_price_minor: number | null;
  variant_of_id: string | null;
  track_stock: number;
  reorder_point_qty: number | null;
  description: string | null;
  note: string | null;
  status: string | null;
  /** D236 ek-ch-margin (swissFormsSchema): the Sammlerstück flag, read by `get_item` only. */
  margin_scheme?: number | null;
  /** D00 G3 (itemSiteSchema). */
  is_sold?: number | null;
  is_purchased?: number | null;
  stock_type?: string | null;
  sale_block?: string | null;
  sale_block_reason?: string | null;
  /** D00 G1 (US-D00.37, .48): read when set, answered only then. */
  unit_purchase?: string | null;
  unit_sales?: string | null;
  unit_price?: string | null;
  unit_ship?: string | null;
  price_group?: string | null;
  credit_price_minor?: number | null;
  discount_group?: string | null;
  commission_group?: string | null;
  kit_discount_bp?: number | null;
  /** US-D00.14a: answered only when set. */
  expense_account_id?: string | null;
  purchase_tax_code?: string | null;
  /** J02: whether the goods carry a lot, a serial number, or both. */
  tracking_mode?: string | null;
}

/**
 * D00 G1: the units-and-prices fields (and US-D00.14a the two purchase fields) an item answers, each ONLY when set, so an item of a book that uses none of
 * them keeps exactly today's shape (US-D00.66).
 */
function g1Fields(row: ItemRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of UNIT_POINTERS) {
    const v = (row as unknown as Record<string, unknown>)[UNIT_POINTER_COLUMNS[p]];
    if (typeof v === 'string' && v.length > 0) out[p] = v;
  }
  for (const [key, column] of G1_TEXT_FIELDS) {
    const v = row[column];
    if (typeof v === 'string' && v.length > 0) out[key] = v;
  }
  if (typeof row.credit_price_minor === 'number') out.creditPriceMinor = row.credit_price_minor;
  if (typeof row.kit_discount_bp === 'number') out.kitDiscountBp = row.kit_discount_bp;
  if (row.expense_account_id) out.expenseAccountId = row.expense_account_id;
  if (row.purchase_tax_code) out.purchaseTaxCode = row.purchase_tax_code;
  return out;
}

function mapItem(row: ItemRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    defaultUnitPriceMinor: row.default_unit_price_minor,
    currency: row.currency,
    defaultTaxCode: row.default_tax_code,
    revenueAccountId: row.revenue_account_id,
    unit: row.unit,
    archived: row.archived === 1,
    createdAt: row.created_at,
    sku: row.item_sku,
    kind: row.kind,
    categoryId: row.category_id,
    costPriceMinor: row.cost_price_minor,
    variantOfId: row.variant_of_id,
    trackStock: row.track_stock === 1,
    reorderPointQty: row.reorder_point_qty,
    description: row.description ?? null,
    note: row.note ?? null,
    status: row.status ?? 'active',
    ...g1Fields(row),
    isSold: row.is_sold !== 0,
    isPurchased: row.is_purchased !== 0,
    stockType: effectiveStockType(row),
    saleBlock: row.sale_block ?? 'none',
    saleBlockReason: row.sale_block_reason ?? null,
    // Answered only where the goods carry a lot or a serial number, so every other item answers as before.
    ...(row.tracking_mode && row.tracking_mode !== 'none' ? { trackingMode: row.tracking_mode } : {}),
  };
}

/** A blank text is stored as null, so "no description" has one spelling. */
function emptyToNull(text: string | null | undefined): string | null {
  return typeof text === 'string' && text.trim().length > 0 ? text : null;
}

function readItem(ctx: WorkspaceContext, itemId: string): ItemRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as ItemRow | undefined;
}

function taxCodeExists(ctx: WorkspaceContext, code: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT code FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, code) as { code: string } | undefined;
  return row !== undefined;
}

function isIncomeAccount(ctx: WorkspaceContext, accountId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT type FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, accountId) as { type: string } | undefined;
  return row !== undefined && row.type === 'income';
}

function categoryExists(ctx: WorkspaceContext, categoryId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM item_category WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, categoryId) as { id: string } | undefined;
  return row !== undefined;
}

/** True when `sku` is already used by a DIFFERENT item in this workspace (uniqueness, §H-TENANT). */
function skuTaken(ctx: WorkspaceContext, sku: string, exceptItemId: string | null): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM item WHERE workspace_id = ? AND item_sku = ? AND id != ?')
    .get(ctx.workspaceId, sku, exceptItemId ?? '') as { id: string } | undefined;
  return row !== undefined;
}

/** Whether a table exists in this database, so a D01-dependent check degrades gracefully when absent. */
function tableExists(ctx: WorkspaceContext, table: string): boolean {
  const row = ctx.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  return row !== undefined;
}

/**
 * D01 on-hand for one item, or 0 when D01 is not installed (P9 graceful degradation: the stock table
 * simply does not exist yet, so the check that would gate turning `track_stock` off cannot fire).
 */
function stockOnHand(ctx: WorkspaceContext, itemId: string): number {
  if (!tableExists(ctx, 'stock_movement')) return 0;
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(qty), 0) AS onHand FROM stock_movement WHERE workspace_id = ? AND item_id = ?')
    .get(ctx.workspaceId, itemId) as { onHand: number } | undefined;
  return row?.onHand ?? 0;
}

/**
 * Reject a `unit` that is being INTRODUCED and is not an `ITEM_UNITS` member.
 *
 * `stored` is the value this write is replacing (the patched row's current unit, or the variant
 * parent's). A write that leaves it where it is passes untouched, which is what keeps a pre-D00
 * free-text unit editable (see the header). Clearing to null is always allowed.
 */
function rejectIntroducedUnit(next: string | null | undefined, stored: string | null): Result | null {
  if (next === undefined || next === null) return null;
  if (next === stored) return null;
  if (!isItemUnit(next)) return err('invalid_unit', { unit: next });
  return null;
}

/**
 * Validate the item fields shared by create and update. Each is validated only when defined, so a
 * patch that omits a field is not forced to resend it. Returns the first rejection, or null.
 *
 * `unit` is deliberately NOT here: it is the one field whose admissible set narrowed after rows were
 * already written, so it needs the stored value to judge against and is checked by
 * `rejectIntroducedUnit` at each call site instead.
 */
function validateItemFields(
  ctx: WorkspaceContext,
  fields: {
    defaultUnitPriceMinor?: number | undefined;
    currency?: string | undefined;
    defaultTaxCode?: string | null | undefined;
    revenueAccountId?: string | null | undefined;
    kind?: string | null | undefined;
    categoryId?: string | null | undefined;
    costPriceMinor?: number | null | undefined;
    reorderPointQty?: number | null | undefined;
    description?: string | null | undefined;
    note?: string | null | undefined;
    status?: string | undefined;
    isSold?: boolean | undefined;
    isPurchased?: boolean | undefined;
    stockType?: string | undefined;
    saleBlock?: string | undefined;
    saleBlockReason?: string | null | undefined;
  },
): Result | null {
  for (const field of ['isSold', 'isPurchased'] as const) {
    if (fields[field] !== undefined && typeof fields[field] !== 'boolean') return err('invalid_input', { field });
  }
  if (fields.stockType !== undefined && !isItemStockType(fields.stockType)) {
    return err('invalid_input', { field: 'stockType', allowed: [...ITEM_STOCK_TYPES] });
  }
  if (fields.saleBlock !== undefined && !isBlockLevel(fields.saleBlock)) {
    return err('invalid_input', { field: 'saleBlock', allowed: [...BLOCK_LEVELS] });
  }
  if (fields.saleBlockReason !== undefined && fields.saleBlockReason !== null) {
    if (typeof fields.saleBlockReason !== 'string') return err('invalid_input', { field: 'saleBlockReason' });
    if (fields.saleBlockReason.length > 500) return err('text_too_long', { field: 'saleBlockReason', max: 500 });
  }
  for (const field of ['description', 'note'] as const) {
    const text = fields[field];
    if (text === undefined || text === null) continue;
    if (typeof text !== 'string') return err('invalid_input', { field });
    if (text.length > ITEM_TEXT_MAX) return err('text_too_long', { field, max: ITEM_TEXT_MAX });
  }
  if (fields.status !== undefined && !isItemStatus(fields.status)) {
    return err('invalid_status', { status: fields.status });
  }
  if (
    fields.defaultUnitPriceMinor !== undefined &&
    (!Number.isInteger(fields.defaultUnitPriceMinor) || fields.defaultUnitPriceMinor < 0)
  ) {
    return err('invalid_price');
  }
  if (
    fields.costPriceMinor !== undefined &&
    fields.costPriceMinor !== null &&
    (!Number.isInteger(fields.costPriceMinor) || fields.costPriceMinor < 0)
  ) {
    return err('invalid_cost_price', { costPriceMinor: fields.costPriceMinor });
  }
  if (
    fields.reorderPointQty !== undefined &&
    fields.reorderPointQty !== null &&
    (!Number.isInteger(fields.reorderPointQty) || fields.reorderPointQty < 0)
  ) {
    return err('invalid_reorder_point', { reorderPointQty: fields.reorderPointQty });
  }
  if (fields.currency !== undefined && !CURRENCIES.has(fields.currency)) {
    return err('invalid_currency', { currency: fields.currency });
  }
  if (fields.kind !== undefined && fields.kind !== null && !isItemKind(fields.kind)) {
    return err('invalid_kind', { kind: fields.kind });
  }
  if (
    fields.defaultTaxCode !== undefined &&
    fields.defaultTaxCode !== null &&
    !taxCodeExists(ctx, fields.defaultTaxCode)
  ) {
    return err('unknown_tax_code', { taxCode: fields.defaultTaxCode });
  }
  if (
    fields.revenueAccountId !== undefined &&
    fields.revenueAccountId !== null &&
    !isIncomeAccount(ctx, fields.revenueAccountId)
  ) {
    return err('invalid_revenue_account', { revenueAccountId: fields.revenueAccountId });
  }
  if (
    fields.categoryId !== undefined &&
    fields.categoryId !== null &&
    !categoryExists(ctx, fields.categoryId)
  ) {
    return err('category_not_found', { categoryId: fields.categoryId });
  }
  return null;
}

/** `spokenFor` (US-D00.71): numbers a file states in any of its rows, a refused one too; an automatic number steps past them. */
export function createItem(ctx: WorkspaceContext, input: CreateItemInput, spokenFor?: ReadonlySet<string>): Result {
  if (typeof input.name !== 'string' || input.name.trim().length === 0) {
    return err('invalid_input', { field: 'name' });
  }

  // Variant inheritance (US-D00.2): a snapshot of the parent's defaults at creation time, never a
  // live link, so later parent edits never silently mutate a variant. Exactly one level deep.
  let parent: ItemRow | undefined;
  if (input.variantOfId !== undefined && input.variantOfId !== null) {
    parent = readItem(ctx, input.variantOfId);
    if (parent === undefined) return err('parent_not_found', { variantOfId: input.variantOfId });
    if (parent.variant_of_id !== null) return err('variant_chain_not_allowed', { variantOfId: input.variantOfId });
  }

  const resolved = {
    unit: input.unit !== undefined ? input.unit : parent?.unit ?? null,
    defaultTaxCode: input.defaultTaxCode !== undefined ? input.defaultTaxCode : parent?.default_tax_code ?? null,
    categoryId: input.categoryId !== undefined ? input.categoryId : parent?.category_id ?? null,
    kind: input.kind !== undefined ? input.kind : parent?.kind ?? null,
    defaultUnitPriceMinor:
      input.defaultUnitPriceMinor !== undefined ? input.defaultUnitPriceMinor : parent?.default_unit_price_minor ?? 0,
    costPriceMinor: input.costPriceMinor !== undefined ? input.costPriceMinor : parent?.cost_price_minor ?? null,
    trackStock:
      input.stockType !== undefined ? input.stockType === 'stocked' : input.trackStock !== undefined ? input.trackStock : parent?.track_stock === 1,
    reorderPointQty:
      input.reorderPointQty !== undefined ? input.reorderPointQty : parent?.reorder_point_qty ?? null,
    revenueAccountId: input.revenueAccountId !== undefined ? input.revenueAccountId : parent?.revenue_account_id ?? null,
    expenseAccountId: input.expenseAccountId !== undefined ? input.expenseAccountId : parent?.expense_account_id ?? null,
    purchaseTaxCode: input.purchaseTaxCode !== undefined ? input.purchaseTaxCode : parent?.purchase_tax_code ?? null,
    // A variant takes the parent's sales text like its other defaults (a snapshot, never a live link);
    // the internal note stays the parent's own.
    description: input.description !== undefined ? input.description : parent?.description ?? null,
    note: input.note !== undefined ? input.note : null,
    status: input.status !== undefined ? input.status : 'active',
  };

  const invalid = validateItemFields(ctx, {
    defaultUnitPriceMinor: resolved.defaultUnitPriceMinor,
    currency: input.currency,
    defaultTaxCode: resolved.defaultTaxCode,
    revenueAccountId: resolved.revenueAccountId,
    kind: resolved.kind,
    categoryId: resolved.categoryId,
    costPriceMinor: resolved.costPriceMinor,
    reorderPointQty: resolved.reorderPointQty,
    description: resolved.description,
    note: resolved.note,
    status: resolved.status,
    isSold: input.isSold,
    isPurchased: input.isPurchased,
    stockType: input.stockType,
    saleBlock: input.saleBlock,
    saleBlockReason: input.saleBlockReason,
  });
  if (invalid) return invalid;
  // D00 G3 (R2): a stock type and a trackStock that say different things are refused, never guessed between.
  if (input.stockType !== undefined && input.trackStock !== undefined && input.trackStock !== (input.stockType === 'stocked')) {
    return err('invalid_input', { field: 'stockType', reason: 'only stockType stocked tracks stock; send one of the two' });
  }
  // D00 S5a: a sales code or revenue account this create INTRODUCES (not the variant parent's) must fit a sale.
  const badDefaults = rejectIntroducedSalesDefaults(ctx, resolved, {
    defaultTaxCode: parent?.default_tax_code ?? null,
    revenueAccountId: parent?.revenue_account_id ?? null,
  });
  if (badDefaults) return badDefaults;
  // US-D00.14a: the same rule for the expense account and the input VAT code (a purchase line must be able to carry them).
  const badPurchase = rejectIntroducedPurchaseDefaults(ctx, resolved, {
    expenseAccountId: parent?.expense_account_id ?? null,
    purchaseTaxCode: parent?.purchase_tax_code ?? null,
    trackStock: parent?.track_stock === 1,
  });
  if (badPurchase) return badPurchase;

  // The unit a variant CARRIES OVER from its parent is already-stored data, so it passes even when the
  // parent predates the enum; a unit this call introduces must be an ITEM_UNITS member. Without a
  // parent the carried-over value is null, so a plain create is still validated strictly.
  const badUnit = rejectIntroducedUnit(resolved.unit, parent?.unit ?? null);
  if (badUnit) return badUnit;

  // A service is never stockable (US-D00.5). Only refuse when the kind is definitely a service; an
  // un-kinded A09 item may still carry the flag inertly.
  if (resolved.trackStock && resolved.kind === 'service') return err('services_not_stockable');

  const sku = typeof input.sku === 'string' && input.sku.trim().length > 0 ? input.sku.trim() : null;
  if (sku !== null && skuTaken(ctx, sku, null)) return err('sku_taken', { sku });

  // US-D00.71: an item without a number takes the next one of its range, found and written down in this transaction.
  if (input.autoNumber !== undefined && typeof input.autoNumber !== 'boolean') return err('invalid_input', { field: 'autoNumber' });
  const run = (): Result => {
    // Asked again under the write lock: another process may have given this very number since.
    if (sku !== null && skuTaken(ctx, sku, null)) return err('sku_taken', { sku });
    const id = ctx.ids.next('item');
    const due = sku === null && input.autoNumber !== false ? itemNumberDue(ctx, { categoryId: resolved.categoryId, kind: resolved.kind }, spokenFor) : null;
    ctx.store.db
      .prepare(
        `INSERT INTO item (
           id, workspace_id, name, default_unit_price_minor, currency,
           default_tax_code, revenue_account_id, unit, created_at,
           item_sku, kind, category_id, cost_price_minor, variant_of_id, track_stock, reorder_point_qty,
           description, note, status, is_sold, is_purchased, stock_type, sale_block, sale_block_reason,
           expense_account_id, purchase_tax_code
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        input.name.trim(),
        resolved.defaultUnitPriceMinor,
        // Resolved, not defaulted: the single place an unnamed item currency is decided, agreeing with
        // what postEntry will book the resulting document line in.
        input.currency ?? baseCurrencyOf(ctx),
        resolved.defaultTaxCode,
        resolved.revenueAccountId,
        resolved.unit,
        ctx.clock.now(),
        due?.number ?? sku,
        resolved.kind,
        resolved.categoryId,
        resolved.costPriceMinor,
        input.variantOfId ?? null,
        resolved.trackStock ? 1 : 0,
        resolved.reorderPointQty,
        emptyToNull(resolved.description),
        emptyToNull(resolved.note),
        resolved.status,
        input.isSold === false ? 0 : 1,
        input.isPurchased === false ? 0 : 1,
        // Null lets the insert trigger derive it from track_stock (R2): one writer of the pair.
        input.stockType ?? null,
        input.saleBlock ?? 'none',
        emptyToNull(input.saleBlockReason),
        resolved.expenseAccountId,
        resolved.purchaseTaxCode,
      );
    due?.give(id);
    return ok({ item: mapItem(readItem(ctx, id) as ItemRow) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return joinItemAct(ctx, 'create_item', () => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'create_item', run));
  }
  return joinItemAct(ctx, 'create_item', () => ctx.store.tx(run));
}

export interface UpdateItemInput {
  itemId: string;
  patch: ItemPatch;
  /** US-D00.72: the values the caller saw, by field name. Absent: nothing is compared. */
  expected?: unknown;
}

/** US-D00.72: what `expected` refuses, for a write under its lock and for a draft before it is filed. Null without one. */
export function updateItemExpectedProblem(ctx: WorkspaceContext, input: UpdateItemInput): Err | null {
  if (input.expected === undefined) return null;
  const shape = itemExpectedShape(input.expected);
  if (shape) return shape;
  const row = readItem(ctx, input.itemId);
  if (row === undefined) return err('not_found', { itemId: input.itemId });
  return itemExpectedProblem(ctx, input.itemId, input.expected, mapItem(row), (input.patch ?? {}) as Record<string, unknown>);
}

export function updateItem(ctx: WorkspaceContext, input: UpdateItemInput): Result {
  // ONE IMMEDIATE TRANSACTION (critic R2-4). The patch writes `default_unit_price_minor` and
  // `cost_price_minor`; as a bare autocommit UPDATE it could wait out a newer TILL's migration lock in
  // the busy handler and then land in the migrated book, where no check saw it. Under `store.tx` the
  // marker is read under the write lock first, and the checks and the write see one snapshot.
  // Security review 20.12.2026 (S2): under items.price.approval the outcome check holds every field a price reads.
  return joinItemAct(ctx, 'update_item', () => ctx.store.tx(() => guardItemPrices(ctx, { itemIds: [input.itemId] }, () => updateItemUnderLock(ctx, input))));
}

/**
 * Every check `update_item` holds a patch to, without the write: the single place a patch is judged. A revert of a
 * bulk, upsert or import act (`itemBulk.ts`) judges each item's before values here in its dry run, then writes them
 * through `updateItem`, so a way back never bypasses a rule a person's edit meets (integration critic, MAJOR).
 */
export function itemPatchProblem(ctx: WorkspaceContext, itemId: string, patchIn: ItemPatch | undefined): Result | null {
  const existing = readItem(ctx, itemId);
  if (existing === undefined) return err('not_found', { itemId });
  const input = { itemId };
  const patch = patchIn ?? {};
  if (patch.name !== undefined && patch.name.trim().length === 0) {
    return err('invalid_input', { field: 'name' });
  }
  const invalid = validateItemFields(ctx, patch);
  if (invalid) return invalid;
  // D00 S5a: only a sales code or revenue account this patch CHANGES is held to the sale rules.
  const badDefaults = rejectIntroducedSalesDefaults(ctx, patch, {
    defaultTaxCode: existing.default_tax_code,
    revenueAccountId: existing.revenue_account_id,
  });
  if (badDefaults) return badDefaults;

  // Only a unit the patch actually CHANGES is held to the enum, so a pre-D00 free-text unit survives
  // an edit to any other field (F1: the Studio editor resends every loaded field on save).
  const badUnit = rejectIntroducedUnit(patch.unit, existing.unit);
  if (badUnit) return badUnit;
  // A02 fx-unit-change: the main unit stands while stock, movements or open documents count in it.
  const heldUnit = mainUnitProblem(ctx, itemId, existing.unit, patch.unit);
  if (heldUnit) return heldUnit;

  // The kind the item WILL have after this patch, and the track_stock it will carry. A service is
  // never stockable, whichever half of the pair the patch is setting (US-D00.5).
  const nextKind = patch.kind !== undefined ? patch.kind : existing.kind;
  if (patch.stockType !== undefined && patch.trackStock !== undefined && patch.trackStock !== (patch.stockType === 'stocked')) {
    return err('invalid_input', { field: 'stockType', reason: 'only stockType stocked tracks stock; send one of the two' });
  }
  const nextTrackStock =
    patch.stockType !== undefined ? patch.stockType === 'stocked' : patch.trackStock !== undefined ? patch.trackStock : existing.track_stock === 1;
  if (nextTrackStock && nextKind === 'service') return err('services_not_stockable');
  // US-D00.14a: only an expense account or input VAT code this patch CHANGES is judged, for the stock flag it ends with.
  const badPurchase = rejectIntroducedPurchaseDefaults(ctx, { expenseAccountId: patch.expenseAccountId, purchaseTaxCode: patch.purchaseTaxCode, trackStock: nextTrackStock }, {
    expenseAccountId: existing.expense_account_id ?? null,
    purchaseTaxCode: existing.purchase_tax_code ?? null,
    trackStock: existing.track_stock === 1,
  });
  if (badPurchase) return badPurchase;
  const setStock = setStockProblem(ctx, input.itemId, nextTrackStock);
  if (setStock) return setStock;

  // Turning stock tracking OFF while D01 still reports on-hand is refused (P9: if D01 is absent the
  // check degrades and the flag is inert).
  if (patch.trackStock === false && existing.track_stock === 1 && stockOnHand(ctx, input.itemId) !== 0) {
    return err('stock_on_hand_nonzero', { itemId: input.itemId });
  }
  // D00 G3 (US-D00.41): a stock type that changes while stock is on hand is refused (the guarded write in
  // `updateItemUnderLock` re-checks it in the same statement, R5).
  if (patch.stockType !== undefined && patch.stockType !== effectiveStockType(existing) && stockOnHand(ctx, input.itemId) !== 0) {
    return err('stock_type_in_use', { itemId: input.itemId, onHand: stockOnHand(ctx, input.itemId) });
  }

  if (patch.sku !== undefined && patch.sku !== null && patch.sku.trim().length > 0) {
    if (skuTaken(ctx, patch.sku.trim(), input.itemId)) return err('sku_taken', { sku: patch.sku.trim() });
  }
  // D00 G1 (US-D00.37): each pointer names the stock unit or a unit of the item, and only while units are on.
  const pointers = unitPointerProblem(ctx, input.itemId, patch as Partial<Record<UnitPointer, string | null>>);
  if (pointers) return pointers;
  // D00 G1 (US-D00.48): a credit price is integer Rappen; a group or tag a short code.
  if (patch.creditPriceMinor !== undefined && patch.creditPriceMinor !== null && (!Number.isInteger(patch.creditPriceMinor) || patch.creditPriceMinor < 0)) {
    return err('invalid_price', { field: 'creditPriceMinor' });
  }
  if (patch.kitDiscountBp !== undefined && patch.kitDiscountBp !== null && (!Number.isInteger(patch.kitDiscountBp) || patch.kitDiscountBp < 0 || patch.kitDiscountBp > 10000)) {
    return err('invalid_input', { field: 'kitDiscountBp', reason: 'basis points, a whole number from 0 to 10000' });
  }
  for (const [key] of G1_TEXT_FIELDS) {
    const v = patch[key];
    if (v !== undefined && v !== null && v !== '' && (typeof v !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(v))) {
      return err('invalid_input', { field: key, reason: 'a short code: letters, digits, dot, dash, underscore' });
    }
  }
  return null;
}

function updateItemUnderLock(ctx: WorkspaceContext, input: UpdateItemInput): Result {
  const moved = updateItemExpectedProblem(ctx, input);
  if (moved) return moved;
  const problem = itemPatchProblem(ctx, input.itemId, input.patch);
  if (problem) return problem;
  const patch = input.patch ?? {};

  // D00 G3 (US-D00.41, R5): a stock type change is ONE guarded write, first, that sets stock_type and track_stock
  // together and checks the on-hand in the same statement; 0 rows (a movement booked since the check) refuses it
  // before anything else of the patch is written.
  if (patch.stockType !== undefined) {
    const existing = readItem(ctx, input.itemId) as ItemRow;
    const before = effectiveStockType(existing);
    if (patch.stockType !== before) {
      const onHandZero = tableExists(ctx, 'stock_movement')
        ? '(SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND item_id = ?) = 0'
        : '(? IS NOT NULL AND ? IS NOT NULL)';
      const res = ctx.store.db
        .prepare(
          `UPDATE item SET stock_type = ?, track_stock = ? WHERE workspace_id = ? AND id = ?
             AND COALESCE(stock_type, CASE WHEN track_stock = 1 THEN 'stocked' ELSE 'not_stocked' END) = ? AND ${onHandZero}`,
        )
        .run(patch.stockType, patch.stockType === 'stocked' ? 1 : 0, ctx.workspaceId, input.itemId, before, ctx.workspaceId, input.itemId);
      if (res.changes !== 1) return err('stock_type_in_use', { itemId: input.itemId });
    }
  }

  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const push = (col: string, value: string | number | null): void => {
    sets.push(`${col} = ?`);
    params.push(value);
  };
  if (patch.name !== undefined) push('name', patch.name.trim());
  if (patch.defaultUnitPriceMinor !== undefined) push('default_unit_price_minor', patch.defaultUnitPriceMinor);
  if (patch.currency !== undefined) push('currency', patch.currency);
  if (patch.defaultTaxCode !== undefined) push('default_tax_code', patch.defaultTaxCode);
  if (patch.revenueAccountId !== undefined) push('revenue_account_id', patch.revenueAccountId);
  if (patch.expenseAccountId !== undefined) push('expense_account_id', patch.expenseAccountId);
  if (patch.purchaseTaxCode !== undefined) push('purchase_tax_code', patch.purchaseTaxCode);
  if (patch.unit !== undefined) push('unit', patch.unit);
  if (patch.sku !== undefined) {
    const trimmed = typeof patch.sku === 'string' && patch.sku.trim().length > 0 ? patch.sku.trim() : null;
    push('item_sku', trimmed);
  }
  if (patch.kind !== undefined) push('kind', patch.kind);
  if (patch.categoryId !== undefined) push('category_id', patch.categoryId);
  if (patch.costPriceMinor !== undefined) push('cost_price_minor', patch.costPriceMinor);
  // A trackStock beside a stockType was checked equal above; the stock type's guarded write already set it.
  if (patch.trackStock !== undefined && patch.stockType === undefined) push('track_stock', patch.trackStock ? 1 : 0);
  if (patch.reorderPointQty !== undefined) push('reorder_point_qty', patch.reorderPointQty);
  if (patch.description !== undefined) push('description', emptyToNull(patch.description));
  if (patch.note !== undefined) push('note', emptyToNull(patch.note));
  if (patch.status !== undefined) push('status', patch.status);
  // D00 G1 (US-D00.37, .48).
  const stock = stockUnitOf(ctx, input.itemId);
  for (const p of UNIT_POINTERS) {
    const v = patch[p];
    if (v !== undefined) push(UNIT_POINTER_COLUMNS[p], typeof v === 'string' && v.length > 0 ? unitSaid(v, stock) : null);
  }
  for (const [key, column] of G1_TEXT_FIELDS) {
    const v = patch[key];
    if (v !== undefined) push(column, typeof v === 'string' && v.length > 0 ? v : null);
  }
  if (patch.creditPriceMinor !== undefined) push('credit_price_minor', patch.creditPriceMinor);
  if (patch.kitDiscountBp !== undefined) push('kit_discount_bp', patch.kitDiscountBp);
  if (patch.isSold !== undefined) push('is_sold', patch.isSold ? 1 : 0);
  if (patch.isPurchased !== undefined) push('is_purchased', patch.isPurchased ? 1 : 0);
  if (patch.saleBlock !== undefined) push('sale_block', patch.saleBlock);
  if (patch.saleBlockReason !== undefined) push('sale_block_reason', emptyToNull(patch.saleBlockReason));

  if (sets.length > 0) {
    itemStatement(ctx.store.db, `UPDATE item SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`)
      .run(...params, ctx.workspaceId, input.itemId);
  }
  // A cost somebody states is the cost, to the Rappen: the exact pair learned from an order (20.00 for 24, D02 7b) goes.
  if (patch.costPriceMinor !== undefined) ctx.store.db.prepare('UPDATE item SET cost_exact_minor = NULL, cost_exact_milli = NULL WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, input.itemId);
  return ok({ item: mapItem(readItem(ctx, input.itemId) as ItemRow) });
}

export function archiveItem(ctx: WorkspaceContext, input: { itemId: string }): Result {
  return joinItemAct(ctx, 'archive_item', () => ctx.store.tx(() => guardItemPrices(ctx, { itemIds: [input.itemId] }, () => archiveItemLocked(ctx, input))));
}

function archiveItemLocked(ctx: WorkspaceContext, input: { itemId: string }): Result {
  const result = ctx.store.db
    .prepare('UPDATE item SET archived = 1 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.itemId);
  if (result.changes === 0) return err('not_found', { itemId: input.itemId });
  return ok({ item: mapItem(readItem(ctx, input.itemId) as ItemRow) });
}

export function unarchiveItem(ctx: WorkspaceContext, input: { itemId: string }): Result {
  return joinItemAct(ctx, 'unarchive_item', () => ctx.store.tx(() => guardItemPrices(ctx, { itemIds: [input.itemId] }, () => unarchiveItemLocked(ctx, input))));
}

function unarchiveItemLocked(ctx: WorkspaceContext, input: { itemId: string }): Result {
  const result = ctx.store.db
    .prepare('UPDATE item SET archived = 0 WHERE workspace_id = ? AND id = ?')
    .run(ctx.workspaceId, input.itemId);
  if (result.changes === 0) return err('not_found', { itemId: input.itemId });
  return ok({ item: mapItem(readItem(ctx, input.itemId) as ItemRow) });
}

/**
 * D00 US-D00.6 hard-delete, fenced by a reference census: an item referenced ANYWHERE (a document
 * line, a price-list row, a variant, a D01 stock movement, or a G00 custom-field value) can never be
 * hard-deleted, so posted history stays resolvable forever. The verb returns `item_referenced` with
 * the reference kinds, and the caller offers archive instead. Only a truly orphan item is removed.
 *
 * `custom_field_value` is in the census because spec §6b makes `item` the headline custom-field
 * attachment point (F9). Its rows key on (`entity_kind`, `entity_id`) rather than on an `item_id`
 * column, so a hard delete without this check leaves an operator's own typed values stranded on a
 * dead `entity_id`, invisible to every screen and undeletable through any verb.
 */
/**
 * D00 US-D00.57 (repairs D1): every column of the schema that holds an item's id, with the name `item_referenced`
 * reports. The first six keep the names the refusal always used. A new table that references an item joins this
 * list, or `ITEM_ID_COLUMNS_NOT_ITEMS` when its `item_id` names something else; the guard test reads the schema
 * and fails a column in neither.
 */
export const ITEM_REFERENCES: readonly { table: string; column: string; label: string; where?: string }[] = [
  { table: 'document_line', column: 'item_id', label: 'document_line' },
  { table: 'price_list_item', column: 'item_id', label: 'price_list_item' },
  { table: 'item', column: 'variant_of_id', label: 'variant' },
  { table: 'stock_movement', column: 'item_id', label: 'stock_movement' },
  { table: 'item_component', column: 'set_item_id', label: 'item_component' },
  { table: 'item_component', column: 'component_item_id', label: 'item_component' },
  { table: 'deal_line', column: 'item_id', label: 'deal_line' },
  { table: 'so_line', column: 'item_id', label: 'so_line' },
  { table: 'po_line', column: 'item_id', label: 'po_line' },
  { table: 'po_amendment_line', column: 'item_id', label: 'po_amendment_line' },
  { table: 'vendor_bill_line', column: 'item_id', label: 'vendor_bill_line' },
  { table: 'goods_receipt_doc_line', column: 'item_id', label: 'goods_receipt_doc_line' },
  { table: 'three_way_match_line', column: 'item_id', label: 'three_way_match_line' },
  { table: 'requisition_line', column: 'item_id', label: 'requisition_line' },
  { table: 'supplier_item_price', column: 'item_id', label: 'supplier_item_price' },
  // D02 7e: an order whose line moved to another item still holds the word somebody gave on the price of the first. TILL's own
  // signature is nobody's word: it holds nothing back and goes with the item.
  { table: 'po_price_statement', column: 'item_id', label: 'po_price_statement', where: "said_by <> 'till'" },
  { table: 'supplier_item_preference', column: 'item_id', label: 'supplier_item_preference' },
  { table: 'supplier_return_line', column: 'item_id', label: 'supplier_return_line' },
  { table: 'reorder_policy', column: 'item_id', label: 'reorder_policy' },
  // D00 G3 (US-D00.44): the item's per-warehouse row; like a reorder policy it is kept, so the item is archived instead.
  { table: 'item_site', column: 'item_id', label: 'item_site' },
  // D287 (G3 critic F6): a granted block override is history, so the item is archived instead.
  { table: 'item_block_override', column: 'item_id', label: 'item_block_override' },
  { table: 'lot', column: 'item_id', label: 'lot' },
  { table: 'serial', column: 'item_id', label: 'serial' },
  { table: 'stocktake_line', column: 'item_id', label: 'stocktake_line' },
  { table: 'cycle_count_line', column: 'item_id', label: 'cycle_count_line' },
  { table: 'inventory_adjustment', column: 'item_id', label: 'inventory_adjustment' },
  { table: 'inventory_valuation_method', column: 'item_id', label: 'inventory_valuation_method' },
  { table: 'inventory_valuation_line', column: 'item_id', label: 'inventory_valuation_line' },
  // J06 §11: what a person stated the goods are worth is history, so the item is archived instead.
  { table: 'inventory_writedown', column: 'item_id', label: 'inventory_writedown' },
  { table: 'landed_cost_target', column: 'item_id', label: 'landed_cost_target' },
  { table: 'pos_sale_line', column: 'item_id', label: 'pos_sale_line' },
  { table: 'time_entry', column: 'item_id', label: 'time_entry' },
  { table: 'project_activity', column: 'item_id', label: 'project_activity' },
  { table: 'retainer', column: 'fee_item_id', label: 'retainer' },
  { table: 'shop_item', column: 'item_id', label: 'shop_item' },
  { table: 'shop_item_text', column: 'item_id', label: 'shop_item' },
  { table: 'shop_item_media', column: 'item_id', label: 'shop_item' },
  // D00 G1 (US-D00.37): the item's own units; removed with item_unit_set remove: true before the delete.
  { table: 'item_unit', column: 'item_id', label: 'item_unit' },
  // D03 US-D03.42: the items it names and the ones that name it; empty the list with item_substitute_set first.
  { table: 'item_substitute', column: 'item_id', label: 'item_substitute' },
  { table: 'item_substitute', column: 'substitute_item_id', label: 'item_substitute' },
  // D03 US-D03.43: an agreed quantity of the item; take the line off the agreement first.
  { table: 'sales_agreement_line', column: 'item_id', label: 'sales_agreement' },
  // J02 US-J02.7: goods one place asked another for.
  { table: 'stock_request_line', column: 'item_id', label: 'stock_request' },
  // J02 US-J02.8: an item of a movement that repeats.
  { table: 'stock_repeat_line', column: 'item_id', label: 'stock_repeat' },
  // J02 US-J02.10: an item that is a container, what travels in one, and a deposit an invoice charged.
  { table: 'container_item', column: 'item_id', label: 'container' },
  { table: 'container_content', column: 'container_item_id', label: 'container' },
  { table: 'container_content', column: 'item_id', label: 'container' },
  { table: 'container_deposit', column: 'item_id', label: 'container_deposit' },
  // Which container of a draft follows its goods; a row points at the item, also after its line was taken away.
  { table: 'container_follow', column: 'item_id', label: 'container' },
  // D03 US-D03.55: how long it must still be good for at one customer; take it away with customer_days_left_set days: null.
  { table: 'customer_days_left', column: 'item_id', label: 'customer_days_left' },
  { table: 'item_unit_change', column: 'item_id', label: 'item_unit_change' },
  // J01 US-J01.17: the days its new lots start with; like a reorder policy it is kept, so the item is archived instead.
  { table: 'lot_item_days', column: 'item_id', label: 'lot_item_days' },
];

/** Columns named like an item reference that hold another kind of id (each with what it names). */
export const ITEM_ID_COLUMNS_NOT_ITEMS: readonly { table: string; column: string; names: string }[] = [
  { table: 'dunning_posting', column: 'item_id', names: 'dunning_item' },
  { table: 'implementation_task', column: 'template_item_id', names: 'a migration template entry' },
  { table: 'checklist_run_item', column: 'item_id', names: 'a checklist template entry' },
  { table: 'checklist_signoff', column: 'run_item_id', names: 'checklist_run_item' },
  { table: 'checklist_own_step', column: 'after_item_id', names: 'a checklist template entry' },
  { table: 'checklist_run_own_step', column: 'run_item_id', names: 'checklist_run_item' },
  { table: 'checklist_run_own_step', column: 'after_item_id', names: 'a checklist template entry' },
  { table: 'checklist_item_note', column: 'item_id', names: 'a step of a checklist' },
  { table: 'payroll_net_pay_claims', column: 'item_id', names: 'a payroll payout item' },
  { table: 'payroll_net_pay_items', column: 'resends_item_id', names: 'the returned payroll payout item that this one pays again' },
  { table: 'item_history', column: 'item_id', names: 'the item itself, kept on purpose after it is deleted (US-D00.25); it never holds a delete back' },
  // US-D00.71: the item a number was given to, kept after the item is deleted so the number never comes back; it blocks no delete.
  { table: 'item_number_given', column: 'item_id', names: 'the item a number was once given to' },
  // A10 US-A10.33: a saved set of lines holds no article back; a row whose article is gone is named when the set is added.
  { table: 'line_set_row', column: 'item_id', names: 'the article a saved row was made of; the set is judged when it is added' },
];

/** Recurring templates whose stored lines name the item (`recurring_schedule.lines_json`, A12). */
function recurringTemplates(ctx: WorkspaceContext, itemId: string): number {
  if (!tableExists(ctx, 'recurring_schedule')) return 0;
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM recurring_schedule s
        WHERE s.workspace_id = ? AND json_valid(s.lines_json)
          AND EXISTS (SELECT 1 FROM json_each(s.lines_json) j WHERE json_extract(j.value, '$.itemId') = ?)`,
    )
    .get(ctx.workspaceId, itemId) as { n: number };
  return row.n;
}

export function deleteItem(ctx: WorkspaceContext, input: { itemId: string; idempotencyKey?: string }): Result {
  const run = (): Result => {
    const existing = readItem(ctx, input.itemId);
    if (existing === undefined) return err('not_found', { itemId: input.itemId });

    const refs: string[] = [];
    const count = (table: string, column: string, where?: string): number => {
      if (!tableExists(ctx, table)) return 0;
      const row = ctx.store.db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND ${column} = ?${where === undefined ? '' : ` AND ${where}`}`)
        .get(ctx.workspaceId, input.itemId) as { n: number };
      return row.n;
    };
    // The G00 attachment point, counted on the (entity_kind, entity_id) pair the table is actually
    // keyed by. `tableExists` guards it the same way the D01 probe is guarded (P9).
    const customFieldValues = (): number => {
      if (!tableExists(ctx, 'custom_field_value')) return 0;
      const row = ctx.store.db
        .prepare(
          "SELECT COUNT(*) AS n FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'item' AND entity_id = ?",
        )
        .get(ctx.workspaceId, input.itemId) as { n: number };
      return row.n;
    };

    // D00 US-D00.57 (repairs D1): every place that needs the item, from ONE list (`ITEM_REFERENCES`); the guard
    // test `test/masterdata/pos-refund-cost.test.mjs` fails a new item column of the schema that is in neither list.
    for (const r of ITEM_REFERENCES) {
      if (refs.includes(r.label)) continue;
      if (count(r.table, r.column, r.where) > 0) refs.push(r.label);
    }
    if (customFieldValues() > 0 && !refs.includes('custom_field_value')) refs.push('custom_field_value');
    if (recurringTemplates(ctx, input.itemId) > 0) refs.push('recurring_schedule');
    if (refs.length > 0) return err('item_referenced', { itemId: input.itemId, refs });

    return guardItemPrices(ctx, { itemIds: [input.itemId] }, () => {
      if (tableExists(ctx, 'po_price_statement')) deleteSignaturesOfItem(ctx, input.itemId);
      ctx.store.db.prepare('DELETE FROM item WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, input.itemId);
      return ok({ itemId: input.itemId, deleted: true });
    });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const key = input.idempotencyKey;
    return joinItemAct(ctx, 'delete_item', () => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'delete_item', run));
  }
  return joinItemAct(ctx, 'delete_item', run);
}

export function getItem(ctx: WorkspaceContext, input: { itemId: string }): Result {
  const row = readItem(ctx, input.itemId);
  if (row === undefined) return err('not_found', { itemId: input.itemId });
  // D236 ek-ch-margin (area 06's seam): the margin-scheme flag beside the item, so `list_items` and every other item
  // payload stay as they were; `item_set_margin_scheme` writes it.
  return ok({ item: mapItem(row), components: readComponents(ctx, input.itemId), marginScheme: row.margin_scheme === 1 });
}

/** D00 US-D00.22: the orders `list_items` sorts by (`name` is the A09 order and the default). */
export const ITEM_LIST_SORTS = ['name', 'sku', 'price', 'price_desc'] as const;
/** D00 US-D00.22: "the items that would book wrongly": no output VAT code, no revenue account. */
export const ITEM_LIST_MISSING = ['tax_code', 'revenue_account', 'tax_code_invalid'] as const;
/** D00 US-D00.22: the status filter; `archived` is the soft-retire flag, the others the US-D00.10 state. */
export const ITEM_LIST_STATUSES = ['active', 'draft', 'archived'] as const;

export interface ListItemsFilter {
  query?: string;
  includeArchived?: boolean;
  kind?: string;
  categoryId?: string;
  savedViewId?: string;
  /** D00 US-D00.22: `active`, `draft` or `archived`. Set, it decides archived rows (includeArchived is ignored). */
  status?: string;
  taxCode?: string;
  revenueAccountId?: string;
  /** D00 US-D00.22: `tax_code` or `revenue_account`, the default that is missing. */
  missing?: string;
  /** D00 US-D00.22: an inclusive sales price range, integer Rappen. */
  priceMinMinor?: number;
  priceMaxMinor?: number;
  /** D00 US-D00.22: one of `ITEM_LIST_SORTS`, `name` by default. */
  sort?: string;
}

const SORT_SQL: Record<(typeof ITEM_LIST_SORTS)[number], string> = {
  name: 'name, id',
  // An item without an Artikelnummer sorts after every numbered one, never first.
  sku: 'item_sku IS NULL, item_sku, name, id',
  price: 'default_unit_price_minor, name, id',
  price_desc: 'default_unit_price_minor DESC, name, id',
};

export function listItems(ctx: WorkspaceContext, filter: ListItemsFilter = {}): Result {
  // The G00 seam, one unconditional call, exactly as `listDocuments` makes it (F5 retrofit).
  const viewed = applySavedView(ctx, 'item', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter as ListItemsFilter;
  const oneOf = (field: string, value: unknown, allowed: readonly string[]): Result | null =>
    value === undefined || value === null || value === '' || (typeof value === 'string' && allowed.includes(value))
      ? null
      : err('invalid_input', { field, allowed });
  const bad =
    oneOf('status', filter.status, ITEM_LIST_STATUSES) ??
    oneOf('missing', filter.missing, ITEM_LIST_MISSING) ??
    oneOf('sort', filter.sort, ITEM_LIST_SORTS);
  if (bad) return bad;
  for (const field of ['priceMinMinor', 'priceMaxMinor'] as const) {
    const v = filter[field];
    if (v !== undefined && v !== null && (!Number.isInteger(v) || v < 0)) return err('invalid_input', { field });
  }

  const clauses = ['workspace_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId];
  const status = typeof filter.status === 'string' && filter.status.length > 0 ? filter.status : null;
  if (status === 'archived') clauses.push('archived = 1');
  else if (status !== null) {
    clauses.push('archived = 0', "COALESCE(status, 'active') = ?");
    params.push(status);
  } else if (!filter.includeArchived) clauses.push('archived = 0');
  if (filter.query !== undefined && filter.query.length > 0) {
    clauses.push(holdsTyped(['name', 'item_sku']));
    params.push(filter.query, filter.query);
  }
  if (filter.kind !== undefined && filter.kind.length > 0) {
    clauses.push('kind = ?');
    params.push(filter.kind);
  }
  if (filter.categoryId !== undefined && filter.categoryId.length > 0) {
    clauses.push('category_id = ?');
    params.push(filter.categoryId);
  }
  if (typeof filter.taxCode === 'string' && filter.taxCode.length > 0) {
    clauses.push('default_tax_code = ?');
    params.push(filter.taxCode);
  }
  if (typeof filter.revenueAccountId === 'string' && filter.revenueAccountId.length > 0) {
    clauses.push('revenue_account_id = ?');
    params.push(filter.revenueAccountId);
  }
  if (filter.missing === 'tax_code') clauses.push("(default_tax_code IS NULL OR default_tax_code = '')");
  if (filter.missing === 'revenue_account') clauses.push("(revenue_account_id IS NULL OR revenue_account_id = '')");
  // D00 S5a: the items whose stored sales code is refused today, so a person can select and bulk-fix them.
  if (filter.missing === 'tax_code_invalid') clauses.push(INVALID_SALES_CODE_SQL);
  if (typeof filter.priceMinMinor === 'number') {
    clauses.push('default_unit_price_minor >= ?');
    params.push(filter.priceMinMinor);
  }
  if (typeof filter.priceMaxMinor === 'number') {
    clauses.push('default_unit_price_minor <= ?');
    params.push(filter.priceMaxMinor);
  }
  const sort = (typeof filter.sort === 'string' && filter.sort.length > 0 ? filter.sort : 'name') as (typeof ITEM_LIST_SORTS)[number];
  const rows = ctx.store.db
    .prepare(`SELECT * FROM item WHERE ${clauses.join(' AND ')} ORDER BY ${SORT_SQL[sort]}`)
    .all(...params) as ItemRow[];
  return ok({ items: rows.map(mapItem) });
}
