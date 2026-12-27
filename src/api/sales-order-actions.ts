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
  unconfirmSalesOrder,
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
  setDeliveryShipping,
  proposeOrderDates,
  salesOrderPickingList,
  callOffSalesAgreement,
  closeSalesAgreement,
  listSalesAgreements,
  saveSalesAgreement,
  itemSubstituteList,
  itemSubstituteSet,
  customerDaysLeftList,
  customerDaysLeftSet,
  setOrderDates,
  reserveLots,
  deliveryLots,
  renderSalesOrder,
  sendSalesOrder,
  salesOrderYearEndAccruals,
} from '../core/sales/index.js';
import type { ActionKind } from './actionKind.js';
import { DELIVERY_QUANTITY, LINE_BLOCK_OVERRIDE, LINE_DISCOUNT, LINE_STAMPS, PAYMENT_TERMS_RULE } from './nested-schemas.js';
import { CUSTOMER_REASON, OVERRIDE_CUSTOMER } from './customer-standing-inputs.js';
import { withNestedFieldSetting } from './input-boundary.js';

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

  // US-D03.37 (D349): the day asked for and the day promised, apart.
  const DAY = { type: ['string', 'null'] } as const;
  const WANTED_ON = { ...DAY, description: 'US-D03.37: the day the customer asked for (YYYY-MM-DD; null clears it), beside expectedOn, the day we promise. Needs the setting sales_orders.wanted_date (else setting_off).' } as const;
  const LINE_DAYS = {
    promisedOn: { ...DAY, description: "US-D03.37: the line's own promised day (YYYY-MM-DD; null: the line follows the order's expectedOn). It decides whose turn it is for the goods. Needs the setting sales_orders.line_dates (else setting_off)." },
    wantedOn: { ...DAY, description: 'US-D03.37: the day the customer asked for this line. Needs both settings, sales_orders.wanted_date and sales_orders.line_dates.' },
  } as const;

  // An order line: an item line is priced once through D00 and tax-resolved once through the item
  // A05 default (both snapshotted); a free-text line needs `unitPriceMinor`. Quantities are thousandths.
  const SO_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        ...LINE_STAMPS,
        itemId: STR,
        soLineId: { type: ['string', 'null'], description: 'The line id a read answered: an update rewrites that line, a create may carry it and makes a new one.' },
        description: STR,
        quantityMilli: INT,
        unitPriceMinor: INT,
        discount: LINE_DISCOUNT,
        taxCode: STR,
        // D235 W0 (US-D03.12): a service line's own Leistungsdatum or period, which the invoice states.
        supplyDate: STR,
        supplyPeriodEnd: STR,
        ...LINE_DAYS,
        ancillary: {
          type: 'boolean',
          description:
            'D235 W1 (US-D03.24): a shipping or packing charge. It stores no VAT code: each invoice gives it the codes of the goods it bills, split in proportion to their net amounts across rates (MWSTG Art. 19 Abs. 4), and the setting sales_orders.shipping_billed_on bills it whole with the first invoice of goods (default) or a share on each.',
        },
        // D00 G1 (US-D00.37): the line's unit, under items.units = on.
        unit: { type: 'string', description: 'D00 G1 (US-D00.37): the unit this line is in (a unit of the item, items.units on); default the item sales unit, else its stock unit. A fill stamps unit, unitNum and unitDen and prices in that unit: a price row in the unit, else the stock-unit price converted exactly. Refused: setting_off (items.units off), unit_factor_invalid (a unit the item does not know), unit_conversion_inexact (a quantity or price that does not convert exactly).' },
        fillFromItem: {
          type: 'boolean',
          description:
            'D00 S1: fill this line from its item (needs itemId). Price at the line date (else the document date, else today) for the document contact, the item VAT code and text, per the setting items.line.fill; what the call states wins. Refused: item_archived, item_draft, item_not_sold, tax_code_required (while VAT-registered), price_required (items.line.fill name_only), tax_code_wrong_direction (a code that is not a sales code), archived_tax_code (an inactive code), currency_mismatch. Absent: the line is written as before.',
        },
        filledFromItemAt: STR,
        sourceLinePosition: { type: ['integer', 'null'] },
        ...LINE_BLOCK_OVERRIDE,
      },
    },
  } as const;

  // A delivery-note line: which so_line ships, and how much (thousandths, a whole multiple of 1000
  // for a stock item). Absent, the note defaults to every stock line's undelivered qty.
  const DN_LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        soLineId: STR,
        ...DELIVERY_QUANTITY,
        lotId: { type: 'string', description: 'The lot the line takes, for an item followed by lot.' },
        serialId: { type: 'string', description: 'The serial number the line takes; then the quantity is one unit.' },
      },
      required: ['soLineId'],
    },
  } as const;

  // D235 W1 (US-D03.18, US-D03.21): the order's header, carried to its Lieferschein and its invoice.
  const HEADER = {
    title: { type: 'string', description: 'What the order is about, printed on the confirmation and carried onto the invoice as its title.' },
    customerReference: { type: 'string', description: "The customer's own order number (at most 100 characters), printed on the Lieferschein and the invoice note." },
    deliveryAddress: { type: 'string', description: "A delivery address other than the contact's, as typed lines (at most 500 characters), printed on the Lieferschein." },
    paymentTermsDays: { type: ['integer', 'null'], description: "The order's Zahlungsfrist in days (0 to 365): an invoice from this order falls due that many days after its issue. Absent or null: the contact's terms, else the workspace default." },
    paymentTermsRule: PAYMENT_TERMS_RULE,
    intro: { type: 'string', description: 'The header text carried onto the invoice (a quote raised into this order carries its own).' },
    outro: { type: 'string', description: 'The footer text carried onto the invoice.' },
    shipPolicy: { type: ['string', 'null'], description: "D235 W4 (US-D03.28): this order's own ship policy, partial or complete, over the setting delivery_notes.ship_policy; null: the setting." },
  } as const;

/** US-D03.54: the one answer to `charge_day_required`. */
const CHARGE_DAY = {
  type: ['string', 'null', 'object'],
  additionalProperties: { type: ['string', 'null'] },
  description:
    'US-D03.54: the Leistungsdatum of a shipping or packing charge that is still open from an earlier invoice (credited, cancelled or left off): one of the choices of the refusal charge_day_required, null for no day of its own. Where the open charge has several VAT codes, one day per code: { "UST81": "2023-12-20", "UST26": "2024-01-15" }; choices[].taxCodes says which day each code can state. Never guess it: ask the person, because the day sets the VAT rate.',
} as const;

  // D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel on a Lieferschein, printed when filled.
  const SHIPPING = {
    carrier: { type: ['string', 'null'], description: 'The carrier (at most 100 characters), e.g. Post or DHL.' },
    trackingNumber: { type: ['string', 'null'], description: 'The tracking number (at most 100 characters).' },
    trackingUrl: { type: ['string', 'null'], description: 'The tracking link, an http or https address (at most 500 characters).' },
    packages: { type: ['integer', 'null'], description: 'The number of parcels, 1 to 999.' },
    weightGrams: { type: ['integer', 'null'], description: 'The weight in whole grams, 1 to 1000000.' },
  } as const;

  const SALES_ORDER_CREATE_INPUT = ctxSchema(
        {
          contactId: STR,
          lines: SO_LINES,
          currency: STR,
          quoteId: STR,
          expectedOn: STR,
          wantedOn: WANTED_ON,
          notes: STR,
          actor: STR,
          overrideReason: CUSTOMER_REASON,
          idempotencyKey: STR,
          ...HEADER,
        },
        [],
      );
  const SALES_ORDER_UPDATE_INPUT = ctxSchema(
        {
          salesOrderId: STR,
          contactId: STR,
          currency: STR,
          expectedOn: STR,
          wantedOn: WANTED_ON,
          notes: STR,
          ...HEADER,
          lines: { type: 'array', items: { type: 'object', properties: { ...SO_LINES.items.properties, soLineId: STR } } },
          allowMoreThanFree: BOOL,
          allowMoreThanAgreed: BOOL,
          overrideCustomer: OVERRIDE_CUSTOMER,
          overrideReason: STR,
          expectedVersion: { type: 'string', description: 'US-D03.51: the version read with the order (sales_order_get). When the order was changed since, nothing is written and the answer is order_changed: read it again. Left out, the change is made on the order as it is now.' },
          idempotencyKey: STR,
        },
        ['salesOrderId'],
      );
  return [
    ctxAction(
      'sales_order_create',
      'write:correctable:internal',
      'Lege einen Auftrag an: a sales order on a C00 contact with D00 item lines. Each item line is priced once through D00 (contact list, segment list, item base) and its tax code resolved once through the item A05 default, then both are snapshotted as literals on the so_line (the freeze, H-VAT-TRACE). POSTS NOTHING and touches no stock: a sales order is a confirmed demand, not a document. A set line (an item with components, D00 S4a) is refused set_not_deliverable until set delivery is built; quote or invoice a set directly. A EUR order snapshots the CHF/txn fx_rate for the H-FX trace. An order with zero lines is a legal draft (confirm refuses an empty order); a foreign contact/item id is refused (invalid_reference / unknown_item).',
      SALES_ORDER_CREATE_INPUT,
      (ctx, input) => withNestedFieldSetting(ctx, 'sales_order_create', SALES_ORDER_CREATE_INPUT, input, () => createSalesOrder(ctx, as(input))),
    ),
    ctxAction(
      'sales_order_from_quote',
      'write:correctable:internal',
      'Wandle eine angenommene Offerte in einen Auftrag um: copies the accepted C02 quote\'s FROZEN lines (item, qty, price, tax_code travel unchanged, the VAT trace) into a new draft order linked by quote_id: every required line plus the picked options, or only the listed positions. The quote becomes converted in the same step. Idempotent and single-order: the same conversion again returns the FIRST order, never a second. A quote that already became an invoice, an A10 order or another order is refused (already_converted, naming the target; the way out is duplicate_document); a quote that is neither accepted nor converted is refused (quote_not_accepted).',
      ctxSchema({ quoteId: STR, positions: { type: 'array', items: INT }, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['quoteId']),
      (ctx, input) => salesOrderFromQuote(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_confirm',
      'write:correctable:internal',
      'Bestätige einen Auftrag (draft -> confirmed): snapshots stock allocation. Every non-stock (service, free-text) line is auto-delivered on confirmation with NO stock movement, which is what makes it invoiceable without a delivery note; a stock line gets backorder_qty = max(0, ordered - D01 on-hand). A pure-service order advances straight to delivered, a mixed order to partially_delivered, an all-stock order stays confirmed. An empty order is refused (no_lines); a non-draft order is refused (invalid_transition).',
      ctxSchema({ salesOrderId: STR, allowMoreThanFree: BOOL, overrideCustomer: OVERRIDE_CUSTOMER, overrideReason: STR, idempotencyKey: STR }, ['salesOrderId']),
      (ctx, input) => confirmSalesOrder(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_unconfirm',
      'write:correctable:internal',
      'Nimm die Bestätigung eines Auftrags zurück (US-D03.56, confirmed -> draft): the order is a draft again, its service lines are no longer delivered and the goods it promised are free. Only while nothing followed the confirmation; otherwise refused confirmation_followed and nothing is written, with reason and followedBy naming what stands on it: delivery_note (any on record, a reversed one too), invoice (any document billed from it on record, a draft and a cancelled one too; a deleted draft does not count), purchase (a direct delivery or a request raised for it), accrual, remainder_closed, confirmation_paper (the Auftragsbestätigung was filed or sent). A draft or cancelled order is refused invalid_transition. The number, the reasons given and the history stay; confirming again asks for the reason again. Moves no stock and posts nothing.',
      ctxSchema({ salesOrderId: STR, idempotencyKey: STR }, ['salesOrderId']),
      (ctx, input) => unconfirmSalesOrder(ctx, as(input)),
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
          overrideReason: CUSTOMER_REASON,
          idempotencyKey: STR,
          lines: {
            type: 'array',
            description:
              'D235 W1 (US-D03.26, inv-subset): bill only these order lines, each at most its open quantity (refused exceeds_order); quantityMilli absent bills the line\'s whole open quantity. Absent: every billable line. The open quantity is delivered minus invoiced, or ordered minus invoiced under the setting sales_orders.invoicing_policy = ordered.',
            items: { type: 'object', properties: { soLineId: STR, quantityMilli: INT }, required: ['soLineId'] },
          },
          chargeDay: CHARGE_DAY,
        },
        ['salesOrderId'],
      ),
      (ctx, input) => salesOrderInvoice(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_create',
      'write:correctable:internal',
      'Erstelle einen Lieferschein: drafts a delivery note for a confirmed order`s stock-tracked lines from one D01 location. With no explicit lines it defaults to each line`s undelivered qty; an explicit line may ship less (a partial). Issues nothing and moves no stock. Over-delivery (qty over the outstanding remainder, an order line named on several lines counted together) is refused with over_delivery naming the outstanding qty; an item followed by lot or serial number names lotId or serialId per line, else lot_required or serial_required with the choices on the shelf (setting delivery_notes.lot_pick = first_expired takes what expires first by itself, one line per lot). Lots named for the order line (sales_order_reserve_lots) are taken first under either setting, goods named for other orders never by themselves; named goods that lie at another place are refused reserved_lot_elsewhere with the places. a zero/fractional qty is refused (invalid_qty). D235 W4: under ship policy complete (the order\'s shipPolicy, else the setting delivery_notes.ship_policy) a note must ship every open stock line in full from a location that covers it all, else incomplete_delivery (shortSoLineIds, uncoveredItemIds); an order on hold is refused order_on_hold (setting sales_orders.allow_hold = on). carrier, trackingNumber, trackingUrl, packages and weightGrams record the parcel, printed on the Lieferschein when filled.',
      ctxSchema(
        { salesOrderId: STR, locationId: STR, lines: DN_LINES, shippedOn: { type: 'string', description: 'US-D03.53: the ship day (YYYY-MM-DD, never after today), kept on the draft; the issue takes it when it names none.' }, idempotencyKey: STR, ...SHIPPING },
        ['salesOrderId', 'locationId'],
      ),
      (ctx, input) => createDeliveryNote(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_issue',
      'write:final:statutory',
      'Liefere aus (P8, stock leaves the shelf): issues a drafted delivery note. Mints ONE D01 issue movement per line through stock.move (OP2, D03 never writes stock_movement itself), stores each stock_movement_id, raises delivered_qty and advances the order (partially_delivered / delivered). Atomic and idempotent: over-delivery and insufficient stock are pre-checked (a refusal writes zero rows), a D01 refusal rolls the whole note back, and a retry re-issues nothing. carries actor for the audit trail. shippedOn (YYYY-MM-DD, by default the day the draft was made with, else the issue day; never after it) is the ship day the invoice states as the Leistungsdatum; one more than delivery_notes.ship_day_days back answers the warning ship_day_old (otherVatRate says that another VAT rate applied then), or is refused under delivery_notes.old_ship_day = refuse. A lot with fewer days left than the customer needs (customer_days_left_set) answers the warning lot_short_dated, or is refused under delivery_notes.days_left = refuse. Goods of a lot a person named for another order are refused lot_reserved_for_other with the orders that hold them, or warned under stock.lot_reserved_for_other = warn. D235 W4: the parcel fields may be set or corrected at issue; an order on hold is refused order_on_hold. invoice true (US-D03.39, setting sales_orders.deliver_and_invoice = on) also drafts the invoice in the same transaction, exactly as sales_order_invoice without lines does, and answers invoiceId; when the invoice is refused nothing is delivered. The invoice stays a draft.',
      ctxSchema({ deliveryNoteId: STR, actor: STR, idempotencyKey: STR, shippedOn: STR, invoice: { type: 'boolean', description: 'US-D03.39: also draft the invoice, in the same act (needs sales_orders.deliver_and_invoice = on).' }, chargeDay: CHARGE_DAY, overrideBlock: BOOL, overrideReason: STR, allowOldShipDay: { type: 'boolean', description: 'US-D03.49: book a ship day far back once under delivery_notes.old_ship_day = refuse, with overrideReason.' }, allowShortDated: { type: 'boolean', description: 'US-D03.55: send a lot with fewer days left than this customer needs once under delivery_notes.days_left = refuse, with overrideReason; a person with override_item_block only.' }, allowReservedLot: { type: 'boolean', description: 'US-J01.22: send goods of a lot named for another order once under stock.lot_reserved_for_other = refuse, with overrideReason; a person with override_item_block only.' }, ...SHIPPING }, ['deliveryNoteId']),
      (ctx, input) => issueDeliveryNote(ctx, as(input)),
    ),
    // US-D03.50: the parcel number is often known only after the goods were booked out.
    ctxAction(
      'delivery_note_set_shipping',
      'write:correctable:internal',
      'Trage das Paket nach (US-D03.50): set or correct carrier, trackingNumber, trackingUrl, packages and weightGrams of a draft or issued delivery note; a field left out stays, null clears it. Moves no stock. A PDF that was already filed stays as filed (filedBefore true); the number stands on the note and in the delivery notice. A reversed or cancelled note is refused invalid_transition.',
      ctxSchema({ deliveryNoteId: STR, idempotencyKey: STR, ...SHIPPING }, ['deliveryNoteId']),
      (ctx, input) => setDeliveryShipping(ctx, as(input)),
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
          preview: { type: 'boolean', description: 'US-D03.50: for a DRAFT note, answer its PDF marked as a draft (preview.base64), to pack from. Files nothing.' },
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
      'Lies einen Auftrag mit Positionen (ordered / delivered / invoiced / backorder qty), seinen Lieferscheinen und den verknüpften Rechnungen. The one read that shows the whole order -> delivery -> invoice chain for a single order. While lots are reserved (stock.lot_reservation), an open line of an item with lots also has lots (lotId, number, expiry, qty in main units, from named or planned, and short with its reason where a named lot does not give all of it) and withoutLot. savedViewId is the G00 coverage seam over the delivery_note kind (its custom-field columns surface in the order detail).',
      ctxSchema(
        {
          salesOrderId: STR,
          savedViewId: STR,
          includeMargin: { type: 'boolean', description: 'D235 W4 (US-D03.22, ord-margin): add margin (per line the net amount in the base currency minus the item cost price times the quantity in the stock unit, null without a cost price, or without a rate on an order in another currency; totalMinor, complete, currency). The cost prices need the item-cost right (read_books, as item_sales_summary): without it margin is null and costsVisible false.' },
        },
        ['salesOrderId'],
      ),
      (ctx, input) => getSalesOrder(ctx, as(input)),
    ),
    // US-D03.44 (row lg-use-dn-lot): what lies at a place for the lines followed by lot or serial number, and what would go first.
    ctxAction(
      'delivery_note_lots',
      'read',
      'Welche Charge geht raus (US-D03.44): for the open lines of an order whose item is followed by lot or serial number, the choices at one location that may leave today (never on hold, expired, archived or scrapped), the one that expires first on top, and suggested, the lots a note would take by itself. lineQty and qty in suggested are thousandths of the order line`s unit; qty of a choice is whole stock units. missingQty is what the choices do not cover. The lots named for the line come first (named: main units of them), namedForOthers is what of a choice is named for other orders and never suggested, elsewhere the named goods that lie at another place. warnings names a lot in suggested with fewer days left than this customer needs (lot_short_dated): only a lot named for the line. Pass suggested on as lines of delivery_note_create (lotId, serialId). An order without such lines answers an empty list.',
      ctxSchema({ salesOrderId: STR, locationId: STR }, ['salesOrderId', 'locationId']),
      (ctx, input) => deliveryLots(ctx, as(input)),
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
      "Propose the year-end Abgrenzung of goods delivered and not yet invoiced at closingDate (YYYY-MM-DD) when sales_orders.year_end_accrual is propose (default off answers no proposals): per confirmed order (a draft or cancelled order is left out; an order on hold is still proposed, onHold true) and revenue account, the quantity delivered by the date (Lieferscheine shipped on or before it and not reversed by then; a line delivered at confirm from its confirm day; charge lines are never accrued) minus the quantity on posted invoices and credit notes dated on or before it and not cancelled by then, at the line's net price, as accrued_income on sales_orders.year_end_accrual_account (default 1300). Net, no VAT code. Each proposal carries the ready accrual_create input (with balanceAccount); A38 creates it as a draft, a person posts it and A38 reverses it the day after. One accrual per order, account and period: a draft or posted one is named in existingAccrual (accrualId when its amount is the proposal's, staleAccrual when it differs: discard or reverse it and re-accrue by hand) and then accrualCreate is null; the idempotencyKey carries the amount, so a create replays. A foreign-currency order is listed under skipped, and an order of an erased customer as contact_erased (only what an invoice after the closing date bills is still proposed; accruals names the order's live accruals that no proposal names). The order lines (description, open quantity, unit price) need read_sales as well: without it every proposal carries lines [] and linesOmitted is true. A read: nothing is written or posted.",
      ctxSchema({ closingDate: STR }, ['closingDate']),
      (ctx, input) => salesOrderYearEndAccruals(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_update',
      'write:correctable:internal',
      'Korrigiere einen Auftrag (D235 W1, US-D03.19, US-D03.20). A DRAFT takes the create whitelist: contactId, currency, the header fields and lines; named lines replace the draft lines, and a line naming its soLineId keeps its frozen price and VAT code unless the call states new ones. A CONFIRMED order changes only under the setting sales_orders.edit_after_confirm = remainder (default locked: refused invalid_transition): the header fields, an existing line\'s quantityMilli by soLineId (never below what is delivered or invoiced: below_fulfilled) and new lines (no soLineId); contact and currency stay. The backorder snapshot is re-taken and the status re-derived. POSTS NOTHING. A cancelled order is refused invalid_transition; an update naming no field answers the order.',
      SALES_ORDER_UPDATE_INPUT,
      (ctx, input) => withNestedFieldSetting(ctx, 'sales_order_update', SALES_ORDER_UPDATE_INPUT, input, () => updateSalesOrder(ctx, as(input))),
    ),
    ctxAction(
      'sales_order_set_dates',
      'write:correctable:internal',
      'Setze nur die Termine eines Auftrags (D349, US-D03.37): wantedOn (the day the customer asked for), expectedOn (the day we promise) and per line, by soLineId, promisedOn and wantedOn; a day left out stays, null clears it. Works on a draft and on every order that is not cancelled, also while sales_orders.edit_after_confirm is locked: a day carries no price and no quantity, posts nothing and is not the Leistungsdatum. The promised day decides whose turn it is for the goods, so the backlogs are taken again. Needs sales_orders.wanted_date, sales_orders.line_dates or sales_orders.date_proposal (all off by default, else setting_off). Refused: unknown_line, invalid_input naming the field, order_changed with expectedVersion, invalid_transition on a cancelled order.',
      ctxSchema(
        {
          salesOrderId: STR,
          wantedOn: WANTED_ON,
          expectedOn: { ...DAY, description: 'The day we promise the order (YYYY-MM-DD; null clears it).' },
          lines: { type: 'array', items: { type: 'object', properties: { soLineId: STR, ...LINE_DAYS }, required: ['soLineId'] } },
          expectedVersion: STR,
          idempotencyKey: STR,
        },
        ['salesOrderId'],
      ),
      (ctx, input) => setOrderDates(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_reserve_lots',
      'write:correctable:internal',
      'Reserviere Chargen für eine Auftragsposition (US-J01.20): name the lots one line of a confirmed order gets, with qty in whole main units still to come. The list replaces the named lots of the line; an empty list releases them. No automatic pick takes named goods for another order. Answers line: need, named, planned, withoutLot (main units) and lots, each named or planned. Warnings: lot_too_short (fewer days left than this customer needs), expires_before_due, displaces_planned (other orders lose planned goods). Refused: setting_off (stock.lot_reservation or stock.reservation is off), invalid_transition (draft or cancelled order), tracking_not_applicable (the item has no lots), lot_item_mismatch, lot_not_free with its reason, more_than_open, insufficient_stock with available and the orders that hold the rest, unit_conversion_inexact. Posts nothing and moves no goods.',
      ctxSchema(
        {
          soLineId: STR,
          lots: { type: 'array', items: { type: 'object', properties: { lotId: STR, qty: { type: 'integer', minimum: 1, description: 'Whole main units still to come from this lot.' } }, required: ['lotId', 'qty'] } },
          idempotencyKey: STR,
        },
        ['soLineId', 'lots', 'idempotencyKey'],
      ),
      (ctx, input) => reserveLots(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_propose_dates',
      'read',
      'Schlage einen Liefertermin vor, der sich halten lässt (D349, US-D03.38): for each open line the first day on which its whole open quantity is free to the end, after everything other orders were promised, plus sales_orders.handling_days (calendar days); lines of one item never count on the same goods. day answers the whole order, null while one line has none. A line without a day says reason (short with missingQty, or direct_delivery) and ifOrderedToday (today plus the lead time of the preferred supplier): never promise that day. ifInspected: only when goods in inspection are accepted. notCounted names late arrivals and arrivals without a day. Writes nothing and reserves nothing: take a day over with sales_order_set_dates. Needs sales_orders.date_proposal = on (off by default, else setting_off).',
      ctxSchema({ salesOrderId: STR }, ['salesOrderId']),
      (ctx, input) => proposeOrderDates(ctx, input),
    ),
    ctxAction(
      'sales_order_picking_list',
      'read',
      'Lies eine Rüstliste für mehrere Aufträge (US-D03.41): places[] in walking order, each with its items once (qty in whole stock units, with lot, last day or serial number) and, per item, which order gets how many (orders[]). Takes salesOrderIds (1 to 100) and, to stay in one part of the store, warehouseId or locationId (a place with everything inside it). What expires first is taken first; lots on hold or past their day and reserved serial numbers are never listed. The order promised earliest is served first, among the orders named: an order left out of the call holds nothing back, except goods of a lot a person named for it. A line takes its own named lots first; missing[] with reason reserved_lot_elsewhere says that they lie outside the places asked for; warnings names one with fewer days left than its customer needs (lot_short_dated). missing[] names what is not there, leftOut[] the orders that are not on the list (draft, cancelled, on_hold, nothing_open). format: pdf adds the paper as preview.base64. Writes nothing, reserves nothing, moves no goods: delivery_note_create and delivery_note_issue do. Needs sales_orders.picking_list = on (off by default, else setting_off).',
      ctxSchema({ salesOrderIds: { type: 'array', items: STR, minItems: 1, maxItems: 100 }, warehouseId: STR, locationId: STR, format: { type: 'string', enum: ['pdf'] } }, ['salesOrderIds']),
      (ctx, input) => salesOrderPickingList(ctx, input),
    ),
    ctxAction(
      'item_substitute_list',
      'read',
      'Lies, was für einen Artikel einspringen kann (US-D03.42): substitutes[] with kind (substitute or successor), the days it is offered and free, the quantity in its own stock unit that nobody else was promised on the day asked (on, today by default); freeIfInspected counts goods in inspection too, both are null for an item that keeps no stock. item is the item itself with the same figures. An item that names this one both ways is in the list as well. notOffered[] says why another is left out (not_yet, over, archived, not_sold, blocked). Swaps nothing: tell the person what is free and put the item they choose on the line with sales_order_update, where it is priced as every line. Needs items.substitutes = on (off by default, else setting_off).',
      ctxSchema({ itemId: STR, on: STR }, ['itemId']),
      (ctx, input) => itemSubstituteList(ctx, input),
    ),
    ctxAction(
      'item_substitute_set',
      'write:reversible:internal',
      'Setze, was für einen Artikel einspringen kann (US-D03.42): replaces the whole list of itemId with substitutes [{ itemId, kind, bothWays, validFrom, validTo }], first choice first, at most 20; [] empties it. kind is substitute (default) or successor (the item that follows this one). bothWays: true lets each stand in for the other, never for a successor. Refused: substitute_cycle (the item itself, successors that lead back to it, or more than five in a row), substitute_not_sold (archived, not sold or blocked for sale), invalid_input. The answer carries previous, the list before: send it again to go back. Changes no price, no stock and no order. Needs items.substitutes = on (off by default, else setting_off).',
      ctxSchema(
        {
          itemId: STR,
          substitutes: {
            type: 'array',
            items: { type: 'object', properties: { itemId: STR, kind: { type: 'string', enum: ['substitute', 'successor'] }, bothWays: BOOL, validFrom: { type: ['string', 'null'] }, validTo: { type: ['string', 'null'] } }, required: ['itemId'] },
          },
          idempotencyKey: STR,
        },
        ['itemId', 'substitutes', 'idempotencyKey'],
      ),
      (ctx, input) => itemSubstituteSet(ctx, input),
    ),
    ctxAction(
      'customer_days_left_list',
      'read',
      'Lies, wie viele Tage Ware für einen Kunden noch haltbar sein muss (US-D03.55): daysLeft[] with contactId, itemId (null: every item without a row of its own) and days; contactId narrows it to one customer. Needs delivery_notes.days_left = warn or refuse (off by default, else setting_off).',
      ctxSchema({ contactId: STR }, []),
      (ctx, input) => customerDaysLeftList(ctx, input),
    ),
    ctxAction(
      'customer_days_left_set',
      'write:reversible:internal',
      'Setze, wie viele Tage Ware für einen Kunden bei der Lieferung noch haltbar sein muss (US-D03.55): days 0 to 3650 for contactId, for all items or for one (itemId, an item followed by lot; its own number wins, 0 frees it). days null takes the number away; days has to be said. While it stands, a lot with fewer days left on the day it leaves is not taken by itself and not on a picking list; delivery_note_issue answers lot_short_dated, or refuses it under delivery_notes.days_left = refuse. A lot without a last day is never judged. The answer carries previous: send it again to go back. Changes no stock and no price. Needs delivery_notes.days_left = warn or refuse (off by default, else setting_off).',
      ctxSchema({ contactId: STR, itemId: { type: ['string', 'null'] }, days: { type: ['integer', 'null'] }, idempotencyKey: STR }, ['contactId', 'idempotencyKey']),
      (ctx, input) => customerDaysLeftSet(ctx, input),
    ),
    ctxAction(
      'sales_agreement_list',
      'read',
      'Lies Abrufaufträge (D350, US-D03.43): what customers agreed to take over time. Without agreementId the list (contactId, open: true or false narrow it) with openLines, the lines that still have a quantity open. With agreementId one agreement: lines[] with what was agreed (quantityMilli), called off (calledQty, drafts included, cancelled orders not), open (openQty), delivered (deliveredQty) and billed (invoicedQty), all in thousandths of the line\'s own unit, the agreed unitPriceMinor, and orders[], every order called off. Needs sales_orders.call_off = on (off by default, else setting_off).',
      ctxSchema({ agreementId: STR, contactId: STR, open: BOOL }, []),
      (ctx, input) => listSalesAgreements(ctx, input),
    ),
    ctxAction(
      'sales_agreement_save',
      'write:reversible:internal',
      'Vereinbare mit einem Kunden eine Gesamtmenge zu einem Preis (Abrufauftrag, D350, US-D03.43), or change one (agreementId). lines[] replaces the whole list: send agreementLineId of a line that stays. A price that is left out is the customer\'s price of today, and from then on it is the agreed one; a changed price is for later call-offs, orders keep theirs. taxCode only when the agreement fixes it, else each call-off takes the item\'s code of its day. Reserves no goods and posts nothing. Refused: agreement_line_in_use (another item, unit, customer or currency, or a line taken away, once something was called off), below_called_off (minQuantityMilli), invalid_transition (closed: open it with sales_agreement_close first). Needs sales_orders.call_off = on (else setting_off).',
      ctxSchema(
        {
          agreementId: STR,
          contactId: STR,
          currency: STR,
          validFrom: { type: ['string', 'null'], description: 'First day a call-off may be dated; null is open.' },
          validTo: { type: ['string', 'null'], description: 'Last day a call-off may be dated; null is open.' },
          title: { type: ['string', 'null'] },
          customerReference: { type: ['string', 'null'] },
          paymentTermsDays: { type: ['integer', 'null'] },
          notes: { type: ['string', 'null'] },
          lines: {
            type: 'array',
            minItems: 1,
            maxItems: 200,
            items: {
              type: 'object',
              properties: { agreementLineId: STR, itemId: { type: ['string', 'null'] }, description: { type: ['string', 'null'] }, quantityMilli: INT, unit: { type: ['string', 'null'] }, unitPriceMinor: INT, taxCode: { type: ['string', 'null'] } },
            },
          },
          idempotencyKey: STR,
        },
        ['idempotencyKey'],
      ),
      (ctx, input) => saveSalesAgreement(ctx, input),
    ),
    ctxAction(
      'sales_agreement_call_off',
      'write:correctable:internal',
      'Rufe Ware aus einem Abrufauftrag ab (D350, US-D03.43): makes ONE draft order from the named lines and quantities at the agreed price, for the customer and in the currency of the agreement; confirm, deliver and invoice it like every order. Answers the order, agreement and agreementLines with what is still open. Cancelling or shortening that order gives the quantity back. More than is open, or a day outside the agreement, is refused more_than_agreed (over[] says which line and by how much) unless sales_orders.call_off_over = warn, or a person with that right sends allowMoreThanAgreed: true and overrideReason, which is recorded. A customer who is blocked, paused, late or over the limit is asked about as in sales_order_create (overrideReason answers); beside allowMoreThanAgreed that needs overrideCustomer: true too. Refused: invalid_transition (closed). Needs sales_orders.call_off = on (else setting_off).',
      ctxSchema(
        {
          agreementId: STR,
          lines: { type: 'array', minItems: 1, items: { type: 'object', properties: { agreementLineId: STR, quantityMilli: INT }, required: ['agreementLineId', 'quantityMilli'] } },
          expectedOn: STR,
          wantedOn: WANTED_ON,
          deliveryAddress: STR,
          customerReference: STR,
          notes: STR,
          allowMoreThanAgreed: BOOL,
          overrideCustomer: OVERRIDE_CUSTOMER,
          overrideReason: STR,
          idempotencyKey: STR,
        },
        ['agreementId', 'lines', 'idempotencyKey'],
      ),
      (ctx, input) => callOffSalesAgreement(ctx, as(input)),
    ),
    ctxAction(
      'sales_agreement_close',
      'write:reversible:internal',
      'Schliesse einen Abrufauftrag ab, or open it again with reopen: true (D350, US-D03.43). Nothing more is called off from a closed one; its orders stay as they are. reason is optional and recorded. Refused: invalid_transition when it already stands that way. Needs sales_orders.call_off = on (else setting_off).',
      ctxSchema({ agreementId: STR, reopen: BOOL, reason: STR, idempotencyKey: STR }, ['agreementId', 'idempotencyKey']),
      (ctx, input) => closeSalesAgreement(ctx, input),
    ),
    ctxAction(
      'sales_order_close_remainder',
      'write:correctable:internal',
      'Streiche den offenen Rest eines Auftrags (D235 W1, US-D03.20, Rest streichen): every open line\'s quantity falls to what was delivered (or committed to an invoice, when more), the struck quantity is kept as closedQty, and reason (required, at most 500 characters) is recorded with who and when. The remainder leaves the backorder list and is never invoiced. POSTS NOTHING, moves no stock. A draft or cancelled order is refused invalid_transition, as is an order with nothing delivered (cancel it instead); an order with nothing open is refused nothing_open.',
      ctxSchema({ salesOrderId: STR, reason: STR, idempotencyKey: STR }, ['salesOrderId', 'reason']),
      (ctx, input) => closeSalesOrderRemainder(ctx, as(input)),
    ),
    ctxAction(
      'delivery_note_reverse',
      'write:final:statutory',
      'Storniere einen ausgegebenen Lieferschein (D235 W1, US-D03.27): for goods that never left. One D01 return movement per line through stock.move CANCELS the line\'s issue movement (it names the issue and carries no cost; J03 values the book as if the goods never left) and puts the stock back, the order line\'s delivered quantity falls, and the note stays as a Beleg with status reversed (storniert), its number and its filed PDF, with reason (required, at most 500 characters), who and when. Refused already_invoiced once the quantity is on an ISSUED invoice (then credit it), counted_since_issue when a committed count of the item and location was frozen on or after the delivery (setting sales_orders.reverse_after_count, default refuse; a single case passes allowAfterCount:true with a required overrideReason, audited as override_counted_since_issue and written onto the return movement; booked after a count, through the setting or the override, the answer carries the warning counted_since_issue); a draft or already reversed note is refused invalid_transition. Refused goods_came_back when a credit note says that the customer sent the goods back: they did leave. The order status re-derives. dnLineIds (US-D03.40, setting delivery_notes.reverse_lines = on) takes back only these lines, each whole: the others stay delivered and the note stays issued (deliveryNoteReversedId null) until its last line comes back; a line taken back before is refused already_reversed. The next PDF leaves them out, the one already filed stays filed.',
      ctxSchema({ deliveryNoteId: STR, dnLineIds: { type: 'array', items: STR, description: 'US-D03.40: only these lines of the note (needs delivery_notes.reverse_lines = on). Absent: every line still out.' }, reason: STR, allowAfterCount: BOOL, overrideReason: STR, idempotencyKey: STR }, ['deliveryNoteId', 'reason']),
      (ctx, input) => reverseDeliveryNote(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_history',
      'read',
      'Lies den Verlauf eines Auftrags (D235 W1, US-D03.23): oldest first, created, confirmed, a confirmation taken back, each Lieferschein delivered and reversed, each linked invoice or credit note moving (draft, issued, cancelled, paid), holds and releases, the remainder struck and the cancellation, each with actor, time and, where one was given, the reason. changed is a change of the order: changes names each field, the place of its line, and old and new for a day or a quantity (in thousandths); of a text it says only that it changed. Read from the records the order path writes.',
      ctxSchema({ salesOrderId: STR }, ['salesOrderId']),
      (ctx, input) => salesOrderHistory(ctx, as(input)),
    ),
    ctxAction(
      'sales_order_duplicate',
      'write:correctable:internal',
      'Kopiere einen Auftrag (D235 W1, US-D03.19): a new DRAFT for the same customer or the contactId named. Item lines are re-priced through D00 for that customer today with the item VAT code; free-text and charge lines keep text, price and code; texts, terms and notes travel, the customer order number and the delivery address do not, nothing delivered or billed. D00 G1: with items.units off a line counted in a unit is copied as stored and named on itemPriceKept [{position, error, currency}]; for a customer billed in another currency such a line refuses currency_mismatch. POSTS NOTHING.',
      ctxSchema({ salesOrderId: STR, contactId: STR, overrideReason: CUSTOMER_REASON, idempotencyKey: STR }, ['salesOrderId']),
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
      'Versende die Auftragsbestätigung per E-Mail (D235 W2, US-D03.30), through the same send as an invoice: P8-gated (pass confirmed=true or enable the workspace dial: needs_confirmation), to email or else the contact\'s address (none: needs_customer_email), over the wired relay (none: needs_email_config or needs_email_transport; a refusing relay: email_send_failed). The version that leaves is the filed one (sales_order_render\'s rule). Every outcome is a G05 dispatch row. A draft order is refused invalid_transition. On success transmitted true, sentTo, and the event sales_order.sent. Idempotent per order and key: a replay transmits nothing. send_running: another call is mailing this paper right now; send_outcome_unknown: an earlier mail may have left, and only a person sends it again.',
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
      'Sende die Versandmeldung zu einem ausgegebenen Lieferschein (D235 W4, US-D03.29), through the same send as an invoice: only under the setting delivery_notes.notify_customer = on (default off: invalid_state, reason notify_off); P8-gated (pass confirmed=true or enable the workspace dial: needs_confirmation), to email or else the contact\'s address (none: needs_customer_email), over the wired relay (none: needs_email_config or needs_email_transport; a refusing relay: email_send_failed). What leaves is the FILED Lieferschein (filed first through delivery_note_render\'s one path, read back from E00); the subject names the note and the tracking number, the PDF the tracking link. A draft note is refused not_issued. Every outcome is a G05 dispatch row. Idempotent per note and key: a replay transmits nothing. send_running: another call is mailing this paper right now; send_outcome_unknown: an earlier mail may have left, and only a person sends it again. POSTS NOTHING.',
      ctxSchema({ deliveryNoteId: STR, email: STR, confirmed: { type: 'boolean' }, idempotencyKey: STR }, ['deliveryNoteId']),
      (ctx, input) => notifyDeliveryNote(ctx, as(input)),
    ),
  ];
}
