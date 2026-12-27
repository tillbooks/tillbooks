/**
 * J01's twenty-one lot & serial tracking verbs (12 writes + 9 reads), defined here and spread into
 * `ACTIONS` as ONE line (the `fxActions` / `assetActions` / `inventoryActions` precedent), so several
 * agents appending to the append-only registry at once collide over a line rather than a block.
 *
 * As with `inventory-actions.ts`, the helpers arrive as a parameter rather than an import, so the
 * module graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 * Every field is camelCase and maps straight through to the engine verb. The ten writes carry
 * `idempotencyKey` (§H-IDEMPOTENT); the eight reads advertise `readOnlyHint`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  itemSetTrackingMode,
  lotCreate,
  lotMerge,
  lotUpdate,
  lotSetStatus,
  lotArchive,
  lotGet,
  lotList,
  lotSearch,
  serialCreate,
  serialCreateBulk,
  serialUpdate,
  serialSetStatus,
  serialArchive,
  serialGet,
  serialList,
  serialSearch,
  inventoryOnHandByLot,
  inventoryAvailableSerials,
  lotItemDaysGet,
  lotItemDaysSet,
} from '../core/inventory/index.js';
import type { ActionKind } from './actionKind.js';

export interface TrackingActionHelpers {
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

/** The J01 verbs, in append order (item tracking mode, lot, serial, then the two read models). */
export function trackingActions(h: TrackingActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const STR_ARRAY = { type: 'array', items: STR } as const;

  /** The master data and the days a lot gained with its record (US-J01.16, US-J01.17). */
  const LOT_FACTS = {
    supplierContactId: STR,
    originCountry: STR,
    originRegion: STR,
    shortName: STR,
    manufacturer: STR,
    manufacturerLot: STR,
    containerCount: INT,
    receiptRemark: STR,
    dayKind: STR,
    bestBeforeDate: STR,
    sellByDate: STR,
    availableFromDate: STR,
    retestDate: STR,
  } as const;
  const DAYS = { type: 'integer', minimum: 0 } as const;

  const LOT_PATCH = {
    type: 'object',
    properties: {
      number: STR,
      expiryDate: STR,
      manufacturedDate: STR,
      supplierReference: STR,
      notes: STR,
      ...LOT_FACTS,
    },
  } as const;

  const SERIAL_PATCH = {
    type: 'object',
    properties: { number: STR, notes: STR, lotId: STR },
  } as const;

  return [
    ctxAction(
      'item_set_tracking_mode',
      'write:reversible:internal',
      "Set an item's lot/serial tracking mode: none | lot | serial | lot_and_serial. The item must be stockable (track_stock true) and its current on-hand must be 0 for any non-none mode (else tracking_mode_requires_zero_stock); a service or non-stockable item is tracking_not_applicable. Going back to none needs every lot and serial for the item archived and balanced. Plain master data: posts no journal entry.",
      ctxSchema({ itemId: STR, mode: STR, idempotencyKey: STR }, ['itemId', 'mode', 'idempotencyKey']),
      (ctx, input) => itemSetTrackingMode(ctx, as(input)),
    ),
    ctxAction(
      'lot_create',
      'write:correctable:internal',
      'Create a lot (a batch) against a lot-tracked item. number is 1-60 chars, unique per item case-insensitively (lot_number_taken); the item must be lot-tracked (else tracking_not_applicable). Optional expiryDate, manufacturedDate, supplierReference, notes and an initial status (default open). No quantity column: on-hand is always derived from movements. expiryDate and manufacturedDate are days of the calendar as YYYY-MM-DD; anything else is refused (invalid_input with the field). Further optional master data: supplierContactId (a contact; one that was merged away is refused contact_merged with survivorId), originCountry (two capital letters, ISO 3166-1), originRegion, shortName, manufacturer, manufacturerLot, containerCount, receiptRemark; further days, checked the same way: bestBeforeDate, sellByDate, availableFromDate, retestDate. dayKind says what expiryDate is: best_before or use_by (default: the setting inventory.lot.day_kind); bestBeforeDate is the second day of a use_by lot and never after expiryDate. With inventory.lot.numbering = counter or day the number may be left out and the next one of the item is taken. With inventory.lot.shelf_life = on the days the call leaves out come from the item (lot_item_days_set), counted from manufacturedDate or the book day; a best-before, sell-by or sell-from day counted this way that would lie after the last day is not filled and named in warnings (lot_day_not_filled with field, day, expiryDate). warnings names lot_min_remaining when the last day leaves fewer days than the item asks for (inventory.lot.min_remaining = warn).',
      ctxSchema(
        {
          itemId: STR,
          number: STR,
          expiryDate: STR,
          manufacturedDate: STR,
          supplierReference: STR,
          notes: STR,
          status: STR,
          ...LOT_FACTS,
          idempotencyKey: STR,
        },
        ['itemId', 'idempotencyKey'],
      ),
      (ctx, input) => lotCreate(ctx, as(input)),
    ),
    ctxAction(
      'lot_update',
      'write:reversible:internal',
      'Edit a lot through a descriptive patch (number if still unique, expiryDate, manufacturedDate, supplierReference, notes). The status is changed via lot_set_status, not here. Only the fields present in patch change. A changed last day is kept with the old one: lot_get answers expiryChanges. seen.expiryDate (optional) is the last day the person looked at: when another day stands there by now, nothing is written and lot_changed answers both days. A day is a day of the calendar as YYYY-MM-DD or null; anything else is refused. The patch also takes supplierContactId, originCountry, originRegion, shortName, manufacturer, manufacturerLot, containerCount, receiptRemark, dayKind (best_before | use_by), bestBeforeDate, sellByDate, availableFromDate and retestDate; null clears one. Every changed field is kept with its old and new value (lot_get fieldChanges). A number that is no text is refused invalid_input. Once a movement names the lot, its number stays under inventory.lot.number_change = before_first_movement (lot_number_fixed) and its originCountry under inventory.lot.origin_change = before_first_movement (lot_origin_fixed).',
      ctxSchema({ lotId: STR, patch: LOT_PATCH, seen: { type: 'object', properties: { expiryDate: STR } }, idempotencyKey: STR }, ['lotId', 'idempotencyKey']),
      (ctx, input) => lotUpdate(ctx, as(input)),
    ),
    ctxAction(
      'lot_set_status',
      'write:reversible:internal',
      'Change a lot status: open | held | expired | closed | archived. The reason given is kept with the change (who, when, from, to): lot_get answers statusChanges. Setting closed or archived while goods of the lot are here, or booked in or out for a later day, is refused with lot_has_balance (quarantine or expire it instead, which keeps the quantity). Never mints a stock movement.',
      ctxSchema({ lotId: STR, status: STR, reason: STR, idempotencyKey: STR }, ['lotId', 'status', 'idempotencyKey']),
      (ctx, input) => lotSetStatus(ctx, as(input)),
    ),
    ctxAction(
      'lot_archive',
      'write:reversible:internal',
      'Soft-archive a lot (status archived). Refused with lot_has_balance while goods of it are here, or booked in or out for a later day. Deletion is never offered; the movements that reference it keep their lot_id. A reason, when given, is kept with the change (lot_get statusChanges).',
      ctxSchema({ lotId: STR, reason: STR, idempotencyKey: STR }, ['lotId', 'idempotencyKey']),
      (ctx, input) => lotArchive(ctx, as(input)),
    ),
    ctxAction(
      'lot_merge',
      'write:correctable:books',
      'Put goods of one lot (fromLotId) into another lot of the same item (toLotId), where they lie: one location or, without locationId, every location; qty takes a part at one location, without it everything there. Needs the setting stock.lot_merge = on (else setting_off); a reason is optional and kept. Writes one pair of movements per location and no journal entry; quantity, value and the order in which cost is used up stay as they are. Refused with lot_merge_not_possible and a reason: serial_numbers (the item has serial numbers), status (the two lots differ in status, or are closed), lasts_longer (the target lot has a later last day or none), day_unreadable (the last day of one of the lots is no day of the calendar: correct it first), written_down (a stated value stands on one of the lots on any day from effectiveDate on). effectiveDate defaults to today and is never before the last movement of the goods. The way back is the same call the other way round: goods that came out of a lot may go back into it, as many as are still there for certain (everything that left the other lot at that place since counts against them). lot_get lists the merges.',
      ctxSchema(
        { fromLotId: STR, toLotId: STR, locationId: STR, qty: { type: 'integer', minimum: 1 }, reason: STR, effectiveDate: STR, idempotencyKey: STR },
        ['fromLotId', 'toLotId', 'idempotencyKey'],
      ),
      (ctx, input) => lotMerge(ctx, as(input)),
    ),
    ctxAction(
      'lot_get',
      'read',
      'Read one lot by id, plus its derived on-hand (the live SUM of movements for the lot), every change of its last day (expiryChanges: from, to, when, who), of its status (statusChanges) and of every other field (fieldChanges; a change of supplierContactId keeps the ids as written and adds fromName and toName, the name of each party today), the goods merged into or out of it (merges), and createdBy (who entered it, or null). Derived, never stored: itemName and unit, places (where its goods lie), blocked (why none of them are free: held, expired, archived, day_unreadable, or null), notFree and available (onHand less notFree less reserved), reserved and orderCount with reservedOrders (order, line, contactName, day, qty and from: named by a person or planned; withheld without read_sales; all 0 while stock.lot_reservation is off), daysLeft to the last day, lifeShare (the part of its life that is left, 0 to 1), nearExpiry (inside stock.expiry_warning_days with goods here), retestDaysLeft, lastReceiptDay, receipts (the posted goods receipts that name it, with order and supplier), supplier (its own, or from its first receipt) and itemDays (the days of its item).',
      ctxSchema({ lotId: STR }, ['lotId']),
      (ctx, input) => lotGet(ctx, as(input)),
    ),
    ctxAction(
      'lot_list',
      'read',
      'List lots, filterable by itemId, status, an expiryBefore cutoff (FEFO), and a case-insensitive search over number and supplierReference. Archived lots are hidden unless includeArchived or an explicit status is given. Each row carries its derived on-hand. One call answers at most 500 lots, ordered by number: limit (1 to 500) and offset page through them, total says how many match and nextOffset where the next page starts. expiryBefore is a day as YYYY-MM-DD; a lot whose stored last day is no day is listed with it too, since nothing says when it expires. A savedViewId (G00) fills the filters the call leaves out; an unknown view is refused. A lot whose stored day is no day of the calendar (written before days were checked) says which in invalidDays, and invalidDays: true lists those lots, for a person to correct with lot_update (a stored timestamp that starts with a real day is a good day). sort: expiry puts what runs out first on top (a lot without a last day last); withStock lists only lots with goods here, locationId only lots with goods at that place, supplierContactId the lots of a supplier (their own, or by the receipt that brought them; a supplier is one party with every contact merged into it). Each row also carries itemName, unit, places, blocked, reserved, orderCount, available, daysLeft, lifeShare, nearExpiry, retestDaysLeft, lastReceiptDay and supplier.',
      ctxSchema({ itemId: STR, status: STR, search: STR, expiryBefore: STR, includeArchived: BOOL, invalidDays: BOOL, sort: STR, withStock: BOOL, supplierContactId: STR, locationId: STR, limit: INT, offset: INT, savedViewId: STR }),
      (ctx, input) => lotList(ctx, as(input)),
    ),
    ctxAction(
      'lot_item_days_set',
      'write:reversible:internal',
      'Set the days a new lot of an item starts with: shelfLifeDays, bestBeforeDays, sellByDays, availableFromDays, retestDays, minRemainingDays (whole numbers from 0; null clears one; a field left out stays) and roundToMonthEnd (the last day goes to the end of its month). They fill a new lot only with inventory.lot.shelf_life = on, and minRemainingDays warns only with inventory.lot.min_remaining = warn. No lot that exists is changed. The item must be followed by lot (else item_not_tracked).',
      ctxSchema(
        { itemId: STR, shelfLifeDays: DAYS, bestBeforeDays: DAYS, sellByDays: DAYS, availableFromDays: DAYS, retestDays: DAYS, minRemainingDays: DAYS, roundToMonthEnd: BOOL, idempotencyKey: STR },
        ['itemId', 'idempotencyKey'],
      ),
      (ctx, input) => lotItemDaysSet(ctx, as(input)),
    ),
    ctxAction(
      'lot_item_days_get',
      'read',
      'Read the days a new lot of an item starts with (lot_item_days_set); every number is null for an item nobody set any for.',
      ctxSchema({ itemId: STR }, ['itemId']),
      (ctx, input) => lotItemDaysGet(ctx, as(input)),
    ),
    ctxAction(
      'lot_search',
      'read',
      'Full-text lot search over number and supplierReference (case-insensitive), capped at 100 rows. Empty query returns an empty list.',
      ctxSchema({ query: STR }),
      (ctx, input) => lotSearch(ctx, as(input)),
    ),
    ctxAction(
      'serial_create',
      'write:correctable:internal',
      'Create one serial (an individually identified unit) against a serial-tracked item. number is 1-60 chars, unique per item case-insensitively (serial_number_taken); the item must be serial-tracked (else tracking_not_applicable). When the item is lot_and_serial a lotId is required (lot_reference_required) and must belong to the same item (lot_item_mismatch). Starts status available.',
      ctxSchema({ itemId: STR, number: STR, lotId: STR, notes: STR, idempotencyKey: STR }, ['itemId', 'number', 'idempotencyKey']),
      (ctx, input) => serialCreate(ctx, as(input)),
    ),
    ctxAction(
      'serial_create_bulk',
      'write:correctable:internal',
      'Create many serials at once for one item from a list of numbers (receiving a carton). ALL-OR-NOTHING: any duplicate number (against the store or within the batch) aborts the whole call with serial_number_taken and writes nothing. Same lotId rules as serial_create.',
      ctxSchema({ itemId: STR, numbers: STR_ARRAY, lotId: STR, idempotencyKey: STR }, ['itemId', 'numbers', 'idempotencyKey']),
      (ctx, input) => serialCreateBulk(ctx, as(input)),
    ),
    ctxAction(
      'serial_update',
      'write:reversible:internal',
      'Edit a serial through a descriptive patch (number if still unique, notes, lotId which must belong to the same item). The status is changed via serial_set_status, not here. Only the fields present in patch change.',
      ctxSchema({ serialId: STR, patch: SERIAL_PATCH, idempotencyKey: STR }, ['serialId', 'idempotencyKey']),
      (ctx, input) => serialUpdate(ctx, as(input)),
    ),
    ctxAction(
      'serial_set_status',
      'write:reversible:internal',
      'Change a serial status: available | reserved | issued | returned | scrapped | archived, with an optional reason. Scrapping an available unit is allowed and removes it from availability; archived is refused with serial_has_balance while the unit is still here. Never mints a stock movement.',
      ctxSchema({ serialId: STR, status: STR, reason: STR, idempotencyKey: STR }, ['serialId', 'status', 'idempotencyKey']),
      (ctx, input) => serialSetStatus(ctx, as(input)),
    ),
    ctxAction(
      'serial_archive',
      'write:reversible:internal',
      'Soft-archive a serial (status archived). Refused with serial_has_balance while the unit is available or reserved, or still here by its movements (issue it or book it out as scrap first). Deletion is never offered.',
      ctxSchema({ serialId: STR, idempotencyKey: STR }, ['serialId', 'idempotencyKey']),
      (ctx, input) => serialArchive(ctx, as(input)),
    ),
    ctxAction(
      'serial_get',
      'read',
      'Read one serial by id, including its lot link, status and current-location projection.',
      ctxSchema({ serialId: STR }, ['serialId']),
      (ctx, input) => serialGet(ctx, as(input)),
    ),
    ctxAction(
      'serial_list',
      'read',
      'List serials, filterable by itemId, lotId, current locationId, status, and a case-insensitive search over number. Archived serials are hidden unless includeArchived or an explicit status is given. Accepts a savedViewId (G00 saved-view seam).',
      ctxSchema({ itemId: STR, lotId: STR, locationId: STR, status: STR, search: STR, includeArchived: BOOL, savedViewId: STR }),
      (ctx, input) => serialList(ctx, as(input)),
    ),
    ctxAction(
      'serial_search',
      'read',
      'Full-text serial search over number (case-insensitive), capped at 100 rows. Empty query returns an empty list.',
      ctxSchema({ query: STR }),
      (ctx, input) => serialSearch(ctx, as(input)),
    ),
    ctxAction(
      'inventory_on_hand_by_lot',
      'read',
      'On-hand quantity broken down by lot x location: a pure read model over the OP2 stock_movement ledger (SUM of signed qty per lot x location, joined to the lot master), never a cached column. Filter by itemId, locationId, lotId, a status list and an expiryBefore cutoff; includeZero returns pairs that net to zero. Empty until J02 movements carry a lot_id.',
      ctxSchema({ itemId: STR, locationId: STR, lotId: STR, status: STR_ARRAY, expiryBefore: STR, includeZero: BOOL }),
      (ctx, input) => inventoryOnHandByLot(ctx, as(input)),
    ),
    ctxAction(
      'inventory_available_serials',
      'read',
      'The serials whose current derived status is available (or a supplied status list), optionally filtered by itemId, current locationId or lotId. A pure read, side-effect free: the allocation/reservation query an agent runs before picking units.',
      ctxSchema({ itemId: STR, locationId: STR, lotId: STR, status: STR_ARRAY }),
      (ctx, input) => inventoryAvailableSerials(ctx, as(input)),
    ),
  ];
}
