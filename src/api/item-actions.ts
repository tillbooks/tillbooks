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

import { lineFieldRefusal } from './input-boundary.js';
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
  chargedPriceAnswer,
  explainPrice,
  listPriceRules,
  priceSheet,
  draftPriceRule,
  dropPriceRule,
  getPriceRule,
  itemSalesSummary,
  setItemComponents,
  itemsBulkUpdate,
  itemsUpsert,
  itemsImportPreview,
  itemsImportCommit,
} from '../core/sales/index.js';
import { itemHistory } from '../core/sales/itemHistory.js';
import { itemHistoryRestore, prevalidateItemHistoryRestore } from '../core/sales/itemHistoryRestore.js';
import type { ActionKind } from './actionKind.js';
import { documentItemChanges, applyDocumentItemChanges } from '../core/sales/draftHint.js';
import { setPriceListGroupPrice, decidePriceChange } from '../core/sales/priceLists.js';
import { itemUnitMoves } from '../core/sales/itemUnitMoves.js';
import { itemUnitSet, itemUnitList, unitMoved, unitConversionSet, unitConversionList } from '../core/sales/itemUnits.js';
import { itemAnswer, itemQuestions } from '../core/agent/itemAnswer.js';
import { itemSiteSet, itemSiteExpectedProblem, itemSiteList, itemResolve } from '../core/sales/itemSite.js';
import { itemCopyToSites, itemCopyExpectedProblem } from '../core/sales/itemCopy.js';
import { setComponentsExpectedProblem } from '../core/sales/itemComponents.js';
import { keySpent } from '../core/sales/itemExpected.js';
import { ITEM_COMPONENTS_EXPECTED, ITEM_SITE_EXPECTED, ITEM_UPSERT_ROWS, UNIT_EXPECTED } from './nested-schemas.js';
import { listItemNumberRanges } from '../core/sales/itemNumbers.js';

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
  /** D158: attach the verb's pure pre-draft validation (`ActionDef.prevalidate`). */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The D00 verbs, in append order. */
export function itemActions(h: ItemActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL } = h;
  const RULE_AXES = { type: 'array', items: { type: 'object', properties: { axis: STR, value: STR }, required: ['axis', 'value'] } };

  const ITEM_CHANGES_APPLY = ctxSchema({ documentId: STR, version: STR, lineIds: { type: 'array', items: STR }, positions: { type: 'array', items: INT }, restamp: { type: 'array', items: INT }, idempotencyKey: STR }, ['documentId', 'version', 'idempotencyKey']);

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
      'Create or edit a price list, scoped to exactly one contact OR one segment OR (D00 G1, items.price.site_scope on) one warehouseId (scope_ambiguous otherwise; setting_off for a warehouse while the setting is off; warehouse_unknown). One scope holds at most one list: a second list for a contact, segment or warehouse that already has one is refused with scope_taken naming the existing list, so no price is ever resolved by insertion order. Pass priceListId to edit, omit it to create.',
      ctxSchema({ priceListId: STR, name: STR, contactId: STR, segment: STR, warehouseId: STR, idempotencyKey: STR }),
      (ctx, input) => upsertPriceList(ctx, as(input)),
    ),
    ctxAction(
      'price_lists_set_price',
      'write:reversible:internal',
      'Set a list price for an item from a validFrom date (ISO YYYY-MM-DD; anything else is refused with invalid_input, never coerced). Price history is append-only: this adds a row rather than editing a past one, so a resolve at any date reads a stored integer Rappen amount. D00 G1 (US-D00.48): validTo ends the row (after it the resolver falls through to the next level, never to an older row of the same unit as written; a row that names the main unit and one that names no unit each end only their own kind; validity_invalid when before validFrom); unit prices the row per a unit of the item (items.units on); minQtyMilli makes it a quantity break (thousandths of the row unit). A row that would cover a day another row of the same list, item, unit and break covers is refused price_rows_overlap. Under items.price.approval = by_other the row is pending (status) and invisible to the resolver until another person accepts it with price_change_decide.',
      ctxSchema({ priceListId: STR, itemId: STR, priceMinor: INT, currency: STR, validFrom: STR, validTo: STR, unit: STR, minQtyMilli: INT, idempotencyKey: STR }, [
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
      'List the workspace price lists with their scope (contact or segment). segmentEffects: true adds segmentEffects.changes: every customer and item whose price at the day `at` (default today on the book calendar) or from a later day (a list starts or has ended, the customer own list included) differs because of a segment list, with before (the price without segment lists) and after (the price in force, its list, its segment and the lists that competed), per unit and quantity break; archived: true marks an archived customer. limit (default 200, at most 1000) and offset page over customer and item pairs; nextOffset is null on the last page. Reads only.',
      ctxSchema({ segmentEffects: BOOL, at: STR, limit: INT, offset: INT }),
      (ctx, input) => listPriceLists(ctx, as(input)),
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
      'Resolve the effective price of an item for a contact at a date: precedence contact then segment then base (the item base sales price), the latest validFrom that is in force winning within a scope. A customer in several segments with a price list is priced by the setting items.price.segment_order (contact_order: the first of the segments on the contact; lowest_price), and the answer names the segment that won, segmentRule and competing (the lists that lost, with their price). `at` is an ISO YYYY-MM-DD day, taken as written, or a full ISO instant with an offset (Z or +hh:mm), cut to its day on the calendar of the book (time.zone setting); it defaults to today on that calendar. An instant without an offset is refused with invalid_input (reason instant_without_offset), and any other format is refused with invalid_input rather than compared, because a date that does not sort silently resolves the wrong price. Returns priceMinor, currency, and the source. D00 G1 (US-D00.48): unit (a unit of the item) and quantityMilli price a line in that unit and quantity (a price row in the unit and the highest break the quantity reaches, else the stock-unit price converted exactly; unit_conversion_inexact when it is not a whole Rappen); warehouseId reads a warehouse list after the contact (source site, items.price.site_scope on); forCredit takes the item credit price under items.price.credit = own (source credit). A list row past its validTo, a pending or a rejected row is never answered. With any of these the answer adds priceRowId (and viaGroup for a price-group row).',
      ctxSchema({ itemId: STR, contactId: STR, at: STR, unit: STR, quantityMilli: INT, warehouseId: STR, forCredit: BOOL }, ['itemId']),
      (ctx, input) => chargedPriceAnswer(ctx, as(input)),
    ),
    // Appended after `price_resolve` rather than filed beside `price_lists_set_price`, because
    // `ACTIONS` is append-only: inserting mid-array reorders every verb below it in a file three
    // capability branches are editing at once.
    ctxAction(
      'price_lists_unset_price',
      'write:final:erase',
      'Remove an item price from a list: pass validFrom to retract exactly that dated row, omit it to remove the item from the list entirely. Removing the item entirely is what makes price_resolve fall through to the next scope and what lets delete_item stop counting the list as a reference. Answers how many rows it took away, so a replay reports the same count and a repeat reports none. D00 G1: priceGroup instead of itemId removes group rows (price_lists_set_group_price). Under items.price.approval = by_other an accepted row is not removed but gets a close request (closeRequested; it keeps pricing until another person accepts it with price_change_decide), a waiting row is withdrawn only by the person who entered it (price_change_not_yours).',
      ctxSchema({ priceListId: STR, itemId: STR, priceGroup: STR, validFrom: STR, idempotencyKey: STR }, ['priceListId']),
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
      'Turnover, quantity and margin per item (D00 US-D00.9), a pure read over the lines of issued invoices and credit notes (draft and cancelled documents never count; a credit note subtracts: one of a quantity takes goods and their cost back, one of an amount lowers turnover and margin only). period: business_year (default, the fiscal year asOf falls in), last_12_months or all; asOf is an ISO day, default today; itemId narrows to one item (not_found otherwise). Returns { period: {kind, from, to}, items: [{itemId, quantityMilli, lines, byCurrency: [{currency, netMinor, costedNetMinor, costMinor, marginMinor, marginBp, uncostedLines}]}], lineCostTracked }. quantityMilli is in the stock unit of the item. Turnover is in integer Rappen per document currency, never converted; the cost of a line in another currency is put into it at the rate the document was posted with, and without one the line is in uncostedLines. An item never invoiced in the period is ABSENT, not zero. The margin uses the cost snapshot on each line, never the item\'s current cost: a line without one counts in the turnover and is named in uncostedLines, and a margin over no costed line is null. marginBp is null too where the costed turnover is zero or below (more credited than sold); marginMinor still stands. A24: needs read_master_data AND read_sales; cost and margin need read_books too (until read_item_costs exists), otherwise they are null and costsVisible is false.',
      ctxSchema({ itemId: STR, period: STR, asOf: STR }),
      (ctx, input) => itemSalesSummary(ctx, as(input)),
    ),
    // D00 S4a (US-D00.18): sets on quotes and invoices, without stock.
    withPrevalidate(ctxAction(
      'item_components_set',
      'write:reversible:internal',
      'Make an item a SET (Paket): replace its whole component list, components [{ itemId, quantityMilli }] (quantityMilli an integer above 0, 1000 = one unit; each component once; [] makes it an ordinary item again). A set is one line at its own price on quotes and invoices, its revenue on its own account and its VAT code its own; it moves no stock (S4a), so a sales order refuses it (set_not_deliverable). Refused: not_found (the item or a component), set_cycle (the set itself), set_nested (a component that is a set, or the item is another set\'s component), set_not_stockable (the item tracks stock or has stock history), set_in_use (an unissued document, an open order or a live recurring template uses the set), invalid_quantity. While VAT-registered the MWSTG Art. 19 test runs at today with the set\'s code: each component counts at its base price per stock unit times quantity under its own code (a price stated for another unit, items.units on, is converted exactly); one treatment (an output rate class, zero or exempt) must reach 70 % and the set\'s code must carry it, else set_mixed_vat or set_vat_not_predominant; also set_exempt_component (an exempt part in a taxable-led set), set_component_untaxed, set_component_wrong_direction, set_component_currency, set_component_price_unit (the price is for a unit without a factor to the stock unit), set_export_service (EXPORT0 on a service), set_zero_total, set_saldo_unchecked (Saldosteuersatz method). The same test runs again at every invoice issue and records its basis on the line (never shown to the customer). dryRun: true writes nothing and answers check { ok, basis | error, detail } instead of refusing; with it components may be omitted (the stored list), and taxCode and supplyDate judge a line\'s code at the line\'s date. expected (optional) is the whole list you saw, as get_item answers it in components ([] for none): when another list stands now, and not the one this call sets, it is refused value_changed with changed [{ field, expected, now }] and nothing is written. Answers { itemId, components, isSet, check, dryRun, changed }. Idempotent on idempotencyKey.',
      ctxSchema(
        {
          itemId: STR,
          components: {
            type: 'array',
            items: { type: 'object', properties: { itemId: STR, quantityMilli: INT }, required: ['itemId', 'quantityMilli'] },
          },
          expected: ITEM_COMPONENTS_EXPECTED,
          dryRun: BOOL,
          taxCode: STR,
          supplyDate: STR,
          idempotencyKey: STR,
        },
        ['itemId'],
      ),
      (ctx, input) => setItemComponents(ctx, as(input)),
    ), (ctx, input) => (keySpent(ctx, 'item_components_set', input.idempotencyKey) ? undefined : setComponentsExpectedProblem(ctx, as(input)) ?? undefined)),
    // D00 S5a (US-D00.23 without the reprice): one audited bulk act over a selection, with a way back.
    ctxAction(
      'items_bulk_update',
      'write:reversible:internal',
      'Change many items in one audited act (D00 S5a). Pass itemIds (at most the setting items.bulk.max, default 1000; more is bulk_too_large) and exactly one of: set (only defaultTaxCode, revenueAccountId, categoryId, expenseAccountId and purchaseTaxCode; any other key is field_not_bulk; null clears; each value meets the single write\'s checks: a sales code must be an active output, zero-rated or exempt code, else tax_code_wrong_direction or tax_code_inactive, an archived revenue account is account_archived; a purchase line\'s expense account and input VAT code are held to the checks of create_item, and an account the stock valuation books to refuses the whole act when the selection holds a stock item, purchase_account_is_inventory with itemIds), archive: true (the same selection archived; its way back is unarchive_item), or revertOf: an act id (restores the before values of that act; an item changed since is stale_selection; items whose before value is refused today are listed as revert_value_invalid and the rest revert only with confirmPartial: true, which only a person may pass). dryRun: true writes nothing and answers digest, the changes field by field, the unchanged items and the counts of open lines that keep their snapshotted code (only the revenue account moves at issue). The commit needs that digest (stale_selection when the items moved) and writes one item_bulk_act row, answered as actId; applied whole in one transaction. Prices, currency, cost, kind, stock tracking and unit are never bulk-set. Governed by the catalog dial (D00 S6): an agent\'s commit is drafted at ask, its dry run stays free; a governed seat that bypasses the seam is refused catalog_needs_approval unless catalog is auto. Needs manage_master_data.',
      ctxSchema({
        itemIds: { type: 'array', items: STR },
        set: { type: 'object', properties: { defaultTaxCode: STR, revenueAccountId: STR, categoryId: STR, expenseAccountId: { type: ['string', 'null'] }, purchaseTaxCode: { type: ['string', 'null'] } } },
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
      'Create or update many items in one call by Artikelnummer (D00 S6). items: [{ sku (required, non-empty and already trimmed, else invalid_input), and only the fields to change: name, defaultUnitPriceMinor (integer Rappen), currency, defaultTaxCode, revenueAccountId, unit, kind, categoryId, costPriceMinor, trackStock, reorderPointQty, description, note, status, expenseAccountId, purchaseTaxCode }]. A row matches the item with that Artikelnummer, else creates one (a new item needs name and defaultUnitPriceMinor); an omitted field keeps its value. An archived match is refused item_archived; two rows with one SKU are both refused duplicate_sku_in_batch. Every row meets the single write\'s checks; a row\'s refusal never stops the others, and with atomic: true any refusal stops all (rows_refused, nothing written). A created item without a VAT code carries the warning tax_code_missing. Answers results (one per row, in order: ok, itemId, created, error), the counts and actId: one item_bulk_act row whose way back is items_bulk_update revertOf plus archive_item for the created ids. Governed by the catalog dial: an agent\'s call is drafted at ask. Replay under the same idempotencyKey answers the same results. Needs manage_master_data.',
      ctxSchema({ items: ITEM_UPSERT_ROWS, atomic: h.BOOL, idempotencyKey: STR }, ['items']),
      (ctx, input) => itemsUpsert(ctx, as(input)),
    ),
    // D00 S6 (US-D00.24): the catalog import, preview then commit.
    ctxAction(
      'items_import_preview',
      'write:reversible:internal',
      'Read a catalog file and classify every row (D00 S6): csv (the text) or contentBase64 (an XLSX or CSV file). Headers: Artikelnummer, Bezeichnung, Verkaufspreis (a decimal amount, "1\'480.00"; more than two decimals is price_precision), Währung, MWST-Code, Ertragskonto (the account number), Kategorie (the name), Einheit, Art, Beschreibung, Aufwandkonto (the account number), MWST-Code Einkauf (the input VAT code). A blank cell keeps the stored value (setting items.import.blank_cell), #leer clears (never the price: no_price). Matching by Artikelnummer (setting items.import.match: sku or sku_then_name); an archived match is item_archived; an unknown category refuses or is created at commit (items.import.unknown_category). Stores the classification for items.import.preview_hours and answers previewId, expiresAt, counts {new, changed, unchanged, refused}, rows (changed field by field, refused with the reason) and correctionCsv (the refused rows, the reason in the first column). Changes no item. Needs manage_master_data.',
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
    // D00 US-D00.54 (G0, D289): «Stammdaten geändert» on an open draft, read and take.
    ctxAction(
      'document_item_changes',
      'read',
      'Lies, was sich an den Artikeln eines Entwurfs geändert hat (D00 US-D00.54): per line and per field (unitPriceMinor, taxCode, accountId) the value the line was FILLED with (from) and the item value now (to). A field the person typed is never listed: a hint exists only while the line still holds its filled value. blocked names item_archived or item_draft when the item can no longer be taken, or unit_factor_changed when the item now prices the unit of the line for another factor than the line is stamped with (G1: the line keeps its stamp; the change then carries restamp, the live factor and its price, which document_item_changes_apply takes only when asked). Answers documentId, draftVersion (the version of the draft, as get_document answers it), version (that of the draft with a mark of the changes shown; pass it to document_item_changes_apply), mode (the setting masterdata.drafts: off, hint or refresh), apply (auto under refresh, else manual) and changes (each names its line by lineId and position); an issued document and the mode off answer no changes. Posts nothing.',
      ctxSchema({ documentId: STR }, ['documentId']),
      (ctx, input) => documentItemChanges(ctx, as(input)),
    ),
    ctxAction(
      'document_item_changes_apply',
      'write:reversible:internal',
      'Nimm die Artikeländerungen in einen Entwurf auf (D00 US-D00.54): version from document_item_changes (a draft, or an item value the read showed, that moved since is refused draft_changed: refetch and retry; only the values the read showed are written), lineIds to take only those lines (default all; positions names them by place instead, and both must name the same lines: invalid_input; an id that is no line of the draft is line_id_unknown; a field this verb does not have is unknown_field), restamp to re-stamp named lines blocked unit_factor_changed (G1: the line takes the live factor of its unit and the price for it in one write, audited; any other line is refused invalid_input). Writes the new unit price (and line total) or VAT code into each listed line and its filled stamp, and marks an account change as seen (the account is read at issue); a typed value is never written. Refused: not_found, illegal_transition (not a draft), setting_off (masterdata.drafts is off), item_archived or item_draft (a picked line whose item can no longer be taken). Answers documentId, applied (per change: lineId, position, field, from, to), restamped (per re-stamped line: lineId, position, unit, unitNum, unitDen, from, to) the new version and draftVersion; match a line by lineId, never by position. Recomputes the draft totals, posts nothing; the line ids stay. Idempotent on idempotencyKey: a replay answers the first result.',
      ITEM_CHANGES_APPLY,
      (ctx, input) => lineFieldRefusal('document_item_changes_apply', ITEM_CHANGES_APPLY, input) ?? applyDocumentItemChanges(ctx, as(input)),
    ),
    // D00 G1 (US-D00.37, .48; D289): units per item, a price group's rows, the second-person price check.
    withPrevalidate(ctxAction(
      'item_unit_set',
      'write:reversible:internal',
      'Lege eine Einheit eines Artikels an, ändere oder entferne sie (D00 US-D00.37, items.units on, else setting_off): unit (a name of at most 20 letters, digits, dots, dashes and single spaces, not the stock unit), num and den (one unit is num/den stock units: a box of 12 is num 12, den 1; stored reduced), gtin optional. remove: true removes it (unit_in_use while a price row, a stamped line or an item pointer uses it: uses names each kind, counts how many price rows, documents, orders, agreements, Serien or requests of that kind; without the right to read sales only the price rows are counted). validFrom (a day): the factor holds from that day on, earlier days keep the old one; a second call for the same day replaces that change, remove with validFrom takes it away. A line reads the factor of the same day as its price (its supply date, else the day of the document). correct: true replaces the factor in force today where it stands, its day stays. Without either the setting items.unit_change_from decides (correct or today), and once the unit has a dated change the call is refused unit_change_day_required. movedFrom (with validFrom): the change planned for the day movedFrom holds from validFrom instead, in one write, with its size unless num names another; a day that has a change already is refused. expected: what you saw, judged when the write runs. { version } (from item_unit_list, or unit.version of your last answer) means the whole unit, its sizes, their days and reasons, and its gtin; null means the item did not have the unit; { num, den } alone means the size of that day. When it stands otherwise by then the call is refused value_changed with changed [{ field: size or unit, expected, now }] and nothing is written: read now, then decide again. Name the version whenever you change, move or remove what somebody else may have entered. A call that finds all it asks for goes through: stored is false when nothing was written. A gtin has no day. A new unit takes no validFrom. A factor change on a used unit needs a reason (reason_required); lines already filled keep their stamped factor. A changed factor answers change (how: started, corrected, moved or removed; validFrom, from, to), follows (the price rows and pointers that take the new factor) and keeps (lines and Serien filled with the old one). Refused: not_found, unit_factor_invalid (no stock unit, the stock unit itself, a zero or negative factor), invalid_input. Posts nothing. Idempotent on idempotencyKey: a replay answers the first result.',
      ctxSchema({ itemId: STR, unit: STR, num: INT, den: INT, gtin: { type: ['string', 'null'] }, remove: BOOL, validFrom: { type: ['string', 'null'] }, movedFrom: { type: ['string', 'null'] }, correct: BOOL, expected: UNIT_EXPECTED, reason: STR, idempotencyKey: STR }, ['itemId', 'unit', 'idempotencyKey']),
      (ctx, input) => itemUnitSet(ctx, as(input)),
    ), (ctx, input) => (keySpent(ctx, 'item_unit_set', input.idempotencyKey) ? undefined : unitMoved(ctx, as(input)) ?? undefined)),
    ctxAction(
      'unit_conversion_set',
      'write:reversible:internal',
      'Lege eine eigene Umrechnung der Firma an, ändere oder entferne sie (D00 US-D00.37, row kopf-uom-site; items.units and items.units_by_company on, else setting_off): fromUnit and toUnit (names of units), num and den (one fromUnit is num/den toUnit: 1 crate = 6 bottles is fromUnit crate, toUnit bottle, num 6, den 1; stored reduced; the pair is one row whichever way it is named). An item without its own factor for a unit reads this table, before the shared standards (kg, g). Changing or removing a pair that exists needs a reason (reason_required): lines already filled keep their stamped factor, a price row in that unit converts with the new one. remove: true removes it. Refused: unit_factor_invalid (the same unit twice, a zero or negative factor), invalid_input. Posts nothing. Idempotent on idempotencyKey: a replay answers the first result.',
      ctxSchema({ fromUnit: STR, toUnit: STR, num: INT, den: INT, remove: BOOL, reason: STR, idempotencyKey: STR }, ['fromUnit', 'toUnit', 'idempotencyKey']),
      (ctx, input) => unitConversionSet(ctx, as(input)),
    ),
    ctxAction(
      'unit_conversion_list',
      'read',
      'Lies die eigenen Umrechnungen der Firma (D00 US-D00.37, row kopf-uom-site): conversions (fromUnit, toUnit, num, den, reason when changed), standards (the shared table, kg and g) and enabled (items.units and items.units_by_company both on). Posts nothing.',
      ctxSchema({}, []),
      (ctx) => unitConversionList(ctx),
    ),
    ctxAction(
      'item_unit_list',
      'read',
      'Lies die Einheiten eines Artikels (D00 US-D00.37): stockUnit (the item unit), units (unit, num, den, gtin: one unit is num/den stock units, on the day at, default today; a unit with a dated change also has validFrom, the day this factor holds from, null for the first one, first: the num and den before the first change, and changes: validFrom, num, den, reason), pointers (unitPurchase, unitSales, unitPrice, unitShip; null is the stock unit) and enabled (the setting items.units). Posts nothing.',
      ctxSchema({ itemId: STR, at: STR }, ['itemId']),
      (ctx, input) => itemUnitList(ctx, as(input)),
    ),
    ctxAction(
      'item_unit_moves',
      'read',
      'Lies, was sich bewegt, wenn eine Einheit eines Artikels ihre Grösse ändert (D00 US-D00.37, items.units on, else setting_off): day (default: the next day a unit of the item changes on; null in the answer when none is planned), or a size that is only tried (unit, num and den, with day; nothing is written). Answers days (every planned day from tomorrow on), units (unit, from, to), prices (one entry per payer with a price of their own, unit and range of quantity; source item, credit for returned goods, list or group; unit, also one of the company\'s own table; from and to: what an invoice line in that unit is charged on the evening before and on the day, each with priceMinor, currency, by whose price it is, listName of its list, and stated, the price as it is stored and its unit; priceMinor is null with error where such a line is refused, then currency is that of stated and by is null unless the refusal names a list, for one because it is no whole Rappen; quantityStepMilli where a line takes only multiples of that quantity; fromQtyMilli and belowQtyMilli where it holds only for some quantities; segments where customers in several segments are priced by another of their lists from that day on; workedOutFrom marks a figure no line is charged: a price per that unit said per stock unit), payersLeft (above 0: the item has so many lists that this many payers were not asked for; price_resolve answers for one of them), packs (the supplier packs of that name an order would take that day, with their own factor; follows false: the pack has another size than the unit from that day on), written (lines of open records that store another size than the unit has from that day on: orders, agreements, offers, drafts, Serien and purchase requests, with the num and den they were written with; it says what stands there, not what becomes of it: a Serie at the item\'s price of the day takes the size of the day, a purchase request saved again too; at most 50, writtenCount says how many; with written all: every line of an open record written in a further unit of the item, whatever size it stores, asked alone, so a day beside it is refused and day is null (writtenUnit: only the lines in that further unit, another name is refused; writtenKind orders or series: only those; both count before the list is cut, so writtenCount is of what was asked); withheld read_sales, where such lines could stand: you may not read sales, so only purchase requests are named; a purchase order counts in its own pack, see packs), sets (sets that cost the sum of their parts and take this price) and onHand in stock units, and asked (what of written, writtenUnit, writtenKind and a tried size you sent). Posts nothing.',
      ctxSchema({ itemId: STR, day: { type: ['string', 'null'] }, unit: STR, num: INT, den: INT, written: STR, writtenUnit: STR, writtenKind: STR }, ['itemId']),
      (ctx, input) => itemUnitMoves(ctx, as(input)),
    ),
    ctxAction(
      'price_lists_set_group_price',
      'write:reversible:internal',
      'Setze einen Preis für eine Preisgruppe in einer Preisliste (D00 US-D00.48): every item whose priceGroup (update_item) is this group takes it in this list, unless the list has a row of its own for the item. Exactly one of priceMinor (a fixed price), adjustMinor (an amount added to the item base price; negative lowers it) and adjustBp (a percent of the base in basis points, -1000 is 10 % off; the price per unit rounded once, half-up, to a whole Rappen; price_resolve answers it in adjustments). validFrom, validTo, unit and minQtyMilli as price_lists_set_price; price_rows_overlap, validity_invalid; pending under items.price.approval = by_other. Posts nothing. Idempotent on idempotencyKey.',
      ctxSchema({ priceListId: STR, priceGroup: STR, priceMinor: INT, adjustMinor: INT, adjustBp: INT, currency: STR, validFrom: STR, validTo: STR, unit: STR, minQtyMilli: INT, idempotencyKey: STR }, ['priceListId', 'priceGroup', 'validFrom', 'idempotencyKey']),
      (ctx, input) => setPriceListGroupPrice(ctx, as(input)),
    ),
    ctxAction(
      'price_change_decide',
      'write:reversible:internal',
      'Nimm einen wartenden Listenpreis an oder lehne ihn ab (D00 US-D00.48, items.price.approval): priceRowId (an item or group row of a price list whose status is pending), decision accept or reject. One guarded change: a row already decided is refused price_change_decided, so two accepts and a replay write one decision. While the setting is by_other the person who entered the row (or an agent seat of that person) is refused approval_by_submitter. Accepted, the row prices from its validFrom; until then the resolver keeps the old price. A row with a close request (price_lists_unset_price under the setting) is decided the same way: accept removes it (status closed), reject keeps it (status kept). Posts nothing. Idempotent on idempotencyKey.',
      ctxSchema({ priceRowId: STR, decision: { type: 'string', enum: ['accept', 'reject'] }, idempotencyKey: STR }, ['priceRowId', 'decision', 'idempotencyKey']),
      (ctx, input) => decidePriceChange(ctx, as(input)),
    ),
    // D00 slice G3 (US-D00.44, .45, .46; D289): the item per warehouse, behind items.site_records (off).
    withPrevalidate(ctxAction(
      'item_site_set',
      'write:reversible:internal',
      'Setze die Werte eines Artikels für ein Lager (D00 US-D00.44): itemId, warehouseId, and any of stockType (stocked, bought, made, transferred, not_kept; null = the item\'s), purchaseBlock (none, warn, refuse) with purchaseBlockReason, allowNegative (inherit, yes, no; read only while inventory.negative_by_site is on), and the planning fields of US-D00.45 (null clears one, the fallback then applies): preferredSupplierId (a vendor contact of this company, else supplier_wrong_company), reorderPointQty (0: never reorder here), minOrderQty, safetyStockQty (whole stock units; with one of these or a preferredSupplierId the warehouse gets its own line in reorder_list), leadTimeDays (days), defaultLocationId (the standard bin, a location of this warehouse, else location_wrong_warehouse; a new line of the item in this warehouse takes it). One row per item and warehouse: a second call updates it, never an error; an absent field is kept. A warehouse with stockType not_kept refuses a new stock movement and a new PO line for the item (item_not_kept_here); a delivery note or goods receipt of an earlier order books with a warning. Refused: setting_off (items.site_records is off), not_found, warehouse_archived (a new row for an inactive warehouse), item_not_stockable (a kept stock type for an item that tracks no stock), stock_type_in_use (the warehouse holds the item), value_changed. expected (optional) holds the values you saw in this warehouse, by the same field names (null for none, and for each while the warehouse has no row): one that holds another value now, and not the one this call writes, refuses the call value_changed with changed [{ field, expected, now }]; nothing is written. Posts nothing. Idempotent on idempotencyKey: a replay answers the first result. Governed by the catalog dial. Needs manage_master_data.',
      ctxSchema(
        {
          itemId: STR,
          warehouseId: STR,
          stockType: { type: ['string', 'null'] },
          purchaseBlock: { type: ['string', 'null'] },
          purchaseBlockReason: { type: ['string', 'null'] },
          allowNegative: { type: ['string', 'null'] },
          preferredSupplierId: { type: ['string', 'null'] },
          reorderPointQty: { type: ['integer', 'null'] },
          minOrderQty: { type: ['integer', 'null'] },
          safetyStockQty: { type: ['integer', 'null'] },
          leadTimeDays: { type: ['integer', 'null'] },
          defaultLocationId: { type: ['string', 'null'] },
          expected: ITEM_SITE_EXPECTED,
          idempotencyKey: STR,
        },
        ['itemId', 'warehouseId', 'idempotencyKey'],
      ),
      (ctx, input) => itemSiteSet(ctx, as(input)),
    ), (ctx, input) => (keySpent(ctx, 'item_site_set', input.idempotencyKey) ? undefined : itemSiteExpectedProblem(ctx, as(input)) ?? undefined)),
    // D00 slice G3 (US-D00.53, ort-copy): copy one warehouse's values into others, each through item_site_set's write.
    withPrevalidate(ctxAction(
      'item_copy_to_sites',
      'write:reversible:internal',
      'Kopiere die Lagerwerte eines Artikels in andere Lager (D00 US-D00.53, «Auf Standorte übertragen»): itemId, fromWarehouseId (the warehouse whose row is copied), warehouseIds (the targets in this company), optional groups (site, the default; head, prices and supplier_prices move values into another company), optional companyIds, dryRun. Every site field of the source row is copied except the standard bin (defaultLocationId); price rows and cost never copy. Each target is written through the same chokepoint as item_site_set and is applied whole or answered refused with its code (stock_type_in_use, item_not_stockable, warehouse_archived, not_found); a company target is refused group_read_denied (the group of companies is not built yet) and nothing is written in another workspace. Answers dryRun, applied and targets, one per target with outcome created, updated, unchanged or refused. dryRun answers the same plan and writes nothing. Refused whole: setting_off (items.site_records is off), not_found (the item, or no row in fromWarehouseId), invalid_input, value_changed. expected (optional) holds the source values you saw in fromWarehouseId, by the field names of item_site_set (null for none): when one of them holds another value now the whole copy is refused value_changed with changed [{ field, expected, now }] and no target is written; what stood in the targets is not compared. Posts nothing. Idempotent on idempotencyKey per target: a replay answers the first per-target result and writes nothing; a refused target is judged again. Governed by the catalog dial. Needs manage_master_data.',
      ctxSchema(
        {
          itemId: STR,
          fromWarehouseId: STR,
          warehouseIds: { type: 'array', items: STR },
          companyIds: { type: 'array', items: STR },
          groups: { type: 'array', items: STR },
          dryRun: BOOL,
          expected: ITEM_SITE_EXPECTED,
          idempotencyKey: STR,
        },
        ['itemId', 'idempotencyKey'],
      ),
      (ctx, input) => itemCopyToSites(ctx, as(input)),
    ), (ctx, input) => (keySpent(ctx, 'item_copy_to_sites', input.idempotencyKey) ? undefined : itemCopyExpectedProblem(ctx, as(input)) ?? undefined)),
    ctxAction(
      'item_number_ranges',
      'read',
      'Lies die Nummernkreise der Artikel (D00 US-D00.71): auto (whether items.number.auto is on), ranges in the order of items.number.ranges, each with what it is for (for: all, kind or category, with kind or categoryId and categoryName), prefix, digits, start (null: it follows the highest number its prefix carries in the book) and nextNumber, and nextNumber at the top: the number a new item with this kind and categoryId would get now, or null when it would get none. variantOfId: the coming number of a variant of that item (parent_not_found). An unknown kind is invalid_kind, an unknown category category_not_found. A number is given only by the write that creates the item, so the one read here can go to another item first. Change the ranges with settings_set. Writes nothing.',
      ctxSchema({ kind: STR, categoryId: STR, variantOfId: STR }),
      (ctx, input) => listItemNumberRanges(ctx, as(input)),
    ),
    ctxAction(
      'item_site_list',
      'read',
      'Lies die Lagerzeilen eines Artikels oder eines Lagers (D00 US-D00.44): itemId and/or warehouseId filter. Answers siteRecords (the setting items.site_records) and sites, one row per item and warehouse with stockType, purchaseBlock, purchaseBlockReason and allowNegative (null = the item\'s value). With the setting off it answers no rows: the rows are kept, never read. Posts nothing.',
      ctxSchema({ itemId: STR, warehouseId: STR }),
      (ctx, input) => itemSiteList(ctx, as(input)),
    ),
    ctxAction(
      'item_resolve',
      'read',
      'Lies, welcher Wert eines Artikels in einem Lager gilt und woher er kommt (D00 US-D00.44): itemId, optional warehouseId. Answers per field the value and its source (Lager: the warehouse row; Firma: the item): stockType, purchaseBlock, allowNegative, the planning fields of US-D00.45 (preferredSupplierId, reorderPointQty, minOrderQty, safetyStockQty, leadTimeDays, defaultLocationId; Firma falls back to rank 1 of the supplier preferences, the reorder point of the item and the default location of the warehouse), plus saleBlock, isSold, isPurchased and movesStock (whether a movement of the item moves stock in that warehouse). Without a warehouse, or with items.site_records off, every value is the item\'s. Refused: not_found. Posts nothing.',
      ctxSchema({ itemId: STR, warehouseId: STR }, ['itemId']),
      (ctx, input) => itemResolve(ctx, as(input)),
    ),
    // D00 US-D00.25 (item plan row A05): the item master's one change history, and one field of it put back.
    ctxAction(
      'item_history',
      'read',
      'Lies, wer welches Feld eines Artikels wann geändert hat (D00 US-D00.25), newest first: itemId, optional field (the name update_item uses, plus archived, marginScheme, trackingMode) or fields (several of them in one list), optional group (basics, texts, prices, costs, booking, sales, purchase, stock, planning, other), limit (1 to 200, 50 by default), before (the nextBefore of the page before). Answers entries, one per changed field: id, seq (their order, also within one moment), kind (created, changed, deleted), field, group, oldValue, newValue, oldCurrency and newCurrency (what an amount stood in then; null for no amount, or where a deleted item left none behind) and currencyNow (what it would stand in if put back; a cost is always in the company’s currency), oldUnit, newUnit and unitNow the same for the reorder point, actor, at, verb, origin and originRef (a seat and its transport, a scheduler step, a rule, the release of a Vorschlag with proposedBy, a plugin), changeSet (one act = one id), reason, restores, restorable. Recorded from this version on, whatever wrote the item; an entry with actor null was written outside every verb. Cost price rows need read_books: without it they are left out and withheld names the field. A deleted item keeps its history. Posts nothing.',
      ctxSchema({ itemId: STR, field: STR, fields: { type: 'array', items: STR }, group: STR, limit: INT, before: STR }, ['itemId']),
      (ctx, input) => itemHistory(ctx, input),
    ),
    // D00 US-D00.80, .81 (P7): the questions TILL answers about one item by itself, the floor under the agent panel.
    ctxAction(
      'item_questions',
      'read',
      'Lies, welche Fragen TILL zu diesem Artikel selbst beantwortet (D00 US-D00.81): per question its id for item_answer, needs (fields it must be asked with), takes (fields it may be asked with) and closedBy (the rights the caller lacks for it and the verbs their role is blocked from, empty when open). Only questions that mean something for the item today: no stock question for an item without stock, why_free_negative only while free is below zero.',
      ctxSchema({ itemId: STR }, ['itemId']),
      (ctx, input) => itemQuestions(ctx, input),
    ),
    ctxAction(
      'item_answer',
      'read',
      'Beantworte eine Frage zu einem Artikel mit den Zahlen der Verben, denen sie gehören (D00 US-D00.80), named in sources; no model is asked. statements are the rows of the answer, as {say, values} from a closed list: a key for the label and its figures, complete and without a verdict (nothing_found when there is no row); repeat those, and read a value of 0 as unknown where one of them says value_unknown. at_place and at_all are headings: the rows after them belong to that place or to all places. question is one of: why_free_negative, how_much_free, where_stock, what_blocked, default_bin, who_waits, when_goods_arrive, can_promise (needs quantityMilli; takes unit, on, contactId), must_order (the reorder list’s own judgement: points, one per place or warehouse that is judged apart, with on hand today, bookedAheadQty booked for later days, what is coming, its reorder point and its own line of the list when it is short, closedBy: why its warehouse may not buy (purchase_block, not_kept, archived, no_place), empty where it may; outside is what lies in no point; safetyOnTop whether a safety stock is added to the reorder point or is in it; incomingDraftQty of what is coming is only a draft; reason when nothing is due: enough, no_point, per_order, archived; dismissedUntil when passed over; freeQty beside it, because the reorder point does not look at what is promised), lead_time (of every price of today, fromQty where it starts at a quantity, null where nobody entered one, and the own lead time of a warehouse), cheapest_supplier (the price of one unit today, fromQuantity those that start at more; comparable is false with several currencies), sales_price, customer_price (needs contactId; takes quantityMilli, unit, on), unit_cost (the valuation of today, in the company’s currency), sales_margin (of issued invoices; takes period), same_category, unit_sizes (what each further unit holds today and from every planned day on, a size as num/den of the main unit), unit_convert (so many of unit, quantityMilli in thousandths and 1 when absent, in the main unit or counted in toUnit: whole ones and what is left in the main unit; on: the day whose sizes count, today when absent), unit_codes (the bar code of each further unit, or of unit), unit_stock (the stock on hand counted in each further unit, or in unit: whole ones and the rest in the main unit), unit_packs (the pack each supplier delivers on the day on and what it holds, without a price; unit names one pack), unit_price (what price_resolve charges a line without a customer for one of unit on the day on, and for quantityMilli whole units; a line it refuses because the price is no whole smallest coin in the unit is said as price_refused), unit_moves (the answer of item_unit_moves for every planned day, or for the day on, one row per record and none left out: size_changes; price_moves per payer (source item for the item’s own price, credit for its credit price, list or group for a price list by name; segments where it counts for customers in these segments together) and per range of quantities, range and step each with their own unit, the one a line is written in; each side with its money in its own currency or minor null and the code in refused; pack_on_day, follows false where the supplier’s pack keeps its size; written_line, an open line that keeps its size; set_moves; payers_more and written_more for what the verb did not name), unit_kept (the lines of open records written in a further unit with the size each stores, from item_unit_moves with written all; unit names one unit, records is orders or series). Lines of sales are withheld from who may not read_sales, and written_withheld says so. The rights are those of the sources, and the right to costs for cheapest_supplier, unit_cost and sales_margin; must_order leaves the order value out without it (costsVisible: false). kept: false means TILL does not keep it, which is not zero. A field the question does not take is refused. Writes nothing.',
      ctxSchema({ itemId: STR, question: STR, quantityMilli: INT, unit: STR, toUnit: STR, on: STR, contactId: STR, period: STR, records: STR }, ['itemId', 'question']),
      (ctx, input) => itemAnswer(ctx, input),
    ),
    withPrevalidate(ctxAction(
      'item_history_restore',
      'write:reversible:internal',
      'Setze ein Feld eines Artikels auf den Wert vor einem Verlaufseintrag zurück (D00 US-D00.25): itemId, entryId (from item_history, kind changed), idempotencyKey, optional confirmChanged and reason. Puts exactly that field back through its own writer (update_item, archive_item or unarchive_item, item_set_margin_scheme, item_set_tracking_mode), so every guard, right and second-person rule of the field applies and its refusal is answered as is. Recorded itself, and can be put back. Refused: history_field_changed when the field holds another value than the entry left, or a field its number is read with (currency, price unit, stock unit) moved too (alsoChanged): show current to the person, then send confirmChanged with the latestEntryId of that refusal; when anything moved in between it is refused again with the value then. Under items.history.restore_changed = confirm_reason a reason is asked as well (reason_required), under refuse it is never allowed; history_not_restorable (created, deleted, a field without a writer, a deleted category), not_found, permission_denied (also when the role blocks the verb that writes the field, e.g. update_item, under access.action_rights). A sale block put back brings the reason it stood with when none stands now (alsoRestored). A field that already holds the old value answers changed: false. Posts nothing. Idempotent on idempotencyKey; a refusal is not remembered. Governed by the catalog dial. Needs manage_master_data (the cost price also read_books, the margin-scheme flag also post).',
      ctxSchema({ itemId: STR, entryId: STR, confirmChanged: STR, reason: STR, idempotencyKey: STR }, ['itemId', 'entryId', 'idempotencyKey']),
      (ctx, input) => itemHistoryRestore(ctx, input),
    ), (ctx, input) => prevalidateItemHistoryRestore(ctx, input)),
    // D04.1 (US-D04.1, US-D04.2): the steps of a price, in words. Pure read over the one resolver.
    ctxAction(
      'price_explain',
      'read',
      'Read every step that led to a price, in words (D04.1, US-D04.1). Either lineId (a line of a quote, order, invoice or credit note; the line is asked for its own customer, quantity, unit and day) or a question with the fields of price_resolve: itemId, contactId, at, unit, quantityMilli, warehouseId, forCredit; both or neither is refused invalid_input. A question may name rules: up to 50 drafts of price_rules_draft (items.price.rules = on): the answer is then the price with these drafts, with basePriceMinor, rules [{id, used, empty: groups or segments nobody carries any more, actsOnOwnPrice: this promotion for named customers also lowers a price of their own}], further steps (customer, discount, surcharge, round) and why each other draft did not count; nothing is stored and no document uses them. Answers itemId, day and dayFrom (asked, today, line, document_supply, calculated, filled, document), priceMinor, currency, unit, quantityMilli, source, steps and notUsed. steps: n, kind (price, sum, percent, amount, unit), name, source, priceListId, priceRowId, bp, amountMinor, factor, validFrom, validTo, minQtyMilli, beforeMinor, effectMinor (null when the two prices are of different units), afterMinor, perUnit, asked {afterMinor, effectMinor} (the same per unit asked, where perUnit is another one and the amount is whole in it), words {en, de}; the last afterMinor is priceMinor, the price price_resolve answers. notUsed: the prices that could reach this customer and item and did not count, each with askedMinor under the same condition, with reason: more_specific, other_segment, return_price, item_before_group, quantity, other_unit, unit_not_read, not_yet, ended, waiting, no_price; a reason is a fact beside this question, not what another quantity or day would cost: ask that as a question. For a line it adds line with its price and state: same (agrees with the prices recorded today for that day), changed_after_fill, differs, credit_of_invoice, credit_share, no_price_yet (a draft line entered without a price), no_item, other_currency, not_priced (error names the refusal). The steps are what the prices give today, not how the line was once priced: quote the words. Refused: not_found, and for a question everything price_resolve refuses (item_archived, unit_conversion_inexact, invalid_input). Changes no price and posts nothing. Needs read_master_data; with lineId read_sales as well.',
      ctxSchema({ lineId: STR, itemId: STR, contactId: STR, at: STR, unit: STR, quantityMilli: INT, warehouseId: STR, forCredit: BOOL, rules: { type: 'array', items: STR } }),
      (ctx, input) => explainPrice(ctx, as(input)),
    ),
    ctxAction(
      'price_rules_list',
      'read',
      'List the base prices in force, waiting and past as rules (D04.6): the items own prices, sums of sets, credit prices and every row of a price list in one shape. Filters: itemId, contactId (everything that can price this customer: the own list, the lists of the segments, warehouse lists, item prices), priceListId, at (YYYY-MM-DD: only what counts on that day: live, not turned off, read, and of an item that is not archived), state (live, waiting, rejected, replaced; draft lists the drafts of price_rules_draft instead, whole and unfiltered; with items.price.rules = on also planned, over and withdrawn: a rule of price_rules_draft in that state). A written rule has origin rule and the shape price_rules_get answers; it stands after the base prices; limit (default 200, at most 1000), offset, nextOffset null on the last page. A rule: id, origin (item, kit, credit, list_item, list_group), step base, kind (price, amount, percent, sum), name, who {contactId | segment}, where {warehouseId}, what {itemId | priceGroup}, priceMinor | amountMinor | bp, parts of a set, currency, unit (null: the main unit of each item), minQtyMilli, from and to: the days it really counts, because a newer row of the same item, unit and break ends an older one, and an ended row does not bring the older one back; writtenFrom and writtenTo are the days as entered where a newer row took some. A row that names the main unit of the item and one that names no unit price the same: the later first day counts, each ends only its own kind, and except names the days between from and to on which the newer one counts (for a group row only worked out with itemId, each item has its own unit). off names the settings that keep it from counting; unread is a row no question reads, because it names a unit its item does not have (for a group row only said with itemId too); archived: its item is archived; closing: an end was requested; error: the refusal a set that cannot be summed, or a price in a unit without a factor, gives, and then its credit price and its list rows price nothing either, though only its own rule says so. The lists of one customer are asked as one, and so are those of one warehouse: a newer row in one ends the older one in the other. order is the order in which rules are asked: the first level that answers counts, an item row before its group. No price is worked out here: ask price_resolve, price_explain or price_sheet. Refused: not_found, invalid_input. Reads only.',
      ctxSchema({ itemId: STR, contactId: STR, priceListId: STR, at: STR, state: STR, limit: INT, offset: INT }),
      (ctx, input) => listPriceRules(ctx, as(input)),
    ),
    ctxAction(
      'price_sheet',
      'read',
      'Many prices in one call (D04.6): items (ids) down, columns across, each column {contactId | segment, quantityMilli, at} (none: no customer, one unit, today), unit for all. Every cell is the answer of price_resolve: priceMinor, currency and source, or error. Customer, segment, quantity and day belong in a column, not beside it. columns answers unknownSegment for a segment no customer and no list carries. At most 1000 cells (too_many_cells). Refused: not_found for an unknown item or customer, invalid_input naming the field and column. Reads only.',
      ctxSchema({ items: { type: 'array', items: STR }, columns: { type: 'array', items: { type: 'object', properties: { contactId: STR, segment: STR, quantityMilli: INT, at: STR } } }, unit: STR }, ['items', 'columns']),
      (ctx, input) => priceSheet(ctx, as(input)),
    ),
    ctxAction(
      'price_rules_draft',
      'write:reversible:internal',
      'Write a price rule as a draft (D04.4a), or change one with id and the rev that was read. A draft prices nothing: try it with price_explain (rules: [id]). Needs items.price.rules = on. step: customer (a discount for named customers or segments), discount (promotion, quantity), surcharge. kind: percent (valueBp, -800 is 8 % off), amount (valueMinor per unit, below 0 for a discount), price (valueMinor per unit, not for a surcharge); amount and price need currency; unit null is the main unit of each item. For whom: whoAll true, or who [{axis: contact | segment, value}]. On what: whatAll true, or what [{axis: item | category | price_group | discount_group | supplier, value}]: several values of one axis are alternatives, several axes must all fit; a category includes the ones below it, supplier is the first-ranked one of the item. except has the same axes, one hit excludes. scale {unit, rows [{from, valueMinor | valueBp}]} instead of a value: from how much on the line (thousandths of the scale unit), the whole quantity at the row it reaches, at most 20 rows. validFrom, validTo (both days included), net (a price of step customer: no further rule acts on it), alsoOnNet. Fields left out keep their value, null clears. An unfinished draft is stored and answers open, the things it still needs; empty names groups or segments nobody carries. Refused by name: price_rule_changed (another rev), price_rule_value_unknown (with near names), price_rule_customer_missing, price_rule_who_mixed, price_rule_all_and_some, price_rule_value_and_scale, price_rule_base_in_list, price_rule_kind_not_built, price_rule_kind_misplaced, price_rule_axis_not_built, price_rule_scale_not_built, setting_off. Posts nothing. Idempotent on idempotencyKey.',
      ctxSchema(
        {
          id: STR, rev: INT, name: STR, step: STR, kind: STR, valueMinor: INT, valueBp: INT, currency: STR, unit: STR, whoAll: BOOL, whatAll: BOOL,
          who: RULE_AXES, what: RULE_AXES, except: RULE_AXES,
          scale: { type: 'object', properties: { unit: STR, of: STR, scope: STR, graduated: h.BOOL, rows: { type: 'array', items: { type: 'object', properties: { from: INT, valueMinor: INT, valueBp: INT }, required: ['from'] } } } },
          validFrom: STR, validTo: STR, net: BOOL, alsoOnNet: BOOL, idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => draftPriceRule(ctx, as(input)),
    ),
    ctxAction(
      'price_rules_get',
      'read',
      'One price rule (D04.4a) with every write on it: rule (as price_rules_draft answers it, with open and empty) and edits [{rev, actor, at, change}]. state: draft, waiting, planned (its first day has not come), live, over (its last day is past), rejected or withdrawn; with it, where there is one, who started, decided, stopped or asked for the end and when. Refused: not_found, setting_off. Reads only.',
      ctxSchema({ id: STR }, ['id']),
      (ctx, input) => getPriceRule(ctx, as(input)),
    ),
    ctxAction(
      'price_rules_drop',
      'write:reversible:internal',
      'Drop a draft of a price rule (D04.4a): id and the rev that was read. It goes with its history; nothing ever used it. Refused: price_rule_changed, not_found, setting_off. Idempotent on idempotencyKey.',
      ctxSchema({ id: STR, rev: INT, idempotencyKey: STR }, ['id', 'rev', 'idempotencyKey']),
      (ctx, input) => dropPriceRule(ctx, as(input)),
    ),
  ];
}
