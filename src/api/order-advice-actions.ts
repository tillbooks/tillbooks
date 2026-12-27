/**
 * D352 (D02 §7f), what a buyer wants to know before an order goes out: `po_advice` (the last day to order, the supplier's
 * minimum, the next price step), `po_last_prices`, and the minimum itself, `supplier_minimum_set` / `supplier_minimum_list`. Beside them the hold on
 * an order (D353, §7g): `po_hold` and `po_release`. Spread into the registry as one line, the sibling pattern. Nothing here posts.
 */

import type { ActionDef, ActionInput } from './registry.js';
import { poLastPrices } from '../core/purchase/lastPrices.js';
import { poAdvice } from '../core/purchase/orderAdvice.js';
import { poHold, poRelease } from '../core/purchase/orderHold.js';
import { poDetail } from '../core/purchase/purchaseOrders.js';
import { supplierMinimumList, supplierMinimumSet } from '../core/purchase/supplierMinimum.js';
import type { PurchaseOrderActionHelpers } from './purchase-order-actions.js';
import { LINE_BLOCK_OVERRIDE, PO_LINE_PLACE, PO_LINE_READ_BACK, PRICE_STATEMENT, PURCHASE_LINE_AMOUNTS } from './nested-schemas.js';

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

export function orderAdviceActions(h: Omit<PurchaseOrderActionHelpers, 'withPrevalidate'>): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  // The lines of `po_upsert`, so a screen or an agent asks with the very lines it is about to save.
  const LINES = {
    type: 'array',
    items: { type: 'object', properties: { ...PO_LINE_READ_BACK, ...LINE_BLOCK_OVERRIDE, taxCode: STR, projectId: STR, supplierSku: STR, itemId: STR, description: STR, ...PURCHASE_LINE_AMOUNTS, priceUnknown: BOOL, priceStatement: PRICE_STATEMENT, priceUnit: INT, expectedOn: STR, locationId: PO_LINE_PLACE, blanketLineId: STR, purchaseUnit: STR, purchaseFactor: INT } },
  } as const;
  return [
    ctxAction(
      'po_advice',
      'read',
      'Was vor dem Bestellen zu wissen ist (before you order): the last day to order and still have the goods in time, whether the order is below the supplier`s minimum, and whether a few pieces more reach a cheaper price. For a draft (poId), a request (requisitionId, the day only) or lines not saved yet (supplierContactId, currency, lines, expectedOn, orderDate, locationId, deliverToKind, blanketId for a call-off, draftPoId when they are being edited on a draft), priced like a saved order. orderBy { neededOn, leadTimeDays, orderBy, late, reason } is the earliest day, each line has its own; reason no_needed_day or no_lead_time when there is no day. minimum { minimumRappen, netRappen, below, missingRappen, reason }: below is null for another currency or a line without a price. nextStep { stepQtyMilli, missingQtyMilli, purchaseUnit, purchaseFactor, stepUnitPriceMicro, lineTotalRappen, stepTotalRappen, differenceRappen } in the unit of the line: to take it, save the line with that quantity, unit and factor and without a price. A call-off line whose agreement line names a place also answers agreedLocationId, agreedLocationName and agreedPlaceDiffers (null: nobody said where the goods go). Settings purchasing.order_by (off), purchasing.order_by_safety_days, purchasing.minimum_order (show), purchasing.break_hint_percent (0, off). Warns, never refuses, writes nothing.',
      ctxSchema({ poId: STR, requisitionId: STR, supplierContactId: STR, currency: STR, expectedOn: STR, orderDate: STR, locationId: STR, deliverToKind: STR, blanketId: STR, draftPoId: STR, lines: LINES }, []),
      (ctx, input) => poAdvice(ctx, as(input)),
    ),
    ctxAction(
      'po_last_prices',
      'read',
      'Die letzten Einkaufspreise eines Artikels (last prices paid): here from supplierContactId, elsewhere from everybody else, newest first. Read from orders that went out; a supplier bill names no unit and says no price here. Each row { poId, number, day, supplierContactId, supplierName, currency, mainQtyMilli, unitPriceMicro }: the price is net, per purchaseFactor main units (default 1), in its own currency, never converted. limit (0 to 20) per side, default the setting purchasing.last_prices_shown (0, off). Writes nothing.',
      ctxSchema({ itemId: STR, supplierContactId: STR, purchaseFactor: INT, limit: INT }, ['itemId']),
      (ctx, input) => poLastPrices(ctx, as(input)),
    ),
    ctxAction(
      'supplier_minimum_set',
      'write:reversible:internal',
      'Lege den Mindestbestellwert eines Lieferanten fest (minimum order value): amountRappen, net, in currency (default CHF). amountRappen null takes it away; calling it again with the earlier amount changes it back. po_advice then says when an order is below it (purchasing.minimum_order = show). While that setting is refuse or refuse_reason, po_send stops an order below it, and only a person may lower it, take it away or change its currency (person_only). Audited.',
      ctxSchema({ supplierContactId: STR, amountRappen: { type: ['integer', 'null'] }, currency: STR, actor: STR, idempotencyKey: STR }, ['supplierContactId', 'amountRappen']),
      (ctx, input) => supplierMinimumSet(ctx, as(input)),
    ),
    ctxAction(
      'supplier_minimum_list',
      'read',
      'Liste die Mindestbestellwerte der Lieferanten (minimum order values): every supplier with one, or the one of supplierContactId. A merged supplier is read as its survivor.',
      ctxSchema({ supplierContactId: STR }, []),
      (ctx, input) => supplierMinimumList(ctx, as(input)),
    ),
    // D353 (D02 §7g, buy-hold).
    ctxAction(
      'po_hold',
      'write:reversible:internal',
      'Halte eine Bestellung an (put a purchase order on hold), with a reason (required: reason_required). While held, po_send, po_mail, po_amendment_apply, a call-off of a held agreement and, under purchasing.order_hold = send_and_receive, a goods receipt opened or posted answer order_on_hold with that reason. The status stays, closing the rest and cancelling stay possible, po_release takes the hold back. Only a draft, sent or received order; off (default) is setting_off. Read back as po.hold { reason, since, by, stopsReceipts }. Audited, books nothing.',
      ctxSchema({ poId: STR, reason: STR, actor: STR, idempotencyKey: STR }, ['poId', 'reason']),
      (ctx, input) => poHold(ctx, as(input), poDetail),
    ),
    ctxAction(
      'po_release',
      'write:reversible:internal',
      'Gib eine angehaltene Bestellung wieder frei (release a held purchase order), with an optional note. purchasing.order_hold_release says who: anyone (default), other_person (not the one who held it: release_by_holder) or approver (the money right); under the last two only a person releases (person_only). An order that is not held is invalid_transition. Audited, books nothing.',
      ctxSchema({ poId: STR, note: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poRelease(ctx, as(input), poDetail),
    ),
  ];
}
