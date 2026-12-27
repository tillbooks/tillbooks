/**
 * A10 US-A10.33: the verbs of saved sets of lines, defined here and spread into `ACTIONS` as one line (the
 * `documentEditActions` precedent). `line_set_save` and `line_set_delete` keep and remove a set, `line_sets_list` and
 * `line_set_get` read; `sales_order_add_line_set` adds one to a draft D03 order. On a quote, an order document or an
 * invoice a set is added by `document_edit` (`saved_lines_add`), so it is one entry of the draft's history.
 */
import type { ActionDef } from './registry.js';
import { lineFieldRefusal } from './input-boundary.js';
import type { DocumentEditActionHelpers } from './document-edit-actions.js';
import { LINE_DISCOUNT } from './nested-schemas.js';
import { deleteLineSet, getLineSet, LINE_SET_PRICES, LINE_SET_ROW_KINDS, listLineSets, MAX_LINE_SET_ROWS, saveLineSet } from '../core/sales/lineSets.js';
import { addLineSetToOrder } from '../core/sales/lineSetOrder.js';

export function lineSetActions(h: DocumentEditActionHelpers): readonly ActionDef[] {
  const { ctxSchema, STR, BOOL } = h;
  /** US-A10.31: these verbs name lines, so a field they do not have is refused, never passed over. */
  const ctxAction: DocumentEditActionHelpers['ctxAction'] = (name, kind, summary, schema, call) =>
    h.ctxAction(name, kind, summary, schema, (ctx, input, deps) => lineFieldRefusal(name, schema, input) ?? call(ctx, input, deps));
  const TEXT = { type: ['string', 'null'] } as const;
  const STRS = { type: 'array', items: STR } as const;
  const PRICES = { type: 'string', enum: [...LINE_SET_PRICES], description: 'once instead of documents.line_set_prices: current asks the price list for this customer and day, as_saved takes the saved prices' } as const;
  const ROW = {
    type: 'object',
    properties: {
      row: { type: 'integer', description: 'the place as line_set_get answers it; the order of the list counts, not this' },
      kind: { type: 'string', enum: [...LINE_SET_ROW_KINDS], description: 'default line' },
      itemId: TEXT,
      description: TEXT,
      quantityMilli: { type: 'integer', description: 'thousandths: 2500 is 2.5; default 1000' },
      unit: TEXT,
      unitNum: { type: ['integer', 'null'] },
      unitDen: { type: ['integer', 'null'] },
      unitPriceMinor: { type: ['integer', 'null'], description: 'Rappen per unit; null: no price yet' },
      taxCode: TEXT,
      optional: { type: 'boolean', description: 'an optional position; such a set is added to a quote only' },
      costCenterId: { type: ['string', 'null'], description: 'the cost centre of the line; it goes to quotes and invoices, a sales order has none' },
      discount: LINE_DISCOUNT,
      label: TEXT,
      body: TEXT,
      lang: TEXT,
      bound: { type: 'boolean', description: 'a text that belongs to the line above it' },
      hidden: BOOL,
      sourceTextId: TEXT,
      sourceVersion: { type: ['integer', 'null'] },
    },
  } as const;

  return [
    ctxAction(
      'line_set_save',
      'write:reversible:internal',
      `Speichere Positionen unter einem Namen (US-A10.33): a named set of lines to add to later drafts: items, quantities, units, texts, VAT codes, cost centres, discounts of a line, headings, subtotals, page breaks and free lines. from {documentId, rowIds?} keeps the chosen rows (all without rowIds) of a quote, order or invoice; from {salesOrderId, soLineIds?} those of a sales order; or state rows. contactId makes it that customer's set (offered first for them, usable for all); null makes it everybody's. lineSetId changes a stored set: what the call leaves out stays. Not kept: dates, order links, billed hours, agreed prices; left names a source heading or a shipping charge that stayed behind. At most ${MAX_LINE_SET_ROWS} rows. Refused: name_taken (another set of the same customer), invalid_reference (an unknown or archived cost centre), discount_above_line, invalid_input (a set without a line), not_available (a credit note), row_not_found, contact_merged. Posts nothing.`,
      ctxSchema(
        {
          name: STR,
          contactId: TEXT,
          from: { type: 'object', properties: { documentId: STR, rowIds: STRS, salesOrderId: STR, soLineIds: STRS } },
          rows: { type: 'array', items: ROW },
          currency: { type: 'string', description: 'of the stated rows; default the currency of the customer or the book' },
          lineSetId: STR,
          idempotencyKey: STR,
        },
        [],
      ),
      (ctx, input) => saveLineSet(ctx, input),
    ),
    ctxAction(
      'line_sets_list',
      'read',
      "Zeig die gespeicherten Positionen (US-A10.33): every saved set of lines with name, customer, currency and how many lines it has. With contactId that customer's sets come first (forCustomer true), then those for everybody, then the others; each can be added to any draft. With documentId (a draft, instead of contactId) the customer is that draft's and every set says addable and totalMinor in documentCurrency: what its lines come to there without options; null when a price is not known or the set does not fit.",
      ctxSchema({ contactId: STR, documentId: STR }),
      (ctx, input) => listLineSets(ctx, input),
    ),
    ctxAction(
      'line_set_get',
      'read',
      'Lies eine Gruppe gespeicherter Positionen (US-A10.33): the set with its rows in order, in the shape line_set_save takes them back. To see what it costs on a draft, call document_edit with saved_lines_add and preview: true.',
      ctxSchema({ lineSetId: STR }, ['lineSetId']),
      (ctx, input) => getLineSet(ctx, input),
    ),
    ctxAction(
      'line_set_delete',
      'write:final:erase',
      'Lösche eine Gruppe gespeicherter Positionen (US-A10.33). The documents it was added to keep their lines. It cannot be restored; line_set_save makes a new one.',
      ctxSchema({ lineSetId: STR, idempotencyKey: STR }, ['lineSetId']),
      (ctx, input) => deleteLineSet(ctx, input),
    ),
    ctxAction(
      'sales_order_add_line_set',
      'write:correctable:internal',
      'Füge gespeicherte Positionen in einen Auftragsentwurf ein (US-A10.33): appends every line of a saved set to a DRAFT sales order; the lines that stand there stay as they are. Items are priced as documents.line_set_prices says (current by default, prices decides once), a free line keeps its price. An order has no headings and texts: a set with some refuses rows_not_on_order naming them, withoutTexts: true adds the lines alone. Whole or not at all: line_set_not_addable names in problems every row that no longer fits (archived item, changed unit, VAT code, cost centre, currency, no price, a discount above the line). For a quote or an invoice use document_edit with saved_lines_add. Answers the order with addedLineIds, and in left the cost centre of a saved line, because an order line has none. Posts nothing.',
      ctxSchema({ salesOrderId: STR, lineSetId: STR, prices: PRICES, withoutTexts: BOOL, idempotencyKey: STR }, ['salesOrderId', 'lineSetId']),
      (ctx, input) => addLineSetToOrder(ctx, input),
    ),
  ];
}
