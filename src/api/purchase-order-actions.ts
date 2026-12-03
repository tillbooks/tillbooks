/**
 * D02's verbs (eight writes, four reads), defined here and spread into `ACTIONS` as one line
 * (the `salesOrderActions` / `stockActions` precedent), so several agents appending to the append-only
 * registry at once collide over a line rather than a block.
 *
 * NEW FILE, DISJOINT from A17's `purchase-actions.ts` (which owns the seven vendor-bill verbs): D02
 * adds to the purchasing area but does not touch A17's action file or its engine. Every verb is a thin
 * adapter over `core/purchase`'s D02 engine, which opens NO posting path (P3, all financial effect is
 * A17->A02 on the bill) and mints stock only through D01 `stock.move` (OP2). REST twins ride the shared
 * registry automatically, as for every other verb.
 *
 * NO verb here holds an `ActionInvoker`: the engine reaches A17 (read-only), D01 and A05 DIRECTLY,
 * never back through the dispatch, so there is no capability to launder. The helpers arrive as a
 * parameter, not an import, so the module graph stays acyclic: `registry.ts` imports this file and this
 * file must not import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { poUpsert, poSend, poCloseShort, poCancel, poRevise, poList, poGet, poOpenLines } from '../core/purchase/purchaseOrders.js';
import type { PoUpsertInput } from '../core/purchase/purchaseOrders.js';
import { poDraftFromSalesOrder } from '../core/purchase/poW3.js';
import { poAmendmentStart } from '../core/purchase/poAmendment.js';
import { filePoPdf, poRender } from '../core/purchase/poPdf.js';
import { poMail } from '../core/purchase/poMail.js';
import { poConfirmRecord, poReopen, poDelete, poDuplicate, poSubmit, poApprove, poOverdueScan, poLineSuggest } from '../core/purchase/poExtra.js';
import { receiptRecord } from '../core/purchase/receipts.js';
import { matchBill } from '../core/purchase/threeWayMatch.js';
import { supplierPriceUpsert, supplierPriceList } from '../core/purchase/supplierPrices.js';
import type { ActionKind } from './actionKind.js';

export interface PurchaseOrderActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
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

/** The purchase-order, receipt, match and supplier-price verbs, in append order. */
export function purchaseOrderActions(h: PurchaseOrderActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  // A PO line: an item line prices once through the supplier resolver (D02.7) unless an explicit
  // unitPriceRappen / unitPriceMicro is given, and its tax code goes through the D236 chokepoint (both
  // snapshotted). A free-text line needs a price. qty is a positive quantity (up to three decimals, D236).
  const NUM = { type: 'number' } as const;
  const PO_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: { itemId: STR, description: STR, qty: NUM, qtyMilli: INT, unitPriceRappen: INT, unitPriceMicro: INT, priceUnit: INT, taxCode: STR, projectId: STR, supplierSku: STR, expectedOn: STR, blanketLineId: STR, purchaseUnit: STR, purchaseFactor: INT },
    },
  } as const;
  // D236: the order header members (an edit: absent keeps, null clears).
  const PO_HEADER = {
    orderDate: STR, expectedOn: STR, supplierReference: STR, confirmedOn: STR, confirmedDeliveryOn: STR, confirmBy: STR,
    deliverToKind: STR, deliverToContactId: STR, deliverToText: STR, locationId: STR, paymentTermsDays: INT,
    incoterm: STR, incotermPlace: STR, shipVia: STR, headerText: STR, footerText: STR, ownerId: STR, projectId: STR, language: STR,
  };

  // A receipt line: which po_line arrived, and how much (a whole positive integer, never over the open qty).
  const RECEIPT_LINES = {
    type: 'array',
    items: { type: 'object', properties: { poLineId: STR, qty: INT }, required: ['poLineId', 'qty'] },
  } as const;

  return [
    ctxAction(
      'po_upsert',
      'write:correctable:internal',
      'Lege eine Bestellung an oder bearbeite sie: a purchase order (its OWN D02 document, reusing Pattern P7 on purchase_order.status, NOT an A10 document kind) on a C00 supplier contact with D00 item lines. Each item line is priced once via resolveSupplierPrice (latest supplier valid_from, else the item cost price) unless an explicit unitPriceRappen is given, and its expected tax code resolved once through A05 (H-VAT-TRACE), then snapshotted on the po_line. POSTS NOTHING and touches no stock: the financial effect stays on the A17 vendor bill (P3). A EUR order snapshots the CHF/txn fx_rate (H-FX). Passing poId edits an existing DRAFT (a sent PO is refused with invalid_transition; changes go through po_revise). A line may carry projectId, a B00 project tag for the B03 Projekterfolg (reporting only: it prices nothing; B03 reads it for accrued/committed purchase cost). A supplier that is not a C00 contact, or a line with an unknown itemId or projectId, is refused (invalid_reference); qty <= 0 is invalid_qty. D236: every line\'s VAT code goes through ONE chokepoint: an output or zero-rated (sales) code is tax_code_wrong_direction; in a VAT-registered book a line that ends without a code is tax_code_required (state none for keine MWST); an item line fills the purchase twin of the item code (items.purchase_line.fill), goods from a supplier without a Swiss MWST number take none and services BEZUG (purchasing.reverse_charge_default). A unit price may be given in micro units (unitPriceMicro, 1 Rappen = 10000) and per priceUnit pieces; the line amount is rounded once and its CHF base converted on the line totals. qty may carry three decimals (qtyMilli in thousandths); a fractional qty on a stock-tracked item is invalid_qty (fractional_stock_line). A new order without currency takes the supplier\'s currency (purchasing.price_currency); a supplier price in another currency converts at the order rate or is currency_mismatch. On an EDIT, lines absent keeps the stored lines, note:null clears the note, and the header members (orderDate, expectedOn, supplierReference, confirmedOn, confirmedDeliveryOn, confirmBy, deliverToKind own|location|customer, deliverToContactId, deliverToText, locationId, paymentTermsDays, incoterm (Incoterms 2020) and incotermPlace, shipVia, headerText, footerText, ownerId, projectId (fills lines without one), language de-CH|fr-CH|it-CH|en) follow absent keeps, null clears. A sent order is refused invalid_transition: it changes only through an amendment. D236 W3: kind blanket (purchasing.blankets, else setting_off; fixed at create) makes a Rahmenbestellung with a term validFrom/validTo: it is sent, then only called off, never received or billed. blanketId on a new order makes a call-off: same supplier (supplier_mismatch), a sent blanket (blanket_not_open), an order date inside the term (blanket_out_of_term), the blanket currency; each item line draws on the agreement line of its item (or blanketLineId) and takes the agreed price before the supplier price (priceSource blanket); a call-off above the remaining quantity answers warnings blanket_overrun, never a refusal. A line may carry purchaseUnit and purchaseFactor (purchasing.purchase_units, else setting_off): the quantity and price are per purchase unit, the receipt books qty x factor stock units; a supplier price row in a purchase unit fills them.',
      ctxSchema({ poId: STR, supplierContactId: STR, currency: STR, lines: PO_LINES, note: STR, ...PO_HEADER, kind: STR, validFrom: STR, validTo: STR, blanketId: STR, actor: STR, idempotencyKey: STR }, []),
      (ctx, input) => poUpsert(ctx, as(input)),
    ),
    ctxAction(
      'po_send',
      'write:correctable:outbound',
      'Sende die Bestellung an den Lieferanten (draft -> sent, P8 draft-gated): renders the order as a PDF in the supplier\'s language and FILES it once in E00 linked to the order (fileId), then STOPS. It returns { artifactRef, fileId, transmitted:false } and NEVER emails the supplier on its own: transmission needs the approval dial (Pattern P8/OP4). A zero-line PO cannot leave draft (no_lines); a non-draft PO is refused (invalid_transition); an order at or above purchasing.approval_threshold_rappen that is not approved is approval_required.',
      ctxSchema({ poId: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poSend(ctx, as(input), filePoPdf),
    ),
    ctxAction(
      'po_list',
      'read',
      'Liste die Bestellungen (P5): filter by status or supplier, D236 also by order date (from, to, inclusive YYYY-MM-DD), a text search q (number, supplier, supplier reference), overdue:true (sent, expected date passed), unconfirmed:true (sent, no confirmation, its confirm-by date reached or none), kind (order | blanket), blanketId (the call-offs of one blanket) and billingStatus (nothing_to_bill | to_bill | billed). Each row carries the number, status, currency, net, expected VAT and gross, order and expected date, billingStatus, overdue, unconfirmed and toSend. savedViewId support rides G00`s saved-view seam on the po customization surface.',
      ctxSchema({ status: STR, supplierContactId: STR, savedViewId: STR, from: STR, to: STR, q: STR, overdue: BOOL, unconfirmed: BOOL, billingStatus: STR, kind: STR, blanketId: STR }, []),
      (ctx, input) => poList(ctx, as(input)),
    ),
    ctxAction(
      'po_get',
      'read',
      'Lies eine Bestellung mit Positionen (bestellt / erhalten / verrechnet / offene Menge), ihren Wareneingängen und den 3-Way-Match-Sätzen. The one read that shows the whole PO -> receipt -> match chain for a single order.',
      ctxSchema({ poId: STR, savedViewId: STR }, ['poId']),
      (ctx, input) => poGet(ctx, as(input)),
    ),
    ctxAction(
      'receipt_record',
      'write:final:books',
      'AGENT-FIRST. Erfasse einen Wareneingang (voll oder teilweise) gegen eine gesendete Bestellung: writes a goods_receipt + lines and, for every stock-tracked line, mints ONE D01 receipt movement through stock.move (OP2, D02 never writes stock_movement itself), storing each stock_movement_id for 1:1 traceability. Each po_line.received_qty rises; when every line is fully received the PO advances sent -> received. The unit cost handed to D01 is the line`s CHF BASE cost (H-FX). Atomic and idempotent: over-receipt (qty over the open order qty) is PRE-CHECKED and refused with over_receipt (a refusal writes zero rows and moves zero stock), a D01 refusal rolls the whole receipt back, and a retry under the same idempotencyKey mints NOTHING a second time. Receiving against a draft/received/closed/cancelled PO is refused (invalid_transition). The intended agent loop is D01 low-stock -> supplier_price_list -> pre-filled po_upsert -> receipt.',
      ctxSchema({ poId: STR, locationId: STR, lines: RECEIPT_LINES, note: STR, actor: STR, idempotencyKey: STR }, ['poId', 'locationId']),
      (ctx, input) => receiptRecord(ctx, as(input)),
    ),
    ctxAction(
      'match_bill',
      'write:final:books',
      'Gleiche eine A17-Kreditorenrechnung 3-fach gegen die Bestellung und ihre Wareneingänge ab: compares, in CHF base Rappen, the value of goods RECEIVED-but-not-yet-billed at the PO`s own line prices against the bill`s base net, within a FIXED tolerance (2% or a CHF 1.00 floor, either passing). Within tolerance writes a matched po_match row, links the A17 bill_id, raises billed_qty (never above received_qty: no over-match) and, when the PO is fully billed, advances received -> closed. POSTS NOTHING: the bill`s expense/inventory + Vorsteuer posting is A17->A02 (P3), match_bill stores only the link. OVER tolerance BLOCKS auto-match: it PERSISTS a po_match row with status variance (the exception stays visible) and returns variance_exceeded. A user holding the `post` capability may pass override:true to force an overridden match (records overridden_by). Refusals: zero receipts -> nothing_received; a bill from a different supplier -> invalid_reference; the same bill matched twice -> already_matched. match_bill is EXCLUDED from automation (a variance override is a human judgment).',
      ctxSchema({ poId: STR, billId: STR, override: BOOL, actor: STR, idempotencyKey: STR }, ['poId', 'billId']),
      (ctx, input) => matchBill(ctx, as(input)),
    ),
    ctxAction(
      'po_open_lines',
      'read',
      'Liste die offenen Mengen / Lieferrückstände (P5): every PO line with received_qty < qty on a SENT PO, with open_qty = qty - received_qty. An agent polls this to chase a supplier after a partial delivery. An empty list is not an error.',
      ctxSchema({ supplierContactId: STR, savedViewId: STR }, []),
      (ctx, input) => poOpenLines(ctx, as(input)),
    ),
    ctxAction(
      'po_close_short',
      'write:final:internal',
      'Schliesse die Restmenge einer Bestellung (sent -> closed): waives the remaining open quantity of a partially received PO. The backorder is explicitly waived, never silently dropped; the PO keeps all its rows (H-AUDIT). A non-sent PO is refused (invalid_transition).',
      ctxSchema({ poId: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poCloseShort(ctx, as(input)),
    ),
    ctxAction(
      'po_cancel',
      'write:correctable:internal',
      'Storniere eine Bestellung (draft|sent -> cancelled): ONLY while nothing has been received. A cancelled PO keeps its rows (H-AUDIT, documents are trail, not trash) and the reason (D236). A sent order answers stornoToSupplier:true and transmitted:false: the Storno reaches the supplier only through the dial; its Storno PDF is filed once in E00 beside the sent PDF (stornoFileId, D236 ek-po-cancel). Cancelling a PO with any receipt is refused with has_receipts (use po_close_short instead); a non-draft/sent PO is refused (invalid_transition).',
      ctxSchema({ poId: STR, reason: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poCancel(ctx, as(input), filePoPdf),
    ),
    ctxAction(
      'po_revise',
      'write:correctable:internal',
      'Revidiere eine gesendete Bestellung als Änderung (D236 ek-amd-revise, the I01 facade): a sent or received order is NEVER sent back to draft; this opens the ONE open I01 amendment of the order (or returns the one already open, reused:true), so every change of a sent order is a versioned amendment (po_amendment_update_lines, _preview, _apply). Answers { poId, amendmentId, reused }. A draft, closed or cancelled order is invalid_transition; an order with nothing open is nothing_open. Idempotent.',
      ctxSchema({ poId: STR, reason: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poRevise(ctx, as(input), poAmendmentStart),
    ),
    ctxAction(
      'supplier_price_upsert',
      'write:correctable:internal',
      'Erfasse einen Lieferantenpreis (append-only Historie nach valid_from): persists a supplier_item_price row (supplierContactId -> C00, itemId -> D00, supplierSku?, priceRappen, currency, validFrom, leadTimeDays?), mirroring D00`s price-list discipline. po_upsert pre-fills each line`s price (and derives expected_on from the longest lead time) from resolveSupplierPrice. A supplier that is not a C00 contact or an unknown itemId is refused (invalid_reference); priceRappen < 0 is refused. D236 ek-line-unit: purchaseUnit (a label such as Karton) and purchaseFactor (stock units per purchase unit) price the row per purchase unit (purchasing.purchase_units, else setting_off).',
      ctxSchema({ supplierContactId: STR, itemId: STR, supplierSku: STR, priceRappen: INT, currency: STR, validFrom: STR, leadTimeDays: INT, purchaseUnit: STR, purchaseFactor: INT, actor: STR, idempotencyKey: STR }, ['supplierContactId', 'itemId', 'priceRappen', 'validFrom']),
      (ctx, input) => supplierPriceUpsert(ctx, as(input)),
    ),
    ctxAction(
      'supplier_price_list',
      'read',
      'Liste die Lieferantenpreise (P5): the append-only price history for a supplier/item filter. When BOTH a supplier and an item are named, the ONE effective resolved price at `at` (including the item-cost fallback with source:item_cost) rides the read, so an agent can price a reorder in one call.',
      ctxSchema({ supplierContactId: STR, itemId: STR, at: STR }, []),
      (ctx, input) => supplierPriceList(ctx, as(input)),
    ),
    // --- D236 Einkauf, slice PO: the new purchase-order verbs ---
    ctxAction(
      'po_render',
      'read',
      'Zeichne die Bestellung als PDF (D236 ek-send-pdf): the order in the supplier\'s language (its language, else the supplier\'s, else de-CH) as base64, a READ that files nothing. po_send files the PDF of a sent order once.',
      ctxSchema({ poId: STR }, ['poId']),
      (ctx, input) => poRender(ctx, as(input)),
    ),
    ctxAction(
      'po_confirm_record',
      'write:reversible:internal',
      'Erfasse die Auftragsbestätigung des Lieferanten (D236 ek-po-supplier-ref): supplierReference (his number), confirmedOn (default today) and confirmedDeliveryOn, also after the order was sent. A fact about his answer, never a status and never a change of the commitment. A cancelled order is invalid_transition. Idempotent.',
      ctxSchema({ poId: STR, supplierReference: STR, confirmedOn: STR, confirmedDeliveryOn: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poConfirmRecord(ctx, as(input)),
    ),
    ctxAction(
      'po_reopen',
      'write:correctable:internal',
      'Setze eine abgeschlossene Bestellung wieder auf gesendet (D236 ek-po-reopen, closed -> sent) when a late delivery arrives. Needs the setting purchasing.allow_reopen (off: setting_off) and a reason (reason_required), kept in the revision trail. Only a closed order with open quantity (nothing_open otherwise).',
      ctxSchema({ poId: STR, reason: STR, actor: STR, idempotencyKey: STR }, ['poId', 'reason']),
      (ctx, input) => poReopen(ctx, as(input)),
    ),
    ctxAction(
      'po_delete',
      'write:final:erase',
      'Lösche einen versehentlichen Bestellentwurf (D236 ek-list-delete): only a DRAFT that nothing refers to (no receipt, match, version, revision or file: po_linked), and only with the setting purchasing.allow_delete_draft (off: setting_off). Everything else is cancelled, never deleted.',
      ctxSchema({ poId: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poDelete(ctx, as(input)),
    ),
    ctxAction(
      'po_duplicate',
      'write:correctable:internal',
      'Kopiere eine Bestellung als neuen Entwurf (D236 ek-list-duplicate), for the same supplier or another (supplierContactId). Item lines re-resolve their price today; free-text lines keep their typed price; for another supplier the VAT codes are filled again. Answers the new order (draftedPoId) and duplicatedFromPoId.',
      ctxSchema({ poId: STR, supplierContactId: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poDuplicate(ctx, as(input)),
    ),
    ctxAction(
      'po_submit',
      'write:correctable:internal',
      'Reiche eine Bestellung zur Freigabe ein (D236 ek-po-approval): a draft whose net CHF total reaches purchasing.approval_threshold_rappen waits (approvalStatus pending) until po_approve. An order below the threshold is approval_not_required.',
      ctxSchema({ poId: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poSubmit(ctx, as(input)),
    ),
    ctxAction(
      'po_approve',
      'write:correctable:internal',
      'Gib eine eingereichte Bestellung frei oder lehne sie ab (D236 ek-po-approval): decision approve (default) or reject. Needs the post right (the money right) in the engine. Only a pending draft (invalid_transition otherwise).',
      ctxSchema({ poId: STR, decision: STR, reason: STR, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poApprove(ctx, as(input)),
    ),
    ctxAction(
      'po_overdue_scan',
      'write:reversible:internal',
      'Finde überfällige Lieferungen (D236 ek-send-reminder): every sent order whose expected date has passed. With purchasing.overdue_event on, ONE order per call is reported once per expected date as po.overdue (overduePoId; remaining says how many wait, call again); off, it is a read. Idempotent.',
      ctxSchema({ actor: STR, idempotencyKey: STR }, []),
      (ctx, input) => poOverdueScan(ctx, as(input)),
    ),
    ctxAction(
      'po_line_suggest',
      'read',
      'Zeige, was eine Bestellposition übernehmen würde, bevor sie gespeichert ist (D236 ek-line-price-show, ek-line-vat): the supplier price (unitPriceMicro, its currency and source supplier | item_cost), lead time, supplier SKU and the VAT code the chokepoint would fill, for a supplier and an item (or none, a free-text line).',
      ctxSchema({ supplierContactId: STR, itemId: STR, currency: STR, qty: { type: 'number' }, at: STR }, ['supplierContactId']),
      (ctx, input) => poLineSuggest(ctx, as(input)),
    ),
    // --- D236 Einkauf (slice D): the order mailed to the supplier ---
    ctxAction(
      'po_mail',
      'write:final:outbound',
      'Maile die Bestellung an den Lieferanten (D236 ek-send-mail, US-D02.54), through the same send as an Auftragsbestätigung: what leaves is the FILED paper of the order\'s current state: the order (po_send filed it), an amendment after po_amendment_apply (revision > 1, filed here once) or, for a cancelled order that was sent, its Storno (document order | amendment | storno). A draft, or a cancelled order that never left, is invalid_transition. P8-gated (pass confirmed=true or enable the workspace dial: needs_confirmation), to email or else the supplier\'s address (none: needs_supplier_email), over the wired relay (none: needs_email_config or needs_email_transport; a refusing relay: email_send_failed; a throw leaves send_outcome_unknown for that key). Every outcome is a G05 dispatch row. On success transmitted true, sentTo, fileId, and the order keeps mailedAt and mailedTo. Idempotent per order and key: a replay transmits nothing. POSTS NOTHING.',
      ctxSchema({ poId: STR, email: STR, confirmed: BOOL, actor: STR, idempotencyKey: STR }, ['poId']),
      (ctx, input) => poMail(ctx, as(input)),
    ),
    // --- D236 Einkauf (W3PO): drop shipment ---
    ctxAction(
      'po_draft_from_sales_order',
      'write:correctable:internal',
      'Entwirf eine Streckenbestellung aus einem Auftrag (D236 ek-drop-order, purchasing.dropship, else setting_off): ONE draft purchase order to supplierContactId for the open quantity of the confirmed sales order\'s item lines (or soLineIds), delivered straight to the customer (deliverToKind customer, the order\'s contact), each line linked to its sales line. Prices and VAT codes resolve as on po_upsert. A receipt on this order moves NO stock: it marks the sales line delivered (its Leistungsdatum is the delivery day) so D03 can invoice it; its reversal takes the delivery back. Lines already on another drop-ship order are left out; nothing left is nothing_open. A draft or cancelled sales order is invalid_transition. Posts nothing. Idempotent.',
      ctxSchema({ salesOrderId: STR, supplierContactId: STR, soLineIds: { type: 'array', items: STR }, dropship: BOOL, actor: STR, idempotencyKey: STR }, ['salesOrderId', 'supplierContactId']),
      (ctx, input) => poDraftFromSalesOrder(ctx, as(input), (c, i) => poUpsert(c, i as PoUpsertInput)),
    ),
  ];
}
