/**
 * A10's five verbs of a draft that is stored entry by entry (D315), defined here and spread into `ACTIONS` as one line
 * (the `quoteActions` precedent): `document_edit`, `document_undo`, `document_restore` write, `document_history` and
 * `line_units` read. All three writes change a DRAFT and post nothing; an issued document refuses `document_immutable`.
 *
 * They serve every type the editor opens (quote, order, invoice, credit note), under the right `update_document` needs.
 * An agent's call is drafted when its dial asks, like that verb's, and the card names the acts (`consequences.ts`).
 */
import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import { lineFieldRefusal } from './input-boundary.js';
import { LINE_DISCOUNT } from './nested-schemas.js';
import { DOCUMENT_EDIT_OPS, MAX_EDIT_OPS, documentEdit } from '../core/sales/documentEdit.js';
import { documentHistory, documentRestore, documentUndo } from '../core/sales/documentHistory.js';
import { lineUnits } from '../core/sales/lineUnits.js';
import { CUSTOMER_REASON } from './customer-standing-inputs.js';

export interface DocumentEditActionHelpers {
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

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

export function documentEditActions(h: DocumentEditActionHelpers): readonly ActionDef[] {
  const { ctxSchema, STR, INT, BOOL } = h;
  /** US-A10.31: these verbs name lines, so a field they do not have is refused, never passed over. */
  const ctxAction: DocumentEditActionHelpers['ctxAction'] = (name, kind, summary, schema, call) =>
    h.ctxAction(name, kind, summary, schema, (ctx, input, deps) => lineFieldRefusal(name, schema, input) ?? call(ctx, input, deps));
  const orNull = (type: string, description?: string) => ({ type: [type, 'null'], ...(description !== undefined ? { description } : {}) });
  const TEXT = orNull('string');

  const LINE = {
    type: 'object',
    properties: {
      itemId: orNull('string', 'null makes it a free line'),
      description: orNull('string', 'several lines; at most the text limit of the workspace (mcp.text_max_length)'),
      quantityMilli: { type: 'integer', description: 'thousandths: 2500 is 2.5' },
      unitPriceMinor: orNull('integer', 'the price per unit in Rappen, stated by you; null opens it again (the line has no price yet)'),
      price: { type: 'string', enum: ['calculated'], description: 'ask the price list instead of stating a price' },
      taxCode: TEXT,
      supplyDate: TEXT,
      supplyPeriodEnd: TEXT,
      optional: BOOL,
      unit: orNull('string', 'a unit of the item (items.units on), with unitNum and unitDen as line_units answers them'),
      unitNum: INT,
      unitDen: INT,
      costCenterId: orNull('string', 'the cost centre its revenue is booked on; on set: of the whole document, which a line with its own wins over'),
      discount: LINE_DISCOUNT,
      fillFromItem: { type: 'boolean', description: 'take price, VAT code and text from the item, as items.line.fill says; what the call states wins' },
    },
  } as const;
  const FIELDS = {
    type: 'object',
    description: 'set: contactId, currency, supplyDate, dueDate, notes, intro, outro, title, reference, validUntil (a quote), costCenterId. line_set: the line fields. part_set: body, label, hidden, lang, bound. null clears.',
    properties: {
      ...LINE.properties,
      contactId: TEXT,
      currency: STR,
      dueDate: TEXT,
      notes: TEXT,
      intro: TEXT,
      outro: TEXT,
      title: TEXT,
      reference: orNull('string', "the customer's own reference"),
      validUntil: TEXT,
      body: TEXT,
      label: TEXT,
      hidden: BOOL,
      lang: TEXT,
      bound: BOOL,
    },
  } as const;
  const OP = {
    type: 'object',
    properties: {
      op: { type: 'string', enum: [...DOCUMENT_EDIT_OPS] },
      fields: FIELDS,
      line: LINE,
      lineId: STR,
      part: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['group', 'text', 'subtotal', 'page_break'] },
          body: TEXT,
          label: TEXT,
          hidden: BOOL,
          lang: TEXT,
          bound: { type: 'boolean', description: 'a text that belongs to the line above it and moves with it' },
          sourceTextId: TEXT,
          sourceVersion: orNull('integer'),
        },
        required: ['kind'],
      },
      partId: STR,
      after: orNull('string', 'the row it stands below: a line id or a part id of rows; null is the first place'),
      place: { type: 'string', enum: ['head', 'lines', 'foot'] },
      seq: { type: 'integer', description: 'the place among the texts of the head or the foot, from 0' },
      lineSetId: { type: 'string', description: 'the saved set saved_lines_add adds' },
      prices: { type: 'string', enum: ['current', 'as_saved'], description: 'saved_lines_add only: once instead of documents.line_set_prices' },
      ref: { type: 'string', description: 'a name for what this act adds: a later act of the call uses it as an id, and refs answers the id it got' },
    },
    required: ['op'],
  } as const;
  const KEY = { type: 'string', description: 'belongs to this document: the same key again answers the first result. Send one: without it a repeated call applies again' } as const;

  return [
    ctxAction(
      'document_edit',
      'write:reversible:internal',
      `Bearbeite einen Entwurf Schritt für Schritt, sofort gespeichert (D315): one or more named acts on a DRAFT quote, order, invoice or credit note, applied in order to what is stored now, in one transaction and as one entry of its history. set {fields} · line_add {line, after?, ref?} · line_set {lineId, fields} · line_remove {lineId} · line_move {lineId, after} · part_add {part, after? or place, ref?} (a heading group, a text, a subtotal, a page break) · part_set {partId, fields} · part_remove {partId} · part_move {partId, after or place, seq?} · block_move {partId, after} (a heading with everything below it up to the next heading) · saved_lines_add {lineSetId, after?, prices?, ref?} (all rows of a saved set, see line_sets_list; items priced as documents.line_set_prices says; whole or not at all). At most ${MAX_EDIT_OPS} acts. A line keeps its id, its price origin, its order link and its billed hours whatever changes. A calculated price is asked again when quantity, unit, date, currency or customer changes (documents.reprice_lines); repriced names every line whose price moved, before and after; priceKept a line whose price could not be asked again. A discount stays with its line and is worked out on the new amount; one above it is refused discount_above_line. When the unit changes, a price from an order, quote or contract is converted (priceConverted; warning price_rounded where the Rappen do not divide), and a typed one stays as typed (warning price_kept: tell the person it now counts per the new unit); unit: null is the article's own unit. A line may have no price yet (priceOpen); such a draft is not issued (line_without_price). preview: true answers changes, what the acts would change, and stores nothing: show it to the person before a larger edit. Answers the document as get_document does, with rows (every row of the table in order), parts, refs and revisionId (null: nothing changed). Refused, with the index of the act in op, and nothing written: row_not_found, invalid_input, source_head (a pulled source is given back with its lines), document_immutable (issued), credit_note_lines_derived, mandate_invoice, already_billed, line_set_not_addable (problems names every saved row that no longer fits: archived item, changed unit, VAT code, cost centre, currency, a discount above the line). Posts nothing.`,
      ctxSchema({ documentId: STR, ops: { type: 'array', items: OP }, preview: { type: 'boolean', description: 'true: answer what the acts would change (changes, repriced, the document as it would read) and store nothing; needs no key' }, priceReason: { type: 'string', description: 'Why the prices this edit sets differ from the ones the lines began with (at most 500 characters). Kept beside them in document_history, and the issue asks nothing more for them. Refused setting_off while documents.price_change_reason is off, invalid_input when the edit sets no price.' }, overrideReason: CUSTOMER_REASON, idempotencyKey: KEY }, ['documentId', 'ops']),
      (ctx, input) => documentEdit(ctx, as(input)),
    ),
    ctxAction(
      'document_history',
      'read',
      'Lies den Verlauf eines Entwurfs (D315): every stored change, newest first: revisionId, act (create, edit, update, pull, unpull, item_changes, undo, restore, outside), changes (what: field, line_added, line_removed, line_changed, line_moved, part_added, part_removed, part_changed, part_moved, each with before and after), actor, at, undoesId, undone. undoable and redoable name the revision document_undo takes back next (redoable is the undo itself). limit: only the newest ones; total counts all. An issued document answers its changes with nothing to undo.',
      ctxSchema({ documentId: STR, limit: INT }, ['documentId']),
      (ctx, input) => documentHistory(ctx, as(input)),
    ),
    ctxAction(
      'document_undo',
      'write:reversible:internal',
      'Mach eine Änderung an einem Entwurf rückgängig (D315): takes back exactly the change revisionId names (undoable of document_history, or the revisionId an edit answered) while it is the newest one, whoever made it; naming redoable redoes. Prices, origins, texts, order, order links and billed hours come back as they were. The undo is a change of its own; nothing is deleted from the history. Warnings: contact_merged (the customer was merged since and stays merged), exceeds_order (another invoice bills the rest of the order by now). Refused, and nothing written: newer_changes (something changed since: newestId, actor, at), already_billed (a source was billed elsewhere since), source_not_restorable (pull the source in again), nothing_to_undo, revision_not_found, document_immutable. Answers like document_edit. Posts nothing.',
      ctxSchema({ documentId: STR, revisionId: STR, idempotencyKey: KEY }, ['documentId', 'revisionId', 'idempotencyKey']),
      (ctx, input) => documentUndo(ctx, as(input)),
    ),
    ctxAction(
      'document_restore',
      'write:reversible:internal',
      'Setz einen Entwurf auf einen früheren Stand zurück (D315): the state revisionId left behind, with its prices, texts and links, as a new change; document_undo takes that back. Refused, and nothing written: revision_not_found, already_billed, source_not_restorable, document_immutable. Answers like document_edit; revisionId null when the draft already is that state. Posts nothing.',
      ctxSchema({ documentId: STR, revisionId: STR, idempotencyKey: KEY }, ['documentId', 'revisionId', 'idempotencyKey']),
      (ctx, input) => documentRestore(ctx, as(input)),
    ),
    ctxAction(
      'line_units',
      'read',
      'Lies, in welchen Einheiten eine Position verkauft werden kann (A10 US-A10.30): every unit of the item of the line with unitNum and unitDen (send them with the unit in line_set), priceMinor for this line (its customer, date and quantity), calculated (converted from another unit of the item, else the unit has a price of its own), or priceMinor null with reason (unit_conversion_inexact, currency_mismatch, item_archived), and current. With items.units off only the stock unit; a line without an item answers no units.',
      ctxSchema({ documentId: STR, lineId: STR }, ['documentId', 'lineId']),
      (ctx, input) => lineUnits(ctx, as(input)),
    ),
  ];
}
