/**
 * I00's eleven requisition verbs (eight writes + three reads), defined here and spread into `ACTIONS`
 * as ONE line (the `fxActions` / `assetActions` / `purchaseActions` precedent), so several agents
 * appending to the append-only registry at once collide over a line rather than a block.
 *
 * As with `asset-actions.ts`, the helpers arrive as a parameter rather than an import, so the module
 * graph stays acyclic: `registry.ts` imports this file and this file must not import it back. Every
 * field is camelCase and maps straight through to the engine verb (the boundary is
 * `additionalProperties: true`, validated in the engine). The eight writes carry `idempotencyKey`
 * (§H-IDEMPOTENT); the three reads advertise `readOnlyHint`.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  requisitionUpsert,
  requisitionSubmit,
  requisitionApprove,
  requisitionReject,
  requisitionReturn,
  requisitionConvertToPo,
  requisitionCancel,
  requisitionClose,
  requisitionGet,
  requisitionList,
  requisitionMyPendingApprovals,
  reorderList,
  poDraftFromCandidates,
  reorderPolicySet,
  reorderPolicyList,
  procurementRunDue,
  poAlternativeCreate,
  poAlternativesCompare,
  poAlternativeChoose,
  poRfqList,
} from '../core/procurement/index.js';
import type { ActionKind } from './actionKind.js';
import { LINE_BLOCK_OVERRIDE, REQUISITION_CONVERT_LINES, REQUISITION_LINES } from './nested-schemas.js';

export interface RequisitionActionHelpers {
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

const ARR = { type: 'array' } as const;
// I00's `requisition_list` summary has always promised status takes "one value or an array", and
// `requisitionList` has always handled both, but the schema declared a bare string, so an array was
// rejected `invalid_input` at the boundary on MCP and REST alike. `anyOf` declares the real union and
// leaves the boundary type check with nothing to reject (it reads `.type`, absent here), so the
// engine stays the single validator. The `customization-actions.ts` ANY_VALUE precedent. I02 carried
// this defect forward by copying the row, and both are corrected together.
const STR_OR_LIST = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] } as const;

/** The I00 verbs, in append order. */
export function requisitionActions(h: RequisitionActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  const OBJ = { type: 'object' } as const;

  return [
    ctxAction(
      'requisition_upsert',
      'write:correctable:internal',
      'Create or edit a DRAFT requisition (the controlled internal-demand document that opens the procure-to-pay chain). D236: sourceSalesOrderLineId (create only) names the sales-order line whose backorder raised it; one requisition per source line, a second create answers the first. requesterId defaults to the caller; neededBy (ISO date) and urgency (normal | high | critical) are the header; each line carries an optional itemId (else a required description), qtyMilli (> 0, integer milli-units where 1000 = one whole unit), an optional uom (absent: the item main unit; another one counts with the factor its supplier or the item states, so 2 Karton of 12 are 24 pieces; an edit sends every line again, each stored one with its id from requisition_get: it keeps that id, and the factor it was written with (answered as uomFactor) unless its item, uom or preferredSupplierId changed. id null, or an id that no longer stands in the draft, is a new line, and so is a second line with the same id; when no line has an id member at all, they are matched by description, price and quantity), estimatedUnitCostRappen (>= 0, per uom; 0 is a free sample. Leave it out when nobody said a price: the line then takes price and currency from the supplier offer, else the item cost, else it is not known and reads null, never 0), an optional preferredSupplierId, and an optional taxCode (D236: the VAT code its ordered line carries, a purchase code or none; a sales code is tax_code_wrong_direction, an unknown one invalid_reference). A line is valued at what it will ORDER: 10 pieces from a supplier with a Palette of 144 answer lines[].order { needQty: 10, orderQty: 144, purchaseQty: 1, purchaseUnit, purchaseFactor, valueRappen } and estimatedTotalRappen is the Palette. The header total is the exact integer sum of the line estimates, null while a line has no price. Editing is refused once the requisition has left draft (invalid_transition). Posts nothing and emits no outward artifact.',
      ctxSchema(
        {
          id: STR,
          requesterId: STR,
          neededBy: STR,
          urgency: STR,
          costCenterId: STR,
          projectId: STR,
          description: STR,
          currency: STR,
          lines: REQUISITION_LINES,
          sourceSalesOrderLineId: STR,
          idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => requisitionUpsert(ctx, as(input)),
    ),
    ctxAction(
      'requisition_submit',
      'write:correctable:internal',
      'Submit a draft for approval. Every line is valued again at what it would order today, then the policy evaluator decides the required approvers: an estimate below requisitions.approval_threshold_rappen (default 1 Rappen, so today every positive estimate; 0 = no approval) auto-approves (status approved), otherwise it becomes pending_approval with an open approval task. A line nobody has a price for always asks for the approval (requisitions.unpriced_approval = always; by_limit counts it as 0). A line in a fraction of a unit is qty_not_convertible under requisitions.fractional_qty = refuse (default; e12). Submit of an already-pending or terminal document is invalid_transition; a line-less draft is invalid_line.',
      ctxSchema({ requisitionId: STR, idempotencyKey: STR }, ['requisitionId', 'idempotencyKey']),
      (ctx, input) => requisitionSubmit(ctx, as(input)),
    ),
    ctxAction(
      'requisition_approve',
      'write:correctable:internal',
      'Approve a pending requisition. Completes the named approval task (or the sole open one when taskId is omitted) and, once every required step is satisfied, moves the requisition to approved. Appends an immutable approval event. Refused not_an_approver when requisitions.approvers names members and the caller is not one, and self_approval for a governed seat approving what it raised or, under requisitions.self_approve = forbidden, a person approving their own request.',
      ctxSchema({ requisitionId: STR, taskId: STR, comment: STR, idempotencyKey: STR }, ['requisitionId', 'idempotencyKey']),
      (ctx, input) => requisitionApprove(ctx, as(input)),
    ),
    ctxAction(
      'requisition_reject',
      'write:correctable:internal',
      'Reject a pending requisition; reason is optional (D204). Status becomes rejected (terminal), all open approval tasks are closed, and an immutable approval event records the decision.',
      ctxSchema({ requisitionId: STR, taskId: STR, reason: STR, idempotencyKey: STR }, ['requisitionId', 'idempotencyKey']),
      (ctx, input) => requisitionReject(ctx, as(input)),
    ),
    ctxAction(
      'requisition_return',
      'write:correctable:internal',
      'Return a pending requisition to the requester for revision, with an optional comment (D204). Status returns to draft, open tasks are cancelled, and the requester can edit and re-submit; the prior approval events stay queryable. A request already ordered from in part (sent back by requisition_convert_to_po) is has_conversions: approve or reject the rest.',
      ctxSchema({ requisitionId: STR, taskId: STR, reason: STR, idempotencyKey: STR }, ['requisitionId', 'idempotencyKey']),
      (ctx, input) => requisitionReturn(ctx, as(input)),
    ),
    ctxAction(
      'requisition_convert_to_po',
      'write:correctable:outbound',
      'Convert selected open quantities of an approved (or partially converted) requisition into a D02 purchase order. lines is a list of { lineId, qtyMilli } where each qtyMilli is a positive whole-unit multiple (1000 = one unit) and must not exceed the line open quantity (over_conversion). supplierContactId overrides the lines preferred supplier (required when the selection has none in common). bySupplier (D236 ek-req-split) makes one PO per line preferred supplier in one step (supplierContactId then only covers lines without one; lines omitted = every open line in full). A fractional qtyMilli is qty_not_convertible unless requisitions.fractional_qty = round_up (the PO takes the next whole unit). createAs is draft | sent. Each ordered line carries its requisition line taxCode; taxCodes (D236, { requisitionLineId: code }) sets the code for this conversion only. With neither, the order decides (the item fill, else tax_code_required in a VAT-registered book, naming lineId and lineNo, writing nothing). The requisition becomes partially_converted while any open quantity remains, else converted, with an immutable conversion link back to the PO. An item line counts in main units, so 10 pieces from a supplier with a carton of 12 become 1 carton at the carton price (purchasing.need_rounding: whole_units, or loose for the exact quantity); purchaseOrders[].lines says needQty, orderQty and purchaseQty. The order keeps the currency and the stated price of the requisition. When the order would cost more than was approved and the limit asks for an approval, NOTHING is ordered: the answer is ok with purchaseOrderId null, purchaseOrders empty and returnedForApproval { approvedRappen (null: it was approved without a price), orderRappen, currency }, and the requisition is pending_approval at the new amount; tell the person both amounts. A request the limit approved is held against it again at today\'s rate. With createAs sent an order with a line nobody has a price for stays a draft: purchaseOrders[] says sent false and names the lines in unpricedLines. A line in a unit whose factor nobody states is unit_unknown_to_supplier (lineNo, unit): enter a supplier price or an item unit with that name.',
      ctxSchema(
        { requisitionId: STR, lines: REQUISITION_CONVERT_LINES, supplierContactId: STR, createAs: STR, bySupplier: BOOL, taxCodes: OBJ, idempotencyKey: STR },
        ['requisitionId', 'idempotencyKey'],
      ),
      (ctx, input) => requisitionConvertToPo(ctx, as(input)),
    ),
    ctxAction(
      'requisition_cancel',
      'write:correctable:internal',
      'Cancel a draft, pending or approved requisition that has no conversion yet (status cancelled). A requisition that already has any conversion is has_conversions and must be closed instead.',
      ctxSchema({ requisitionId: STR, reason: STR, idempotencyKey: STR }, ['requisitionId', 'idempotencyKey']),
      (ctx, input) => requisitionCancel(ctx, as(input)),
    ),
    ctxAction(
      'requisition_close',
      'write:correctable:internal',
      'Close a converted or partially-converted requisition (status closed): the demand is settled and no further conversion follows.',
      ctxSchema({ requisitionId: STR, idempotencyKey: STR }, ['requisitionId', 'idempotencyKey']),
      (ctx, input) => requisitionClose(ctx, as(input)),
    ),
    ctxAction(
      'requisition_get',
      'read',
      'Read one requisition: header, lines with open quantities, the full approval-event history, the open approval tasks, and the conversion links to any resulting purchase orders.',
      ctxSchema({ requisitionId: STR }, ['requisitionId']),
      (ctx, input) => requisitionGet(ctx, as(input)),
    ),
    ctxAction(
      'requisition_list',
      'read',
      'List requisitions with filters: status (one value or an array), requesterId, projectId, costCenterId, a neededBy date range (neededByFrom / neededByTo) and a free-text search q over number and description. Accepts a savedViewId (G00 saved-view seam). Ordered by number, newest first.',
      ctxSchema({
        status: STR_OR_LIST,
        requesterId: STR,
        projectId: STR,
        costCenterId: STR,
        neededByFrom: STR,
        neededByTo: STR,
        q: STR,
        savedViewId: STR,
      }),
      (ctx, input) => requisitionList(ctx, as(input)),
    ),
    ctxAction(
      'requisition_my_pending_approvals',
      'read',
      'The open approval tasks the CALLER may decide, each joined to its requisition header (number, requester, needed-by, urgency, estimated total): a task outside requisitions.approvers, or the caller own request under requisitions.self_approve = forbidden, is not listed. The approval inbox read, the same list Pendenzen shows. Accepts a savedViewId (G00 saved-view seam).',
      ctxSchema({ savedViewId: STR }),
      (ctx, input) => requisitionMyPendingApprovals(ctx, as(input)),
    ),
    // --- D236 Einkauf (REQ): demand and reorder ------------------------------------------------------
    ctxAction(
      'reorder_list',
      'read',
      'Nachbestellen (D236 ek-need-list): every stock item whose available quantity (on hand plus what is already on order on a draft or sent PO, ek-need-incoming) is below its reorder point, grouped by the supplier a reorder goes to (the newest supplier price, rank 1 once supplier ranks exist), with the need (suggestedQty) and what is ordered for it (orderQty in main units, orderPurchaseQty of purchaseUnit x purchaseFactor), the price per main unit (unitPriceRappen, exact in unitPriceMicro) and lineValueRappen. What is on order counts in main units; a framework agreement (only its call-offs count) and a direct delivery to a customer do not. totals is one sum per currency; estimatedTotalRappen is null when a group has several, or a line without a price (unpricedLines). Lines with no supplier come apart in unassigned. purchasing.reorder_to_max tops up to the maximum in order multiples; purchasing.reorder_by_location reads a point per location; with items.site_records on, a warehouse with its own reorder point, safety stock, minimum order or preferred supplier (item_site_set) gets its own line (warehouseId, warehouseName, levelQty = what it is filled up to, by purchasing.reorder_safety_stock), an empty value falls back to the item, and all other warehouses stay one line against the reorder point of the item; purchasing.buy_on_order leaves make-to-order items out. Dismissed items are hidden unless includeDismissed. Reads only.',
      ctxSchema({ supplierContactId: STR, includeDismissed: BOOL }),
      (ctx, input) => reorderList(ctx, as(input)),
    ),
    ctxAction(
      'po_draft_from_candidates',
      'write:correctable:internal',
      'Bestellung anlegen from the reorder list (D236 ek-need-list): one DRAFT purchase order per supplier and currency for the reorder lines, and one of its own for each warehouse with its own reorder values, received there, prices resolved by D02, never sent. supplierContactId limits it to one supplier group, itemIds to some items, quantities ({ itemId: wholeUnits }) overrides the need in main units; a supplier who sells per carton is still asked for whole cartons (purchasing.need_rounding); an item that goes into several drafts refuses quantities with invalid_input (several_orders): change the draft instead. lines answers needQty, orderQty and purchaseQty. nothing_to_reorder when no line with a supplier remains. A drafted line counts as incoming at once, so the list shrinks and a retry drafts nothing twice.',
      ctxSchema({ supplierContactId: STR, itemIds: ARR, quantities: OBJ, idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => poDraftFromCandidates(ctx, as(input)),
    ),
    ctxAction(
      'reorder_policy_set',
      'write:reversible:internal',
      'Set what Einkauf keeps beside an item reorder point (D236): maxQty and orderMultiple (ek-need-max, read under purchasing.reorder_to_max), a reorderPointQty per locationId (ek-need-location, read under purchasing.reorder_by_location), buyOnOrder (ek-need-mto, read under purchasing.buy_on_order) and dismissedUntil (an ISO date that hides the item from the reorder list; null shows it again). Whole units. The item own reorder point stays Lager master data and is never changed here. max_below_point when maxQty < reorderPointQty.',
      ctxSchema(
        { itemId: STR, locationId: STR, reorderPointQty: INT, maxQty: INT, orderMultiple: INT, buyOnOrder: BOOL, dismissedUntil: STR, idempotencyKey: STR },
        ['itemId', 'idempotencyKey'],
      ),
      (ctx, input) => reorderPolicySet(ctx, as(input)),
    ),
    ctxAction(
      'reorder_policy_list',
      'read',
      'The Einkauf reorder policies (D236): per item and location the point, maximum, multiple, make-to-order flag and dismissal. itemId narrows it to one item.',
      ctxSchema({ itemId: STR }),
      (ctx, input) => reorderPolicyList(ctx, as(input)),
    ),
    ctxAction(
      'procurement_run_due',
      'write:correctable:internal',
      'The Einkauf scheduler step (D236), run by the tick as the owner seat: under purchasing.reorder_auto = draft it drafts the reorder list, once per supplier and day, never sending anything (ek-need-auto); under purchasing.backorder_requisition it raises one draft requisition per short confirmed sales-order line, and under purchasing.buy_on_order one per line of an item marked make-to-order, each once per line (ek-use-backorder, ek-need-mto), in main units, at the supplier price per main unit and in its currency. With every key at its default it writes nothing. SELF-KEYED (no idempotencyKey): a re-run drafts and raises nothing twice.',
      ctxSchema({}),
      (ctx, input) => procurementRunDue(ctx, as(input)),
    ),
    // --- D236 Einkauf (REQ): requests for quotation (decision e10: a draft PO, linked) ---------------
    ctxAction(
      'po_alternative_create',
      'write:correctable:internal',
      'Ask another supplier for the same lines (D236 ek-rfq-alternatives, under purchasing.alternatives, off by default: alternatives_off). Copies a DRAFT purchase order lines into a new draft for supplierContactId (item lines priced by that supplier own price, the same goods in that supplier own unit: 2 cartons of 12 are 24 pieces) and links the two in one comparison group. It keeps the receiving place, so the purchase block of that warehouse is read again (item_blocked_for_purchase); overrideBlock with overrideReason lifts it for this request, by the rules of items.blocks.override, never what was granted on the first one. supplier_already_asked, alternatives_closed once one was ordered. Sends nothing.',
      ctxSchema({ poId: STR, supplierContactId: STR, ...LINE_BLOCK_OVERRIDE, idempotencyKey: STR }, ['poId', 'supplierContactId', 'idempotencyKey']),
      (ctx, input) => poAlternativeCreate(ctx, as(input)),
    ),
    ctxAction(
      'po_alternatives_compare',
      'read',
      'Compare the requests of one group line by line (D236 ek-rfq-compare): every member draft with its supplier and total in CHF base Rappen, and per line (by item, else by text) each offer unit price in CHF base per main unit of the item with the cheapest request named. An offer without a price has null amounts and is never the cheapest. An order with no alternatives answers an empty group.',
      ctxSchema({ poId: STR }, ['poId']),
      (ctx, input) => poAlternativesCompare(ctx, as(input)),
    ),
    ctxAction(
      'po_alternative_choose',
      'write:correctable:internal',
      'Close a comparison (D236 ek-rfq-compare, ek-rfq-close-others). mode whole (default): poId is the request to order; the other drafts are cancelled or kept per others (cancel | keep, default purchasing.alternatives_on_order = cancel). mode cheapest_per_line: every request keeps only the lines it is cheapest for, and a request left empty is cancelled. The chosen drafts stay drafts: a person sends them through po_send. alternatives_off, no_alternatives, alternatives_closed.',
      ctxSchema({ poId: STR, mode: STR, others: STR, idempotencyKey: STR }, ['poId', 'idempotencyKey']),
      (ctx, input) => poAlternativeChoose(ctx, as(input)),
    ),
    ctxAction(
      'po_rfq_list',
      'read',
      'The open comparison groups (D236 ek-rfq-compare), newest first, each in the po_alternatives_compare shape: the member drafts with supplier and CHF base total, and the lines with every offer and the cheapest named. includeClosed adds the groups already ordered.',
      ctxSchema({ includeClosed: BOOL }),
      (ctx, input) => poRfqList(ctx, as(input)),
    ),
  ];
}
