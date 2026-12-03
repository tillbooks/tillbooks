/**
 * D03's eleven verbs, defined here and spread into `ACTIONS` as one line (the `quoteActions` /
 * `stockActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * Eight writes are the fulfilment lifecycle (order create / from_quote / confirm / cancel / invoice;
 * delivery note create / issue / render); three reads are the list, the detail, and the backorder
 * queue. Every verb is a thin adapter over `core/sales`'s D03 engine, which opens NO posting path
 * (invoicing delegates to A10 `createDocument`, P3) and mints stock only through D01 `stock.move`
 * (OP2). REST twins ride the shared registry automatically, as for every other verb.
 *
 * NO verb here holds an `ActionInvoker`: the engine reaches A10, D01 and E00 DIRECTLY, never back
 * through the dispatch, so there is no capability to launder. As with `quote-actions.ts`, the helpers
 * arrive as a parameter rather than an import, so the module graph stays acyclic: `registry.ts`
 * imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  createSalesOrder,
  salesOrderFromQuote,
  confirmSalesOrder,
  cancelSalesOrder,
  salesOrderInvoice,
  updateSalesOrder,
  closeSalesOrderRemainder,
  reverseDeliveryNote,
  salesOrderHistory,
  duplicateSalesOrder,
  holdSalesOrder,
  releaseSalesOrder,
  notifyDeliveryNote,
  listSalesOrders,
  getSalesOrder,
  listBackorders,
  createDeliveryNote,
  issueDeliveryNote,
  renderDeliveryNote,
  renderSalesOrder,
  sendSalesOrder,
  salesOrderYearEndAccruals,
} from '../core/sales/index.js';
import type { ActionKind } from './actionKind.js';

export interface SalesOrderActionHelpers {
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

/** The sales-order and delivery-note verbs, in append order. */
export function salesOrderActions(h: SalesOrderActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  // An order line: an item line is priced once through D00 and tax-resolved once through the item
  // A05 default (both snapshotted); a free-text line needs `unitPriceMinor`. Quantities are thousandths.
  const SO_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        itemId: STR,
        description: STR,
        quantityMilli: INT,
        unitPriceMinor: INT,
        taxCode: STR,
        // D235 W0 (US-D03.12): a service line's own Leistungsdatum or period, which the invoice states.
        supplyDate: STR,
        supplyPeriodEnd: STR,
        ancillary: {
          type: 'boolean',
          description:
            'D235 W1 (US-D03.24): a shipping or packing charge. It stores no VAT code: each invoice gives it the codes of the goods it bills, split in proportion to their net amounts across rates (MWSTG Art. 19 Abs. 4), and the setting sales_orders.shipping_billed_on bills it whole with the first invoice of goods (default) or a share on each.',
        },
        fillFromItem: {
          type: 'boolean',
          description:
            'D00 S1: fill this line from its item (needs itemId). Price at the line date (else the document date, else today) for the document contact, the item VAT code and text, per the setting items.line.fill; what the call states wins. Refused: item_archived, item_draft, item_not_sold, tax_code_required (while VAT-registered), price_required (items.line.fill name_only), tax_code_wrong_direction (a code that is not a sales code), archived_tax_code (an inactive code), currency_mismatch. Absent: the line is written as before.',
        },
      },
    },
  } as const;

  // A delivery-note line: which so_line ships, and how much (thousandths, a whole multiple of 1000
  // for a stock item). Absent, the note defaults to every stock line's undelivered qty.
  const DN_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: { soLineId: STR, qty: INT },
      required: ['soLineId', 'qty'],
    },
  } as const;

  // D235 W1 (US-D03.18, US-D03.21): the order's header, carried to its Lieferschein and its invoice.
  const HEADER = {
    customerReference: { type: 'string', description: "The customer's own order number (at most 100 characters), printed on the Lieferschein and the invoice note." },
    deliveryAddress: { type: 'string', description: "A delivery address other than the contact's, as typed lines (at most 500 characters), printed on the Lieferschein." },
    paymentTermsDays: { type: ['integer', 'null'], description: "The order's Zahlungsfrist in days (0 to 365): an invoice from this order falls due that many days after its issue. Absent or null: the contact's terms, else the workspace default." },
    intro: { type: 'string', description: 'The header text carried onto the invoice (a quote raised into this order carries its own).' },
    outro: { type: 'string', description: 'The footer text carried onto the invoice.' },
    shipPolicy: { type: ['string', 'null'], description: "D235 W4 (US-D03.28): this order's own ship policy, partial or complete, over the setting delivery_notes.ship_policy; null: the setting." },
  } as const;

  // D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel on a Lieferschein, printed when filled.
  const SHIPPING = {
    carrier: { type: ['string', 'null'], description: 'The carrier (at most 100 characters), e.g. Post or DHL.' },
    trackingNumber: { type: ['string', 'null'], description: 'The tracking number (at most 100 characters).' },
    trackingUrl: { type: ['string', 'null'], description: 'The tracking link, an http or https address (at most 500 characters).' },
    packages: { type: ['integer', 'null'], description: 'The number of parcels, 1 to 999.' },
    weightGrams: { type: ['integer', 'null'], description: 'The weight in whole grams, 1 to 1000000.' },
  } as const;

  return [
    ctxAction(
      'sales_order_create',
      'write:correctable:internal',
      'Lege einen Auftrag an: a sales order on a C00 contact with D00 item lines. Each item line is priced once through D00 (contact list, segment list, item base) and its tax code resolved once through the item A05 default, then both are snapshotted as literals on the so_line (the freeze, H-VAT-TRACE). POSTS NOTHING and touches no stock: a sales order is a confirmed demand, not a document. A set line (an item with components, D00 S4a) is refused set_not_deliverable until set delivery is built; quote or invoice a set directly. A EUR order snapshots the CHF/txn fx_rate for the H-FX trace. An order with zero lines is a legal draft (confirm refuses an empty order); a foreign contact/item id is refused (invalid_reference / unknown_item).',
      ctxSchema(
        {
          contactId: STR,
          lines: SO_LINES,
          currency: STR,
          quoteId: STR,
          expectedOn: STR,
          notes: STR,
          actor: STR,
          idempotencyKey: STR,
          ...HEADER,
        },
        [],
      ),
      (ctx, input) => createSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_from_quote',
      'write:correctable:internal',
      'Wandle eine angenommene Offerte in einen Auftrag um: copies the accepted C02 quote\'s FROZEN lines (item, qty, price, tax_code travel unchanged, the VAT trace) into a new draft order linked by quote_id: every required line plus the picked options, or only the listed positions. The quote becomes converted in the same step. Idempotent and single-order: the same conversion again returns the FIRST order, never a second. A quote that already became an invoice, an A10 order or another order is refused (already_converted, naming the target; the way out is duplicate_document); a quote that is neither accepted nor converted is refused (quote_not_accepted).',
      ctxSchema({ quoteId: STR, positions: { type: 'array', items: INT }, idempotencyKey: STR }, ['quoteId']),
      (ctx, input) => salesOrderFromQuote(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_confirm',
      'write:final:internal',
      'Bestätige einen Auftrag (draft -> confirmed): snapshots stock allocation. Every non-stock (service, free-text) line is auto-delivered on confirmation with NO stock movement, which is what makes it invoiceable without a delivery note; a stock line gets backorder_qty = max(0, ordered - D01 on-hand). A pure-service order advances straight to delivered, a mixed order to partially_delivered, an all-stock order stays confirmed. An empty order is refused (no_lines); a non-draft order is refused (invalid_transition).',
      ctxSchema({ salesOrderId: STR, idempotencyKey: STR }, ['salesOrderId']),
      (ctx, input) => confirmSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_cancel',
      'write:correctable:internal',
      'Storniere einen Auftrag (draft|confirmed -> cancelled): keeps open-order lists honest. An order with any ISSUED delivery note is refused with has_deliveries, because shipped goods come back only through an explicit D01 return movement, never by erasing the order (H-AUDIT).',
      ctxSchema(
        {
          salesOrderId: STR,
          idempotencyKey: STR,
          reason: { type: 'string', description: 'D235 W1 (US-D03.23): an optional reason (at most 500 characters), an entry of the setting sales_orders.cancel_reasons or free text, recorded with who and when.' },
        },
        ['salesOrderId'],
      ),
      (ctx, input) => cancelSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_invoice',
      'write:correctable:internal',
      'Erstelle eine Rechnung aus einem Auftrag (P8, lands as an A11 DRAFT): collects the delivered-but-uninvoiced qty (including confirm-time auto-delivered service lines) and delegates to A10 createDocument (type invoice). D03 mints NO journal entry and stores no totals: A11 -> A02 own the posting at issue (P3). Each invoiced portion is one so_line_invoice link row, so a line invoiced across two partial invoices carries two rows; the invoiceable remainder is pre-checked, so a fully-invoiced line writes ZERO rows and returns nothing_to_invoice. NO DOUBLE-BILLING. D235 W4: an order on hold (setting sales_orders.allow_hold = on) is refused order_on_hold.',
      ctxSchema(
        {
          salesOrderId: STR,
          actor: STR,
          idempotencyKey: STR,
          lines: {
            type: 'array',
            description:
              'D235 W1 (US-D03.26, inv-subset): bill only these order lines, each at most its open quantity (refused exceeds_order); quantityMilli absent bills the line\'s whole open quantity. Absent: every billable line. The open quantity is delivered minus invoiced, or ordered minus invoiced under the setting sales_orders.invoicing_policy = ordered.',
            items: { type: 'object', properties: { soLineId: STR, quantityMilli: INT }, required: ['soLineId'] },
          },
        },
        ['salesOrderId'],
      ),
      (ctx, input) => salesOrderInvoice(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_create',
      'write:correctable:internal',
      'Erstelle einen Lieferschein: drafts a delivery note for a confirmed order`s stock-tracked lines from one D01 location. With no explicit lines it defaults to each line`s undelivered qty; an explicit line may ship less (a partial). Issues nothing and moves no stock. Over-delivery (qty over the outstanding remainder) is refused with over_delivery naming the outstanding qty; a zero/fractional qty is refused (invalid_qty). D235 W4: under ship policy complete (the order\'s shipPolicy, else the setting delivery_notes.ship_policy) a note must ship every open stock line in full from a location that covers it all, else incomplete_delivery (shortSoLineIds, uncoveredItemIds); an order on hold is refused order_on_hold (setting sales_orders.allow_hold = on). carrier, trackingNumber, trackingUrl, packages and weightGrams record the parcel, printed on the Lieferschein when filled.',
      ctxSchema(
        { salesOrderId: STR, locationId: STR, lines: DN_LINES, idempotencyKey: STR, ...SHIPPING },
        ['salesOrderId', 'locationId'],
      ),
      (ctx, input) => createDeliveryNote(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_issue',
      'write:final:statutory',
      'Liefere aus (P8, stock leaves the shelf): issues a drafted delivery note. Mints ONE D01 issue movement per line through stock.move (OP2, D03 never writes stock_movement itself), stores each stock_movement_id, raises delivered_qty and advances the order (partially_delivered / delivered). Atomic and idempotent: over-delivery and insufficient stock are pre-checked (a refusal writes zero rows), a D01 refusal rolls the whole note back, and a retry re-issues nothing. carries actor for the audit trail. shippedOn (YYYY-MM-DD, the issue day by default, never after it) is the ship day the invoice states as the Leistungsdatum. D235 W4: the parcel fields may be set or corrected at issue; an order on hold is refused order_on_hold.',
      ctxSchema({ deliveryNoteId: STR, actor: STR, idempotencyKey: STR, shippedOn: STR, ...SHIPPING }, ['deliveryNoteId']),
      (ctx, input) => issueDeliveryNote(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_render',
      'write:final:derived',
      'Drucke / lade den Lieferschein (local artifact, OP4): renders the Lieferschein PDF for an ISSUED note, files it in E00 (entity_kind delivery_note) and locks OR 958f retention off the shipment date. The PDF carries NO VAT statement (a delivery note is a Beleg, not a taxable document; MWST arises on the A11 invoice). Idempotent: a re-render returns the existing E00 document, one Beleg per note. A draft note is refused (not_issued). The OSS core renders and files, then STOPS; emailing it is cloud-tier. D235 W4 (US-D03.31): under the setting delivery_notes.show_prices = net the first render prints net unit prices, net amounts and a net total, never a VAT amount or inkl. MWST; the parcel prints when filled.',
      ctxSchema(
        {
          deliveryNoteId: STR,
          deliveryNoteIds: {
            type: 'array',
            items: STR,
            description: 'D235 W4 (US-D03.31, slip-bulk): render a selection (1 to 100 notes), each as its own Beleg through the one-note path; the answer lists per note its artifactDocumentId or its refusal (notes[], rendered, refused), one refusal never stops the others. Replaces deliveryNoteId.',
          },
          idempotencyKey: STR,
        },
        [],
      ),
      (ctx, input) => renderDeliveryNote(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_list',
      'read',
      'Liste die Aufträge (P5): filter by status, contact, from and to (the order date, YYYY-MM-DD, inclusive), expectedBefore (the Liefertermin on or before that day; an order naming none is left out) and toInvoice (true: something open to invoice; false: nothing). A malformed day is refused invalid_input. Each row carries the number, status, currency, order date and expected delivery date, the customer\'s order number, totalMinor (as the invoice of the whole order would post it), paymentStatus (open, partly_paid, paid; null while no invoice is issued), toInvoice and its delivery notes (number, status, ship day). format csv adds the rows as a semicolon CSV (csv, mime, filename). A saved view (savedViewId, G00) carries every filter.',
      ctxSchema({ status: STR, contactId: STR, savedViewId: STR, from: STR, to: STR, expectedBefore: STR, toInvoice: { type: 'boolean' }, format: STR }, []),
      (ctx, input) => listSalesOrders(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_get',
      'read',
      'Lies einen Auftrag mit Positionen (ordered / delivered / invoiced / backorder qty), seinen Lieferscheinen und den verknüpften Rechnungen. The one read that shows the whole order -> delivery -> invoice chain for a single order. savedViewId is the G00 coverage seam over the delivery_note kind (its custom-field columns surface in the order detail).',
      ctxSchema(
        {
          salesOrderId: STR,
          savedViewId: STR,
          includeMargin: { type: 'boolean', description: 'D235 W4 (US-D03.22, ord-margin): add margin (per line the net amount in the base currency minus the item cost price times the quantity, null without a cost price; totalMinor, complete, currency). The cost prices need the item-cost right (read_books, as item_sales_summary): without it margin is null and costsVisible false.' },
        },
        ['salesOrderId'],
      ),
      (ctx, input) => getSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_backorders',
      'read',
      'Liste die Lieferrückstände (P5): every order line with backorder_qty > 0, joined against current D01 on-hand so you see which backorders are coverable now. An agent can poll this after a D02 receipt to trigger a second delivery. An empty list is not an error.',
      ctxSchema({}, []),
      (ctx, input) => listBackorders(ctx, as(input)),
    ),
    // D235 W1 (US-D03.34, acct-accrual; owner decision 24.11.2026): the year-end Abgrenzung of delivered, uninvoiced
    // goods, proposed; A38's accrual_create drafts it, a person posts it.
    ctxAction(
      'sales_order_year_end_accruals',
      'read',
      "Propose the year-end Abgrenzung of goods delivered and not yet invoiced at closingDate (YYYY-MM-DD) when sales_orders.year_end_accrual is propose (default off answers no proposals): per confirmed order (a draft or cancelled order is left out; an order on hold is still proposed, onHold true) and revenue account, the quantity delivered by the date (Lieferscheine shipped on or before it and not reversed by then; a line delivered at confirm from its confirm day; charge lines are never accrued) minus the quantity on posted invoices and credit notes dated on or before it and not cancelled by then, at the line's net price, as accrued_income on sales_orders.year_end_accrual_account (default 1300). Net, no VAT code. Each proposal carries the ready accrual_create input (with balanceAccount); A38 creates it as a draft, a person posts it and A38 reverses it the day after. One accrual per order, account and period: a draft or posted one is named in existingAccrual (accrualId when its amount is the proposal's, staleAccrual when it differs: discard or reverse it and re-accrue by hand) and then accrualCreate is null; the idempotencyKey carries the amount, so a create replays. A foreign-currency order is listed under skipped. The order lines (description, open quantity, unit price) need read_sales as well: without it every proposal carries lines [] and linesOmitted is true. A read: nothing is written or posted.",
      ctxSchema({ closingDate: STR }, ['closingDate']),
      (ctx, input) => salesOrderYearEndAccruals(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_update',
      'write:correctable:internal',
      'Korrigiere einen Auftrag (D235 W1, US-D03.19, US-D03.20). A DRAFT takes the create whitelist: contactId, currency, the header fields and lines; named lines replace the draft lines, and a line naming its soLineId keeps its frozen price and VAT code unless the call states new ones. A CONFIRMED order changes only under the setting sales_orders.edit_after_confirm = remainder (default locked: refused invalid_transition): the header fields, an existing line\'s quantityMilli by soLineId (never below what is delivered or invoiced: below_fulfilled) and new lines (no soLineId); contact and currency stay. The backorder snapshot is re-taken and the status re-derived. POSTS NOTHING. A cancelled order is refused invalid_transition; an update naming no field answers the order.',
      ctxSchema(
        {
          salesOrderId: STR,
          contactId: STR,
          currency: STR,
          expectedOn: STR,
          notes: STR,
          ...HEADER,
          lines: { type: 'array', items: { type: 'object', properties: { ...SO_LINES.items.properties, soLineId: STR } } },
          idempotencyKey: STR,
        },
        ['salesOrderId'],
      ),
      (ctx, input) => updateSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_close_remainder',
      'write:correctable:internal',
      'Streiche den offenen Rest eines Auftrags (D235 W1, US-D03.20, Rest streichen): every open line\'s quantity falls to what was delivered (or committed to an invoice, when more), the struck quantity is kept as closedQty, and reason (required, at most 500 characters) is recorded with who and when. The remainder leaves the backorder list and is never invoiced. POSTS NOTHING, moves no stock. A draft or cancelled order is refused invalid_transition, as is an order with nothing delivered (cancel it instead); an order with nothing open answers unchanged.',
      ctxSchema({ salesOrderId: STR, reason: STR, idempotencyKey: STR }, ['salesOrderId', 'reason']),
      (ctx, input) => closeSalesOrderRemainder(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_reverse',
      'write:final:statutory',
      'Storniere einen ausgegebenen Lieferschein (D235 W1, US-D03.27): for goods that never left. One D01 return movement per line through stock.move CANCELS the line\'s issue movement (it names the issue and carries no cost; J03 values the book as if the goods never left) and puts the stock back, the order line\'s delivered quantity falls, and the note stays as a Beleg with status reversed (storniert), its number and its filed PDF, with reason (required, at most 500 characters), who and when. Refused already_invoiced once the quantity is on an ISSUED invoice (then credit it), counted_since_issue when a committed count of the item and location was frozen on or after the delivery (setting sales_orders.reverse_after_count, default refuse; a single case passes allowAfterCount:true with a required overrideReason, audited as override_counted_since_issue and written onto the return movement; booked after a count, through the setting or the override, the answer carries the warning counted_since_issue); a draft or already reversed note is refused invalid_transition. The order status re-derives.',
      ctxSchema({ deliveryNoteId: STR, reason: STR, allowAfterCount: BOOL, overrideReason: STR, idempotencyKey: STR }, ['deliveryNoteId', 'reason']),
      (ctx, input) => reverseDeliveryNote(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_history',
      'read',
      'Lies den Verlauf eines Auftrags (D235 W1, US-D03.23): oldest first, created, confirmed, each Lieferschein delivered and reversed, each linked invoice or credit note moving (draft, issued, cancelled, paid), the remainder struck and the cancellation, each with actor, time and, where one was given, the reason. Read from the records the order path writes.',
      ctxSchema({ salesOrderId: STR }, ['salesOrderId']),
      (ctx, input) => salesOrderHistory(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_duplicate',
      'write:correctable:internal',
      'Kopiere einen Auftrag (D235 W1, US-D03.19): a new DRAFT for the same customer or the contactId named. Item lines are re-priced through D00 for that customer today with the item VAT code; free-text and charge lines keep text, price and code; texts, terms and notes travel, the customer order number and the delivery address do not, nothing delivered or billed. POSTS NOTHING.',
      ctxSchema({ salesOrderId: STR, contactId: STR, idempotencyKey: STR }, ['salesOrderId']),
      (ctx, input) => duplicateSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_render',
      'write:final:derived',
      'Drucke die Auftragsbestätigung (D235 W2, US-D03.30): renders the order through the G05 template kind order_confirmation (its footer text and language; none set: the shipped layout), titled Auftragsbestätigung, never Rechnung, with prices and VAT exactly as the invoice of the whole order would compute them (totals: netMinor, taxMinor, grossMinor). A DRAFT order answers a preview (filed false, preview.base64) and files nothing. A confirmed or later order is filed in E00 on the order (entity_kind sales_order, OR 958f retention) once per content: the same content returns the filed paper (newVersion false) whatever template is the default by then; after an edit a NEW version is filed and the old one stays (versions counts them). POSTS NOTHING. A cancelled order is refused invalid_transition.',
      ctxSchema(
        {
          salesOrderId: STR,
          idempotencyKey: STR,
          kind: {
            type: 'string',
            description: 'D235 W4 (US-D03.30, ord-proforma): order_confirmation (default) or proforma. proforma needs the setting sales_orders.proforma = on (else invalid_state, reason proforma_off): titled Proformarechnung, keine Rechnung, net prices and the net total, NO VAT amount; it answers the PDF (preview.base64) and files nothing.',
          },
        },
        ['salesOrderId'],
      ),
      (ctx, input) => renderSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_send',
      'write:final:outbound',
      'Versende die Auftragsbestätigung per E-Mail (D235 W2, US-D03.30), through the same send as an invoice: P8-gated (pass confirmed=true or enable the workspace dial: needs_confirmation), to email or else the contact\'s address (none: needs_customer_email), over the wired relay (none: needs_email_config or needs_email_transport; a refusing relay: email_send_failed). The version that leaves is the filed one (sales_order_render\'s rule). Every outcome is a G05 dispatch row. A draft order is refused invalid_transition. On success transmitted true, sentTo, and the event sales_order.sent. Idempotent per order and key: a replay transmits nothing.',
      ctxSchema({ salesOrderId: STR, email: STR, confirmed: { type: 'boolean' }, idempotencyKey: STR }, ['salesOrderId']),
      (ctx, input) => sendSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_hold',
      'write:correctable:internal',
      'Halte einen Auftrag an (D235 W4, US-D03.35): only under the setting sales_orders.allow_hold = on (default off: refused invalid_state, reason hold_off). reason (required, at most 500 characters) is recorded with who and when, on the order and in the audit trail. While held, delivery_note_create, delivery_note_issue and sales_order_invoice refuse order_on_hold. POSTS NOTHING and changes no quantity; an issued Lieferschein stays issued. A cancelled, delivered or invoiced order, or one already on hold, is refused invalid_state.',
      ctxSchema({ salesOrderId: STR, reason: STR, idempotencyKey: STR }, ['salesOrderId', 'reason']),
      (ctx, input) => holdSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_release',
      'write:correctable:internal',
      'Gib einen angehaltenen Auftrag frei (D235 W4, US-D03.35): clears the hold, with its own required reason (at most 500 characters) recorded with who and when, on the order and in the audit trail. Under sales_orders.allow_hold = off refused invalid_state (reason hold_off); an order not on hold is refused invalid_state. POSTS NOTHING.',
      ctxSchema({ salesOrderId: STR, reason: STR, idempotencyKey: STR }, ['salesOrderId', 'reason']),
      (ctx, input) => releaseSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_notify',
      'write:final:outbound',
      'Sende die Versandmeldung zu einem ausgegebenen Lieferschein (D235 W4, US-D03.29), through the same send as an invoice: only under the setting delivery_notes.notify_customer = on (default off: invalid_state, reason notify_off); P8-gated (pass confirmed=true or enable the workspace dial: needs_confirmation), to email or else the contact\'s address (none: needs_customer_email), over the wired relay (none: needs_email_config or needs_email_transport; a refusing relay: email_send_failed). What leaves is the FILED Lieferschein (filed first through delivery_note_render\'s one path, read back from E00); the subject names the note and the tracking number, the PDF the tracking link. A draft note is refused not_issued. Every outcome is a G05 dispatch row. Idempotent per note and key: a replay transmits nothing. POSTS NOTHING.',
      ctxSchema({ deliveryNoteId: STR, email: STR, confirmed: { type: 'boolean' }, idempotencyKey: STR }, ['deliveryNoteId']),
      (ctx, input) => notifyDeliveryNote(ctx, as(input)),
    ),
  ];
}
