/**
 * J02's seven inventory movement-ledger verbs (2 writes + 3 reads + 1 policy read + 1 policy write),
 * defined here and spread into `ACTIONS` as ONE line (the `fxActions` / `trackingActions` /
 * `inventoryActions` precedent), so several agents appending to the append-only registry at once
 * collide over a line rather than a block.
 *
 * As with `tracking-actions.ts`, the engine helpers arrive as an import and the registry helpers as a
 * parameter, so the module graph stays acyclic: `registry.ts` imports this file and this file must not
 * import it back. Every field is camelCase and maps straight through to the engine verb. The three
 * writes carry `idempotencyKey` (§H-IDEMPOTENT); the four reads advertise `readOnlyHint`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import { err } from '../core/result.js';
import type { Result } from '../core/result.js';
import {
  LOT_MERGE_REF,
  STOCK_REPEAT_DAY_REF,
  STOCK_REQUEST_LINE_REF,
  inventoryMove,
  inventoryTransfer,
  closeStockRequest,
  listStockRequests,
  saveStockRequest,
  sendStockRequest,
  bookStockRepeat,
  closeStockRepeat,
  listStockRepeats,
  saveStockRepeat,
  skipStockRepeat,
  inventoryBalance,
  inventoryMovementList,
  inventoryMovementGet,
  inventoryGetConfig,
  inventorySetConfig,
} from '../core/inventory/index.js';
import { REPEAT_KINDS, REPEAT_UNITS } from '../core/inventory/stockRepeats.js';
import type { ActionKind } from './actionKind.js';

export interface MovementActionHelpers {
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

/** The names a merge of lots, a send of a request and a repeat write as their source; what they did is counted by them. */
const RESERVED_SOURCES: readonly unknown[] = [LOT_MERGE_REF, STOCK_REQUEST_LINE_REF, STOCK_REPEAT_DAY_REF];
/** The refusal of a caller who names one of them as the source of a movement of their own. */
export const reservedSource = (field: string, value: unknown): Result | null => (RESERVED_SOURCES.includes(value) ? err('invalid_input', { field, reason: 'reserved', reserved: RESERVED_SOURCES }) : null);

/** The J02 verbs, in append order (the two writes, the three ledger reads, then the two config verbs). */
export function movementActions(h: MovementActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const STR_ARRAY = { type: 'array', items: STR } as const;

  return [
    ctxAction(
      'inventory_move',
      'write:correctable:books',
      "Record ONE append-only inventory movement, the only way on-hand ever changes (on-hand is always the live SUM of movements, never a stored column). movementType is one of opening|receipt|issue|transfer_out|transfer_in|adjustment|return|scrap; qty is signed integer units (opening/receipt/transfer_in must be positive, issue/transfer_out/scrap negative, adjustment/return carry the caller's sign) and must be non-zero (invalid_qty). unitCostMinor is the integer-Rappen cost snapshot for later valuation. The item must be stockable (item_not_stockable) and, when its tracking_mode demands it, carry a lotId (lot_required) and/or serialId (serial_required); a serial movement is a unit of one, so an INBOUND movement for a serial the workspace already holds is refused with serial_already_in_stock before any row is written (issue, return or scrap it first; use inventory_transfer to relocate it). When allow_negative_stock is false (default) an issue that would drive the balance below zero is refused with insufficient_stock before any row is written. Rows are immutable; a correction is another movement, never an edit. US-J02.9, only while stock.on_projects is on (else feature_off): an issue, or a return into the store, may name projectId (a phaseId of it too), so the project shows what the goods cost. A project on hold or closed asks for projectReason under time.closed_project (project_not_open); a template takes nothing (project_is_template). Goods that come back from the project name the same project and undo one issue of it, at the same location, lot and serial (project_return_unmatched answers what is still out); a cost is not stated on them.",
      ctxSchema(
        {
          itemId: STR,
          locationId: STR,
          qty: INT,
          movementType: STR,
          unitCostMinor: INT,
          effectiveDate: STR,
          lotId: STR,
          serialId: STR,
          sourceDocumentType: STR,
          sourceDocumentId: STR,
          description: STR,
          idempotencyKey: STR,
          // D299 rule 1b: override a refusing site for an inbound movement once (override_item_block).
          overrideBlock: BOOL,
          overrideReason: STR,
          projectId: STR,
          phaseId: STR,
          projectReason: STR,
        },
        ['itemId', 'locationId', 'qty', 'movementType', 'effectiveDate', 'idempotencyKey'],
      ),
      (ctx, input) => reservedSource('sourceDocumentType', input.sourceDocumentType) ?? inventoryMove(ctx, as(input)),
    ),
    ctxAction(
      'inventory_transfer',
      'write:correctable:books',
      'Move stock between two locations as an ATOMIC pair: a transfer_out at fromLocationId and a transfer_in at toLocationId, both under one transferGroupId, equal absolute quantity, summing to zero. qty is always POSITIVE (the helper applies the sign). Either both legs land or neither does. When allow_negative_stock is false a transfer that would overdraw the source is refused with insufficient_stock and nothing is written. Same tracking rules as inventory_move; a serial transfer moves one unit and re-parks it at the destination. Idempotent under idempotencyKey (a replay returns the original pair).',
      ctxSchema(
        {
          itemId: STR,
          fromLocationId: STR,
          toLocationId: STR,
          qty: INT,
          unitCostMinor: INT,
          effectiveDate: STR,
          lotId: STR,
          serialId: STR,
          sourceDocumentType: STR,
          sourceDocumentId: STR,
          description: STR,
          idempotencyKey: STR,
          // D299 rule 1b: override a refusing destination site once (override_item_block).
          overrideBlock: BOOL,
          overrideReason: STR,
        },
        ['itemId', 'fromLocationId', 'toLocationId', 'qty', 'effectiveDate', 'idempotencyKey'],
      ),
      (ctx, input) => reservedSource('sourceDocumentType', input.sourceDocumentType) ?? inventoryTransfer(ctx, as(input)),
    ),
    // US-J02.7 (row stock-ask): a place asks, another sends.
    ctxAction(
      'stock_request_save',
      'write:reversible:internal',
      "Ask another place for goods (setting stock.requests = on, else setting_off). toLocationId is the place that asks and where the goods arrive; fromLocationId is who is asked, or left out for whoever has them. lines is [{ itemId, qty }] in whole stock units, 1 to 200. With requestId it changes a request: a field left out stays, null empties wantedOn, notes or fromLocationId, and lines replaces all lines (give a line's id to keep it). What was already sent cannot be changed away: a line with goods sent keeps its item and at least that quantity, and the request its place (stock_request_sent). Moves, reserves and books nothing. Returns { request, lines: [{ id, itemId, itemName, qty, sent, open }] }; status is open, part_sent, sent or closed.",
      ctxSchema(
        {
          requestId: STR,
          toLocationId: STR,
          fromLocationId: { type: ['string', 'null'] },
          wantedOn: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
          lines: { type: 'array', items: { type: 'object', properties: { id: STR, itemId: STR, qty: INT } } },
          idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => saveStockRequest(ctx, as(input)),
    ),
    ctxAction(
      'stock_request_send',
      'write:correctable:books',
      'Send what a place asked for: one transfer per line, all of them or none. lines is [{ requestLineId, qty?, lotId?, serialId? }]; qty left out is all that is open, lines left out is every open line. A line may stand twice for two lots. More than is open is refused with qty_exceeds_open: raise the request first. fromLocationId is needed only when the request names nobody, or to send from elsewhere. takeBack: true moves goods already sent back to the place each part came from, with the lot and serial number it was sent with, and the line is open again; with fromLocationId only what came from there, and more is qty_exceeds_open. A part of a line sent in several lots or serial numbers names which (lot_required, serial_required). effectiveDate is today unless given. Same rules and refusals as inventory_transfer (insufficient_stock, lot_required, serial_required, period_locked, a place that takes no goods, with overrideBlock and overrideReason), and a refusal names requestLineId. Nothing is booked to the ledger. Returns the request with its lines and transfers: [{ requestLineId, itemId, qty, fromLocationId, toLocationId, lotId, serialId, transferGroupId }].',
      ctxSchema(
        {
          requestId: STR,
          fromLocationId: STR,
          lines: { type: 'array', items: { type: 'object', properties: { requestLineId: STR, qty: INT, lotId: STR, serialId: STR }, required: ['requestLineId'] } },
          takeBack: BOOL,
          effectiveDate: STR,
          overrideBlock: BOOL,
          overrideReason: STR,
          idempotencyKey: STR,
        },
        ['requestId', 'idempotencyKey'],
      ),
      (ctx, input) => sendStockRequest(ctx, as(input)),
    ),
    ctxAction(
      'stock_request_close',
      'write:reversible:internal',
      'End a request that will not be sent, or not any further, with a reason if you give one; reopen: true opens it again. What was sent stays where it is. invalid_transition when it already is so. Returns { request, lines }.',
      ctxSchema({ requestId: STR, reopen: BOOL, reason: STR, idempotencyKey: STR }, ['requestId', 'idempotencyKey']),
      (ctx, input) => closeStockRequest(ctx, as(input)),
    ),
    ctxAction(
      'stock_request_list',
      'read',
      'The requests between places, newest first, or with requestId one request with its lines. Filters: toLocationId (who asks), fromLocationId (who is asked; a request that names nobody counts for every place), open (true: goods still to send). setting_off while stock.requests is off. Returns { requests: [{ id, number, status, toLocationId, toLocationName, fromLocationId, fromLocationName, wantedOn, lines, openLines, ... }] } or { request, lines }.',
      ctxSchema({ requestId: STR, toLocationId: STR, fromLocationId: STR, open: BOOL }),
      (ctx, input) => listStockRequests(ctx, as(input)),
    ),
    // US-J02.8 (row stock-rep): a movement that repeats; nothing books by itself.
    ctxAction(
      'stock_repeat_save',
      'write:reversible:internal',
      "Write down a stock movement that repeats (setting stock.repeats = on, else setting_off): name, kind (issue, receipt or transfer), locationId (where the goods leave, or arrive with a receipt), toLocationId for a transfer only, every and unit (every 1 week, every 3 months; every is 1 unless given), startOn, endOn if it has an end, and lines [{ itemId, qty, unitCostMinor? }] in whole stock units, 1 to 200, each item once. unitCostMinor is for a receipt; without it the item's cost price counts on the day it is booked. The 31st means the last day of a shorter month. description goes onto every movement beside the name, notes stay here. It books nothing: each day waits in stock_repeat_list until stock_repeat_book. With repeatId it changes a repeat: a field left out stays, null empties endOn, description or notes, and lines replaces all lines. A change concerns the days not booked yet; another startOn, every or unit must start after the last booked day (stock_repeat_booked, with that day). Returns { repeat, lines, days }.",
      ctxSchema(
        {
          repeatId: STR,
          name: STR,
          kind: { type: 'string', enum: [...REPEAT_KINDS] },
          locationId: STR,
          toLocationId: { type: ['string', 'null'] },
          every: INT,
          unit: { type: 'string', enum: [...REPEAT_UNITS] },
          startOn: STR,
          endOn: { type: ['string', 'null'] },
          description: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
          lines: { type: 'array', items: { type: 'object', properties: { itemId: STR, qty: INT, unitCostMinor: { type: ['integer', 'null'] } }, required: ['itemId', 'qty'] } },
          expected: { type: 'object' },
          idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => saveStockRepeat(ctx, as(input)),
    ),
    ctxAction(
      'stock_repeat_book',
      'write:correctable:books',
      'Book one day (on) of a repeat: one movement per line, all of them or none, dated on that day unless effectiveDate says another. A day still to come needs effectiveDate (stock_repeat_not_due). lines is [{ itemId, qty?, lotId?, serialId? }] and says only what differs: a line not named is booked as planned, qty 0 leaves one out, and an item may stand several times for several lots or serial numbers (then with its qty; a serial number is one). A day is booked once, whatever the key (stock_repeat_booked). takeBack: true takes the whole booking back with movements of its own, dated today unless effectiveDate says another, and the day is due again. Booked again it is dated on the day it was taken back or later, never before. Same rules and refusals as inventory_move and inventory_transfer (insufficient_stock, lot_required, serial_required, lot_held, lot_expired, missing_cost, period_locked, a place that takes no goods, with overrideBlock and overrideReason), and a refusal names itemId. Nothing is posted to the ledger. Returns the repeat with its lines and days, on, and moved (how many lines moved).',
      ctxSchema(
        {
          repeatId: STR,
          on: STR,
          lines: { type: 'array', items: { type: 'object', properties: { itemId: STR, qty: INT, lotId: STR, serialId: STR }, required: ['itemId'] } },
          takeBack: BOOL,
          effectiveDate: STR,
          overrideBlock: BOOL,
          overrideReason: STR,
          idempotencyKey: STR,
        },
        ['repeatId', 'on', 'idempotencyKey'],
      ),
      (ctx, input) => bookStockRepeat(ctx, as(input)),
    ),
    ctxAction(
      'stock_repeat_skip',
      'write:reversible:internal',
      'Leave one day (on) of a repeat out, with a reason if you give one; it is not due any more and moves nothing. A day still to come can be skipped too. offerAgain: true makes a skipped day due again. A booked day is refused with stock_repeat_booked: take it back first. Returns { repeat, lines, days }.',
      ctxSchema({ repeatId: STR, on: STR, offerAgain: BOOL, reason: STR, idempotencyKey: STR }, ['repeatId', 'on', 'idempotencyKey']),
      (ctx, input) => skipStockRepeat(ctx, as(input)),
    ),
    ctxAction(
      'stock_repeat_close',
      'write:reversible:internal',
      'End a repeat, with a reason if you give one: no day is due any more, and what was booked stays. reopen: true opens it again; the days that passed meanwhile are due then, so skip them or give the repeat a later startOn. invalid_transition when it already is so. Returns { repeat, lines, days }.',
      ctxSchema({ repeatId: STR, reopen: BOOL, reason: STR, idempotencyKey: STR }, ['repeatId', 'idempotencyKey']),
      (ctx, input) => closeStockRepeat(ctx, as(input)),
    ),
    ctxAction(
      'stock_repeat_list',
      'read',
      'The stock movements that repeat, or with due: true every day up to today that nobody booked or skipped, oldest first (at most 200, total counts all), each with its lines, ready for stock_repeat_book. With repeatId one repeat with its lines and its days (due, booked with what was booked, skipped); with on as well, day says what lies on the shelf for that day (shelf, with the lots) or, once it is booked, what has left the place since (gone, each with the act that brings it back). locationId keeps those that touch the place. setting_off while stock.repeats is off. Returns { repeats: [{ id, name, status, kind, locationId, toLocationId, every, unit, startOn, endOn, lines, due, nextOn, ... }] }, { today, total, due: [{ on, repeatId, name, kind, lines, ... }] } or { repeat, lines, days, day? }.',
      ctxSchema({ repeatId: STR, on: STR, locationId: STR, due: BOOL }),
      (ctx, input) => listStockRepeats(ctx, as(input)),
    ),
    ctxAction(
      'inventory_balance',
      'read',
      'On-hand quantity as the pure SUM of matching movements (never a cached column). Filter by any subset of itemId, locationId, lotId, serialId, and an inclusive asOf date (effective_date <= asOf); omit asOf for now. Returns qtyOnHand for the whole filter plus a per item x location breakdown. A guessed foreign workspace id returns zero / empty, never data.',
      ctxSchema({ itemId: STR, locationId: STR, lotId: STR, serialId: STR, asOf: STR }),
      (ctx, input) => inventoryBalance(ctx, as(input)),
    ),
    ctxAction(
      'inventory_movement_list',
      'read',
      'The chronological movement history (newest first), filterable by itemId, locationId, lotId, serialId, a movementType list, a fromDate/toDate range, sourceDocumentType/sourceDocumentId and transferGroupId, with limit/offset pagination. When a single itemId is filtered each row also carries a server-computed runningBalance (oldest to newest). History is never purged.',
      ctxSchema({
        itemId: STR,
        locationId: STR,
        lotId: STR,
        serialId: STR,
        movementType: STR_ARRAY,
        fromDate: STR,
        toDate: STR,
        sourceDocumentType: STR,
        sourceDocumentId: STR,
        transferGroupId: STR,
        limit: INT,
        offset: INT,
      }),
      (ctx, input) => inventoryMovementList(ctx, as(input)),
    ),
    ctxAction(
      'inventory_movement_get',
      'read',
      'Read one movement by id, with its full cost snapshot, type, effective date, location, lot/serial, source document link, description and actor. A foreign or unknown id is not_found, never cross-tenant data.',
      ctxSchema({ movementId: STR }, ['movementId']),
      (ctx, input) => inventoryMovementGet(ctx, as(input)),
    ),
    ctxAction(
      'inventory_get_config',
      'read',
      'Read the workspace inventory policy: allowNegativeStock (default false). When false, an issue or transfer that would drive a balance below zero is refused with insufficient_stock.',
      ctxSchema(),
      (ctx) => inventoryGetConfig(ctx),
    ),
    ctxAction(
      'inventory_set_config',
      'write:reversible:internal',
      'Set the workspace negative-stock posture. allowNegativeStock true disables the insufficient_stock guard (a warning posture for backorder workflows); false (default) enforces it. Plain policy: posts no journal entry and never rewrites history, so flipping the flag changes only future writes.',
      ctxSchema({ allowNegativeStock: BOOL, idempotencyKey: STR }, ['allowNegativeStock', 'idempotencyKey']),
      (ctx, input) => inventorySetConfig(ctx, as(input)),
    ),
  ];
}
