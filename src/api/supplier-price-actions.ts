/**
 * D236 Einkauf (supplier slice): the new verbs of supplier prices and of purchasing import and export.
 *
 *   - `supplier_price_rank_set` (ek-price-preferred): the order of the suppliers of one item.
 *   - `supplier_price_import` / `supplier_price_export` (ek-price-import): a supplier price list as CSV,
 *     preview then apply, idempotent by file content, off by default (`purchasing.price_import`).
 *   - `po_export` (ek-io-export): orders, lines, receipts or open quantities as CSV.
 *   - `po_import` (ek-io-import): draft orders from a CSV, preview then apply, idempotent by file content,
 *     off by default (`purchasing.po_import`); a `mapping` renames source columns (ek-io-migrate seam).
 *
 * The D02 verbs `supplier_price_upsert` and `supplier_price_list` stay in `purchase-order-actions.ts`;
 * their engine (`core/purchase/supplierPrices.ts`) is this slice's. Defined here and spread into the
 * registry as one line, the sibling pattern, so parallel builders collide over a line, not a block.
 * Nothing here posts: a supplier price and a draft order are master data and documents, not entries.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { supplierPriceRankSet } from '../core/purchase/supplierPrices.js';
import { supplierPriceImport, supplierPriceExport } from '../core/purchase/supplierPriceIo.js';
import { poExport, poImport } from '../core/purchase/poIo.js';
import type { ActionKind } from './actionKind.js';

export interface SupplierPriceActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const STR_ARRAY = { type: 'array', items: { type: 'string' } } as const;
const OBJ = { type: 'object' } as const;

export function supplierPriceActions(h: SupplierPriceActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  return [
    ctxAction(
      'supplier_price_rank_set',
      'write:reversible:internal',
      'Lege die Reihenfolge der Lieferanten eines Artikels fest (supplier order of one item): supplierContactIds is the whole order, the first is rank 1, the supplier a reorder uses. Replaces the item`s ranking as a whole (an empty list clears it); calling it again with the earlier order changes it back. Every id must be a contact of this workspace and may appear once (invalid_reference, invalid_input). expected (optional) is the order you saw, as supplier ids (an empty list for none): when another order stands now, and not the one this call sets, it is refused value_changed with changed [{ field, expected, now }] and nothing is written. Touches no price row: the price history stays append-only.',
      ctxSchema({ itemId: STR, supplierContactIds: STR_ARRAY, expected: STR_ARRAY, actor: STR, idempotencyKey: STR }, ['itemId', 'supplierContactIds']),
      (ctx, input) => supplierPriceRankSet(ctx, as(input)),
    ),
    ctxAction(
      'supplier_price_import',
      'write:correctable:internal',
      'Importiere eine Preisliste (supplier price list import, CSV with semicolons and a decimal comma; columns lieferant/supplier, artikel/item, preis/price, optional währung/currency, gültig ab/valid_from, gültig bis/valid_to, ab menge/min_qty, lieferfrist/lead_time_days, lieferanten-nr/supplier_sku, einkaufseinheit/purchase_unit with inhalt/purchase_factor when the price is per carton). mode preview (default) checks every row and writes nothing: each row is new, duplicate (an identical price row exists) or refused with its code. mode apply needs the setting purchasing.price_import = on (else price_import_off), refuses the whole file when any row is refused (import_has_errors, zero rows), and appends only the new rows (source import). Idempotent by content: a file applied before adds nothing and answers alreadyImported:true. The history stays append-only; a wrong price is corrected by a newer one. warnings price_is_tills_own names a line whose number is TILL\'s own conversion or the item cost; it is imported all the same.',
      ctxSchema({ csv: STR, mode: STR, supplierContactId: STR, actor: STR, idempotencyKey: STR }, ['csv']),
      (ctx, input) => supplierPriceImport(ctx, as(input)),
    ),
    ctxAction(
      'supplier_price_export',
      'read',
      'Exportiere die Lieferantenpreise (supplier prices as CSV, the same columns supplier_price_import reads): scope current (default, the price valid today per supplier, item and minimum quantity) or history (every row). Filter by supplierContactId or itemId. Returns filename, mediaType and the csv text.',
      ctxSchema({ supplierContactId: STR, itemId: STR, scope: STR }, []),
      (ctx, input) => supplierPriceExport(ctx, as(input)),
    ),
    ctxAction(
      'po_export',
      'read',
      'Exportiere Bestellungen (purchase orders as CSV, semicolons and decimal comma): table orders (default, one row per order with status, currency, totals and the expected day), lines (ordered, received, billed and open quantity per line), receipts (every goods receipt line) or open (only the open quantities of sent orders). Filter by status, supplierContactId and an order-day range from / to. Returns filename, mediaType and the csv text. Posts nothing.',
      ctxSchema({ table: STR, status: STR, supplierContactId: STR, from: STR, to: STR }, []),
      (ctx, input) => poExport(ctx, as(input)),
    ),
    ctxAction(
      'po_import',
      'write:correctable:internal',
      'Importiere Bestellungen (purchase orders from a CSV): one row per order line, grouped into orders by the bestellung/order column; columns lieferant/supplier, artikel/item or text/description, menge/qty, optional preis/price, währung/currency, mwst-code/tax_code, einkaufseinheit/purchase_unit with inhalt/purchase_factor, offerte/offer with offerte vom/offer_date (the supplier\'s paper that names this price, by paper in priceStatement of po_upsert; without them nobody stated it. While purchasing.learn_supplier_price is on_send, one without the other refuses the row; while it is off such a row goes in without a word, and an offer named in full that does not read is said in warnings, offer_not_kept). A file an agent brings names the currency of an order with an offer. mapping renames source columns ({"Lieferantenname":"supplier"}). mode preview (default) checks every order and writes nothing. mode apply needs purchasing.po_import = on (else po_import_off), refuses the whole file when any order is refused (import_has_errors or import_order_refused, zero rows), and creates DRAFT orders through po_upsert, so every PO rule holds. Idempotent by content: a file applied before adds nothing. A draft posts nothing; a wrong one is cancelled with po_cancel.',
      ctxSchema({ csv: STR, mode: STR, mapping: OBJ, actor: STR, idempotencyKey: STR }, ['csv']),
      (ctx, input) => poImport(ctx, as(input)),
    ),
  ];
}
