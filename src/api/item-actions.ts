/**
 * D00's NEW verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `permissionActions` precedent), so several agents appending to the append-only registry at once
 * collide over a line rather than a block.
 *
 * D00 EXTENDS A09: the item CRUD stays on `create_item` / `update_item` / `archive_item` /
 * `unarchive_item` (they gain the master-data fields through the `additionalProperties: true`
 * boundary, validated in the engine). This module owns only what A09 did not have: `delete_item`
 * (hard-delete with a reference census), the category tree (`item_categories_*`), the price lists
 * (`price_lists_*`), and the agent-primary resolver `price_resolve`.
 *
 * As with `fx-actions.ts` and `permission-actions.ts`, the helpers arrive as a parameter rather than
 * an import, so the module graph stays acyclic: `registry.ts` imports this file and this file must not
 * import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  deleteItem,
  upsertItemCategory,
  deleteItemCategory,
  listItemCategories,
  upsertPriceList,
  setPriceListPrice,
  unsetPriceListPrice,
  deletePriceList,
  listPriceLists,
  getPriceList,
  resolvePrice,
  itemSalesSummary,
  setItemComponents,
  itemsBulkUpdate,
  itemsUpsert,
  itemsImportPreview,
  itemsImportCommit,
} from '../core/sales/index.js';
import type { ActionKind } from './actionKind.js';

export interface ItemActionHelpers {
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
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The D00 verbs, in append order. */
export function itemActions(h: ItemActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  return [
    ctxAction(
      'delete_item',
      'write:final:erase',
      'Hard-delete an item that is referenced nowhere (no document line, price-list row, variant, or stock movement). A referenced item is refused with item_referenced and its reference kinds; archive it instead so posted history stays resolvable.',
      ctxSchema({ itemId: STR, idempotencyKey: STR }, ['itemId']),
      (ctx, input) => deleteItem(ctx, as(input)),
    ),
    ctxAction(
      'item_categories_upsert',
      'write:reversible:internal',
      'Create or edit an item category (two-level tree: the parent of a child must itself be a root). Pass categoryId to edit, omit it to create.',
      ctxSchema({ categoryId: STR, name: STR, parentId: STR, sort: INT, idempotencyKey: STR }),
      (ctx, input) => upsertItemCategory(ctx, as(input)),
    ),
    ctxAction(
      'item_categories_delete',
      'write:final:erase',
      'Delete an item category. Refused (category_in_use) while any item or child category still points at it; reassign or empty it first.',
      ctxSchema({ categoryId: STR, idempotencyKey: STR }, ['categoryId']),
      (ctx, input) => deleteItemCategory(ctx, as(input)),
    ),
    ctxAction(
      'item_categories_list',
      'read',
      'List the item categories in the workspace, ordered by sort then name.',
      ctxSchema(),
      (ctx) => listItemCategories(ctx),
    ),
    ctxAction(
      'price_lists_upsert',
      'write:reversible:internal',
      'Create or edit a price list, scoped to exactly one contact OR one segment (scope_ambiguous otherwise). One scope holds at most one list: a second list for a contact or segment that already has one is refused with scope_taken naming the existing list, so no price is ever resolved by insertion order. Pass priceListId to edit, omit it to create.',
      ctxSchema({ priceListId: STR, name: STR, contactId: STR, segment: STR, idempotencyKey: STR }),
      (ctx, input) => upsertPriceList(ctx, as(input)),
    ),
    ctxAction(
      'price_lists_set_price',
      'write:reversible:internal',
      'Set a list price for an item from a validFrom date (ISO YYYY-MM-DD; anything else is refused with invalid_input, never coerced). Price history is append-only: this adds a row rather than editing a past one, so a resolve at any date reads a stored integer Rappen amount.',
      ctxSchema({ priceListId: STR, itemId: STR, priceMinor: INT, currency: STR, validFrom: STR, idempotencyKey: STR }, [
        'priceListId',
        'itemId',
        'priceMinor',
        'validFrom',
      ]),
      (ctx, input) => setPriceListPrice(ctx, as(input)),
    ),
    ctxAction(
      'price_lists_list',
      'read',
      'List the workspace price lists with their scope (contact or segment).',
      ctxSchema(),
      (ctx) => listPriceLists(ctx),
    ),
    ctxAction(
      'price_lists_get',
      'read',
      'Read one price list and its price rows (the validFrom history per item).',
      ctxSchema({ priceListId: STR }, ['priceListId']),
      (ctx, input) => getPriceList(ctx, as(input)),
    ),
    ctxAction(
      'price_resolve',
      'read',
      'Resolve the effective price of an item for a contact at a date: precedence contact then segment then base (the item base sales price), the latest validFrom that is in force winning within a scope. `at` is an ISO YYYY-MM-DD day, taken as written, or a full ISO instant with an offset (Z or +hh:mm), cut to its day on the calendar of the book (time.zone setting); it defaults to today on that calendar. An instant without an offset is refused with invalid_input (reason instant_without_offset), and any other format is refused with invalid_input rather than compared, because a date that does not sort silently resolves the wrong price. Returns priceMinor, currency, and the source.',
      ctxSchema({ itemId: STR, contactId: STR, at: STR }, ['itemId']),
      (ctx, input) => resolvePrice(ctx, as(input)),
    ),
    // Appended after `price_resolve` rather than filed beside `price_lists_set_price`, because
    // `ACTIONS` is append-only: inserting mid-array reorders every verb below it in a file three
    // capability branches are editing at once.
    ctxAction(
      'price_lists_unset_price',
      'write:final:erase',
      'Remove an item price from a list: pass validFrom to retract exactly that dated row, omit it to remove the item from the list entirely. Removing the item entirely is what makes price_resolve fall through to the next scope and what lets delete_item stop counting the list as a reference. Answers how many rows it took away, so a replay reports the same count and a repeat reports none.',
      ctxSchema({ priceListId: STR, itemId: STR, validFrom: STR, idempotencyKey: STR }, ['priceListId', 'itemId']),
      (ctx, input) => unsetPriceListPrice(ctx, as(input)),
    ),
    ctxAction(
      'price_lists_delete',
      'write:final:erase',
      'Delete a price list together with its price rows. A price row has no reader apart from its list and a document line already snapshots the price it resolved, so the cascade removes nothing any issued document depends on. Refused with price_list_referenced if anything still points at the list.',
      ctxSchema({ priceListId: STR, idempotencyKey: STR }, ['priceListId']),
      (ctx, input) => deletePriceList(ctx, as(input)),
    ),
    // D00 US-D00.9 (Artikel U1): the item page's "Zahlen" and the list's figure columns.
    ctxAction(
      'item_sales_summary',
      'read',
      'Turnover, quantity and margin per item (D00 US-D00.9), a pure read over the lines of issued invoices and credit notes (draft and cancelled documents never count; a credit note subtracts). period: business_year (default, the fiscal year asOf falls in), last_12_months or all; asOf is an ISO day, default today; itemId narrows to one item (not_found otherwise). Returns { period: {kind, from, to}, items: [{itemId, quantityMilli, lines, byCurrency: [{currency, netMinor, costedNetMinor, costMinor, marginMinor, marginBp, uncostedLines}]}], lineCostTracked }. Amounts are net integer Rappen per document currency, never converted. An item never invoiced in the period is ABSENT, not zero. The margin uses the cost snapshot on each line, never the item\'s current cost: a line without one counts in the turnover and is named in uncostedLines, and a margin over no costed line is null. A24: needs read_master_data AND read_sales; cost and margin need read_books too (until read_item_costs exists), otherwise they are null and costsVisible is false.',
      ctxSchema({ itemId: STR, period: STR, asOf: STR }),
      (ctx, input) => itemSalesSummary(ctx, as(input)),
    ),
    // D00 S4a (US-D00.18): sets on quotes and invoices, without stock.
    ctxAction(
      'item_components_set',
      'write:reversible:internal',
      'Make an item a SET (Paket): replace its whole component list, components [{ itemId, quantityMilli }] (quantityMilli an integer above 0, 1000 = one unit; each component once; [] makes it an ordinary item again). A set is one line at its own price on quotes and invoices, its revenue on its own account and its VAT code its own; it moves no stock (S4a), so a sales order refuses it (set_not_deliverable). Refused: not_found (the item or a component), set_cycle (the set itself), set_nested (a component that is a set, or the item is another set\'s component), set_not_stockable (the item tracks stock or has stock history), set_in_use (an unissued document, an open order or a live recurring template uses the set), invalid_quantity. While VAT-registered the MWSTG Art. 19 test runs at today with the set\'s code: each component counts at its base price times quantity under its own code; one treatment (an output rate class, zero or exempt) must reach 70 % and the set\'s code must carry it, else set_mixed_vat or set_vat_not_predominant; also set_exempt_component (an exempt part in a taxable-led set), set_component_untaxed, set_component_wrong_direction, set_component_currency, set_export_service (EXPORT0 on a service), set_zero_total, set_saldo_unchecked (Saldosteuersatz method). The same test runs again at every invoice issue and records its basis on the line (never shown to the customer). dryRun: true writes nothing and answers check { ok, basis | error, detail } instead of refusing; with it components may be omitted (the stored list), and taxCode and supplyDate judge a line\'s code at the line\'s date. Answers { itemId, components, isSet, check, dryRun, changed }. Idempotent on idempotencyKey.',
      ctxSchema(
        {
          itemId: STR,
          components: {
            type: 'array',
            items: { type: 'object', properties: { itemId: STR, quantityMilli: INT }, required: ['itemId', 'quantityMilli'] },
          },
          dryRun: BOOL,
          taxCode: STR,
          supplyDate: STR,
          idempotencyKey: STR,
        },
        ['itemId'],
      ),
      (ctx, input) => setItemComponents(ctx, as(input)),
    ),
    // D00 S5a (US-D00.23 without the reprice): one audited bulk act over a selection, with a way back.
    ctxAction(
      'items_bulk_update',
      'write:reversible:internal',
      'Change many items in one audited act (D00 S5a). Pass itemIds (at most the setting items.bulk.max, default 1000; more is bulk_too_large) and exactly one of: set (only defaultTaxCode, revenueAccountId and categoryId; any other key is field_not_bulk; null clears; each value meets the single write\'s checks: a sales code must be an active output, zero-rated or exempt code, else tax_code_wrong_direction or tax_code_inactive, an archived revenue account is account_archived), archive: true (the same selection archived; its way back is unarchive_item), or revertOf: an act id (restores the before values of that act; an item changed since is stale_selection; items whose before value is refused today are listed as revert_value_invalid and the rest revert only with confirmPartial: true, which only a person may pass). dryRun: true writes nothing and answers digest, the changes field by field, the unchanged items and the counts of open lines that keep their snapshotted code (only the revenue account moves at issue). The commit needs that digest (stale_selection when the items moved) and writes one item_bulk_act row, answered as actId; applied whole in one transaction. Prices, currency, cost, kind, stock tracking and unit are never bulk-set. Governed by the catalog dial (D00 S6): an agent\'s commit is drafted at ask, its dry run stays free; a governed seat that bypasses the seam is refused catalog_needs_approval unless catalog is auto. Needs manage_master_data.',
      ctxSchema({
        itemIds: { type: 'array', items: STR },
        set: { type: 'object', properties: { defaultTaxCode: STR, revenueAccountId: STR, categoryId: STR } },
        archive: h.BOOL,
        revertOf: STR,
        confirmPartial: h.BOOL,
        dryRun: h.BOOL,
        digest: STR,
        reason: STR,
        idempotencyKey: STR,
      }),
      (ctx, input) => itemsBulkUpdate(ctx, as(input)),
    ),
    // D00 S6 (US-D00.29): many items in one call by Artikelnummer, one result per row.
    ctxAction(
      'items_upsert',
      'write:reversible:internal',
      'Create or update many items in one call by Artikelnummer (D00 S6). items: [{ sku (required, non-empty and already trimmed, else invalid_input), and only the fields to change: name, defaultUnitPriceMinor (integer Rappen), currency, defaultTaxCode, revenueAccountId, unit, kind, categoryId, costPriceMinor, trackStock, reorderPointQty, description, note, status }]. A row matches the item with that Artikelnummer, else creates one (a new item needs name and defaultUnitPriceMinor); an omitted field keeps its value. An archived match is refused item_archived; two rows with one SKU are both refused duplicate_sku_in_batch. Every row meets the single write\'s checks; a row\'s refusal never stops the others, and with atomic: true any refusal stops all (rows_refused, nothing written). A created item without a VAT code carries the warning tax_code_missing. Answers results (one per row, in order: ok, itemId, created, error), the counts and actId: one item_bulk_act row whose way back is items_bulk_update revertOf plus archive_item for the created ids. Governed by the catalog dial: an agent\'s call is drafted at ask. Replay under the same idempotencyKey answers the same results. Needs manage_master_data.',
      ctxSchema({ items: { type: 'array', items: { type: 'object' } }, atomic: h.BOOL, idempotencyKey: STR }, ['items']),
      (ctx, input) => itemsUpsert(ctx, as(input)),
    ),
    // D00 S6 (US-D00.24): the catalog import, preview then commit.
    ctxAction(
      'items_import_preview',
      'write:reversible:internal',
      'Read a catalog file and classify every row (D00 S6): csv (the text) or contentBase64 (an XLSX or CSV file). Headers: Artikelnummer, Bezeichnung, Verkaufspreis (a decimal amount, "1\'480.00"; more than two decimals is price_precision), Währung, MWST-Code, Ertragskonto (the account number), Kategorie (the name), Einheit, Art, Beschreibung. A blank cell keeps the stored value (setting items.import.blank_cell), #leer clears (never the price: no_price). Matching by Artikelnummer (setting items.import.match: sku or sku_then_name); an archived match is item_archived; an unknown category refuses or is created at commit (items.import.unknown_category). Stores the classification for items.import.preview_hours and answers previewId, expiresAt, counts {new, changed, unchanged, refused}, rows (changed field by field, refused with the reason) and correctionCsv (the refused rows, the reason in the first column). Changes no item. Needs manage_master_data.',
      ctxSchema({ csv: STR, contentBase64: STR, idempotencyKey: STR }),
      (ctx, input) => itemsImportPreview(ctx, as(input)),
    ),
    ctxAction(
      'items_import_commit',
      'write:reversible:internal',
      'Apply a stored import preview by item id (D00 S6): the new and changed rows are written through the single-write checks as one item_bulk_act row (kind import), the refused rows stay refused. A matched item that changed after the preview, or a create whose Artikelnummer appeared after it, is refused stale_preview for that row. A foreign or unknown previewId is not_found, an expired one preview_expired, a committed one preview_committed. Answers results per row, the counts and actId; the way back is items_bulk_update revertOf plus archive_item for the created ids. Governed by the catalog dial: an agent\'s call is drafted at ask. Needs manage_master_data.',
      ctxSchema({ previewId: STR, reason: STR, idempotencyKey: STR }, ['previewId']),
      (ctx, input) => itemsImportCommit(ctx, as(input)),
    ),
  ];
}
