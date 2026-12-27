/**
 * D315 (A10 US-A10.26): CHANGE ONE THING OF A DRAFT AND HAVE IT STORED AT ONCE. `document_edit` takes small named acts
 * (`ops`) instead of the whole document, applies them to the state stored at that moment, and writes the result in one
 * transaction as one revision. Two people on one draft both keep their change; on the same field the later one wins and
 * the history has the earlier one.
 *
 * NO SECOND WAY TO WRITE A LINE. The ops only compose the new list of lines; it goes through `updateDocument`, which
 * decides units, fills, asks prices again, judges VAT and periods, and keeps links and hours on their line. Every guard
 * of a type stays where it is: a credit note's lines are derived, a Mandat's lines are locked. A line no op names is
 * sent as it is stored. When no op touches a line, no line is sent and none of those guards is asked.
 *
 * WHERE A THING STANDS is `documentRows.ts`: `after` names a row, a line or a part, or null for the first place.
 *
 * A line may be entered before its price is known (US-A10.28) and a price says where it comes from (US-A10.29):
 * `unitPriceMinor` states it, null opens it again, `price: 'calculated'` asks the price list.
 *
 * An op that cannot be done refuses the whole call with its index (`op`), and nothing is written.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { isCurrencyCode } from '../fx/rateMath.js';
import { dayOfAct } from './documentNumbering.js';
import { updateDocument, type UpdateDocumentPatch } from './document.js';
import { DraftAbort, draftAnswer, draftRefusal, onDraft } from './documentHistory.js';
import { changesBetween, readDraftState, withRevision, type DraftState } from './documentRevisions.js';
import { insertDocumentPart, readDocumentParts, type DocumentPart, type PartKind, type PartPlace } from './documentParts.js';
import { blockOf, documentRows, emptiedSourceHeads, partRow, placeRows, removeParts, rowOrder, rowWithBound, storeRowOrder, withoutRows, type TableRow } from './documentRows.js';
import { stockUnitOf } from './itemUnits.js';
import { payloadOf, PRICE_ACT, readPriceLines } from './linePrice.js';
import { savedLines } from './lineSets.js';
import { draftFollows } from './draftLineHooks.js';
import { priceReasonRefusal, withPriceReason } from './priceChange.js';

export const DOCUMENT_EDIT_OPS = ['set', 'line_add', 'line_set', 'line_remove', 'line_move', 'part_add', 'part_set', 'part_remove', 'part_move', 'block_move', 'saved_lines_add'] as const;
export type DocumentEditOpName = (typeof DOCUMENT_EDIT_OPS)[number];

export type DocumentEditOp = { op: DocumentEditOpName } & Record<string, unknown>;

export const SET_FIELDS = ['contactId', 'currency', 'supplyDate', 'dueDate', 'notes', 'intro', 'outro', 'title', 'reference', 'validUntil', 'costCenterId'] as const;
export const LINE_FIELDS = ['itemId', 'description', 'quantityMilli', 'unitPriceMinor', 'price', 'taxCode', 'supplyDate', 'supplyPeriodEnd', 'optional', 'unit', 'unitNum', 'unitDen', 'costCenterId', 'fillFromItem', 'discount'] as const;
export const PART_ADD_FIELDS = ['kind', 'body', 'label', 'hidden', 'lang', 'bound', 'sourceTextId', 'sourceVersion'] as const;
export const PART_SET_FIELDS = ['body', 'label', 'hidden', 'lang', 'bound'] as const;
/** What an act may carry; a slip in a name is refused, never passed over. */
const OP_FIELDS = ['op', 'fields', 'line', 'lineId', 'part', 'partId', 'after', 'place', 'seq', 'ref', 'lineSetId', 'prices'] as const;
const PART_KINDS: readonly PartKind[] = ['group', 'text', 'subtotal', 'page_break'];
const PLACES: readonly PartPlace[] = ['head', 'lines', 'foot'];

/** The most acts one call may carry: an editor sends one or a few, a script sends several calls. */
export const MAX_EDIT_OPS = 200;

type Line = Record<PropertyKey, unknown>;

/** Carries an op's refusal out of the composition. */
class OpRefused {
  constructor(public readonly result: Err) {}
}
const refuse = (code: string, detail: Record<string, unknown> = {}): never => {
  throw new OpRefused(err(code, detail) as Err);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The draft while the ops are applied: nothing is written until every op was possible. */
interface Draft {
  type: string;
  /** The act's one day: a price and a validity are judged on the same one. */
  day: () => string;
  /** What the stored draft says of whom and what it is for; `fields` holds what this call changes of it. */
  stored: { contactId: string | null; currency: string; supplyDate: string | null };
  fields: Record<string, unknown>;
  lines: Map<string, Line>;
  rows: TableRow[];
  parts: Map<string, DocumentPart>;
  /** Head and foot parts, in order; the table's parts stand in `rows`. */
  outside: { head: string[]; foot: string[] };
  linesTouched: boolean;
  created: Set<string>;
  /** The lines an op took away or gave another item, number or unit. */
  decided: Set<string>;
  refs: Map<string, string>;
}

function only(value: unknown, allowed: readonly string[], field: string): Record<string, unknown> {
  if (!isObject(value)) return refuse('invalid_input', { field });
  const other = Object.keys(value).find((k) => !allowed.includes(k));
  if (other !== undefined) refuse('invalid_input', { field: `${field}.${other}`, allowed: [...allowed] });
  return value;
}

function text(fields: Record<string, unknown>, names: readonly string[], prefix: string): void {
  for (const name of names) {
    const v = fields[name];
    if (v !== undefined && v !== null && typeof v !== 'string') refuse('invalid_input', { field: `${prefix}.${name}` });
  }
}

/** An id as an op names it: a stored one, or the `ref` an earlier op of this call gave what it added. */
function idOf(d: Draft, value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) return refuse('invalid_input', { field });
  return d.refs.get(value) ?? value;
}

function lineOf(d: Draft, value: unknown): string {
  const id = idOf(d, value, 'lineId');
  return d.lines.has(id) ? id : refuse('row_not_found', { field: 'lineId', id });
}

function partOf(d: Draft, value: unknown): DocumentPart {
  const id = idOf(d, value, 'partId');
  return d.parts.get(id) ?? refuse('row_not_found', { field: 'partId', id });
}

/** The row `after` names; undefined when the op left it out (each op has its own place for that). */
function afterOf(d: Draft, op: Record<string, unknown>): string | null | undefined {
  if (op.after === undefined) return undefined;
  if (op.after === null) return null;
  const id = idOf(d, op.after, 'after');
  return d.rows.some((r) => r.id === id) ? id : refuse('row_not_found', { field: 'after', id });
}

function nameRef(d: Draft, op: Record<string, unknown>, id: string): void {
  if (op.ref === undefined) return;
  if (typeof op.ref !== 'string' || op.ref.length === 0 || d.refs.has(op.ref) || d.lines.has(op.ref) || d.parts.has(op.ref)) refuse('invalid_input', { field: 'ref' });
  d.refs.set(op.ref as string, id);
}

const lastRow = (d: Draft): string | null => d.rows[d.rows.length - 1]?.id ?? null;

/** Put a block into the table; `after` was checked by `afterOf`. */
function place(d: Draft, block: readonly TableRow[], after: string | null): void {
  d.rows = placeRows(d.rows, block, after) ?? refuse('row_not_found', { field: 'after', id: after });
}

// --- the line acts ------------------------------------------------------------------------------

const FILLED = ['filledFromItemAt', 'filledPriceMinor', 'filledTaxCode', 'filledAccountId', 'priceRowId'] as const;

/** One line with the stated fields laid over it. `line` is a stored line's own payload, or a new line's empty one. */
function withFields(ctx: WorkspaceContext, line: Line, fields: Record<string, unknown>): Line {
  text(fields, ['itemId', 'description', 'taxCode', 'supplyDate', 'supplyPeriodEnd', 'unit', 'costCenterId'], 'fields');
  if (fields.price !== undefined && fields.price !== 'calculated') refuse('invalid_input', { field: 'fields.price', allowed: ['calculated'] });
  if (fields.price !== undefined && fields.unitPriceMinor !== undefined) refuse('invalid_input', { field: 'fields.price', reason: 'a price is stated or calculated, not both' });
  if (fields.unitPriceMinor !== undefined && fields.unitPriceMinor !== null && !Number.isSafeInteger(fields.unitPriceMinor)) refuse('invalid_input', { field: 'fields.unitPriceMinor' });
  if (fields.quantityMilli !== undefined && !Number.isSafeInteger(fields.quantityMilli)) refuse('invalid_input', { field: 'fields.quantityMilli' });
  const out: Line = { ...line };
  const drop = (keys: readonly string[]): void => {
    for (const k of keys) delete out[k];
  };
  const itemId = fields.itemId === undefined ? undefined : typeof fields.itemId === 'string' && fields.itemId.length > 0 ? fields.itemId : null;
  const newItem = itemId !== undefined && itemId !== (line.itemId ?? null);
  if (newItem && itemId !== null) {
    // Another article is another line in the same place: its text, code, unit and price are its own.
    drop(['description', 'taxCode', 'unit', 'unitNum', 'unitDen', 'unitPriceMinor', 'priceOpen', ...FILLED]);
    out.discount = null;
  } else if (newItem) {
    drop(['unit', 'unitNum', 'unitDen', ...FILLED]);
  }
  if (typeof fields.unit === 'string' && fields.unit !== line.unit) drop(['unitNum', 'unitDen']);
  const { price: _price, ...plain } = fields;
  // No unit is the article's own one: the line goes back to it, by its name. Without a name there is nothing to say it by.
  if (fields.unit === null && !newItem && typeof line.itemId === 'string' && typeof line.unit === 'string') {
    const own = stockUnitOf(ctx, line.itemId);
    if (own === null) refuse('invalid_input', { field: 'fields.unit', reason: 'the article has no unit of its own; name the unit of the line' });
    drop(['unitNum', 'unitDen']);
    plain.unit = own;
  }
  void _price;
  Object.assign(out, plain);
  if (itemId !== undefined) out.itemId = itemId;
  // An amount counts for the quantity of this act: a later act of the same call may change it.
  if (isObject(fields.discount) && typeof fields.discount.amountMinor === 'number' && fields.discount.quantityMilli === undefined && (out.quantityMilli as number) > 0) {
    out.discount = { ...fields.discount, quantityMilli: out.quantityMilli };
  }
  if (out.unit === null) drop(['unit', 'unitNum', 'unitDen']);
  if (fields.fillFromItem !== true) delete out.fillFromItem;

  if (fields.price === 'calculated') {
    drop(['unitPriceMinor', 'priceOpen']);
    out[PRICE_ACT] = 'calculated';
  } else if (typeof fields.unitPriceMinor === 'number') {
    delete out.priceOpen;
    out[PRICE_ACT] = 'typed';
  } else if (fields.fillFromItem === true) {
    drop(['unitPriceMinor', 'priceOpen']);
    // The act «name only» fills no price: the line waits for one instead of refusing the pick.
    if (getSetting<string>(ctx, 'items.line.fill') === 'name_only') out.priceOpen = true;
  } else if (fields.unitPriceMinor === null || out.unitPriceMinor === undefined) {
    delete out.unitPriceMinor;
    out.priceOpen = true;
  }
  if (out.priceOpen === true) {
    delete out.unitPriceMinor;
    // An open line is filled like any other but for its price: `openPrice.ts` states 0 for it.
    drop(['filledPriceMinor', 'priceRowId']);
  }
  return out;
}

const DECIDES = ['itemId', 'quantityMilli', 'unit', 'unitNum', 'unitDen'];

function applyLineOp(ctx: WorkspaceContext, d: Draft, op: DocumentEditOp): void {
  d.linesTouched = true;
  if (op.op === 'line_add') {
    const fields = only(op.line ?? {}, LINE_FIELDS, 'line');
    const after = afterOf(d, op);
    const id = ctx.ids.next('docline');
    d.lines.set(id, withFields(ctx, { itemId: null, description: null, quantityMilli: 1000 }, fields));
    d.created.add(id);
    place(d, [{ kind: 'line', id }], after === undefined ? lastRow(d) : after);
    nameRef(d, op, id);
    return;
  }
  const id = lineOf(d, op.lineId);
  if (op.op === 'line_set') {
    const fields = only(op.fields, LINE_FIELDS, 'fields');
    d.lines.set(id, withFields(ctx, d.lines.get(id) as Line, fields));
    if (DECIDES.some((f) => f in fields)) d.decided.add(id);
    return;
  }
  const group = rowWithBound(d.rows, id);
  if (op.op === 'line_remove') {
    const before = d.rows;
    d.lines.delete(id);
    d.decided.add(id);
    d.rows = withoutRows(d.rows, group);
    const heads = emptiedSourceHeads(before, d.rows, [...d.parts.values()]);
    d.rows = d.rows.filter((r) => !heads.includes(r.id));
    for (const gone of [...group.filter((r) => r.kind === 'part').map((r) => r.id), ...heads]) d.parts.delete(gone);
    return;
  }
  const after = afterOf(d, op);
  if (after === undefined) refuse('invalid_input', { field: 'after' });
  if (after === id) refuse('invalid_input', { field: 'after', reason: 'a row cannot stand below itself' });
  const rest = withoutRows(d.rows, group);
  // A text of this very line names the place the line has now.
  if (after !== null && !rest.some((r) => r.id === after)) return;
  d.rows = rest;
  place(d, group, after as string | null);
}

// --- the part acts ------------------------------------------------------------------------------

function partValues(fields: Record<string, unknown>, prefix: string): void {
  text(fields, ['body', 'label', 'lang', 'sourceTextId'], prefix);
  for (const name of ['hidden', 'bound']) if (fields[name] !== undefined && typeof fields[name] !== 'boolean') refuse('invalid_input', { field: `${prefix}.${name}` });
  if (fields.sourceVersion !== undefined && fields.sourceVersion !== null && !Number.isSafeInteger(fields.sourceVersion)) refuse('invalid_input', { field: `${prefix}.sourceVersion` });
}

/** The line a bound text belongs to is the one above it: there must be one. */
function boundPlace(d: Draft, partId: string): void {
  const at = d.rows.findIndex((r) => r.id === partId);
  if (!d.rows.slice(0, Math.max(at, 0)).some((r) => r.kind === 'line')) refuse('invalid_input', { field: 'bound', reason: 'a text belongs to the line above it, and no line stands above' });
}

/** Where a part goes: into the table below `after`, or to `seq` among the texts of the head or the foot. */
function placePart(d: Draft, part: DocumentPart, op: DocumentEditOp): void {
  const target = op.place === undefined ? 'lines' : (op.place as PartPlace);
  if (!PLACES.includes(target)) refuse('invalid_input', { field: 'place', allowed: [...PLACES] });
  if (target === 'lines') {
    const after = afterOf(d, op);
    part.place = 'lines';
    place(d, [partRow(part)], after === undefined ? lastRow(d) : after);
    if (part.bound) boundPlace(d, part.id);
    return;
  }
  if (part.kind !== 'text') refuse('invalid_input', { field: 'place', kind: part.kind, reason: 'only a text stands above or below the table' });
  if (op.after !== undefined) refuse('invalid_input', { field: 'after', reason: 'after names a row of the table; use seq in the head and the foot' });
  if (op.seq !== undefined && (!Number.isSafeInteger(op.seq) || (op.seq as number) < 0)) refuse('invalid_input', { field: 'seq' });
  part.place = target;
  part.bound = false;
  const list = d.outside[target];
  list.splice(op.seq === undefined ? list.length : Math.min(op.seq as number, list.length), 0, part.id);
}

function takeOut(d: Draft, partId: string): void {
  d.rows = d.rows.filter((r) => r.id !== partId);
  d.outside.head = d.outside.head.filter((id) => id !== partId);
  d.outside.foot = d.outside.foot.filter((id) => id !== partId);
}

function applyPartOp(ctx: WorkspaceContext, d: Draft, op: DocumentEditOp): void {
  if (op.op === 'part_add') {
    const fields = only(op.part, PART_ADD_FIELDS, 'part');
    if (!PART_KINDS.includes(fields.kind as PartKind)) refuse('invalid_input', { field: 'part.kind', allowed: [...PART_KINDS] });
    partValues(fields, 'part');
    const part: DocumentPart = {
      id: ctx.ids.next('dpart'),
      kind: fields.kind as PartKind,
      place: 'lines',
      afterLineId: null,
      seq: 0,
      bound: fields.kind === 'text' && fields.bound === true,
      body: (fields.body as string | null | undefined) ?? null,
      label: (fields.label as string | null | undefined) ?? null,
      hidden: fields.hidden === true,
      lang: (fields.lang as string | null | undefined) ?? null,
      sourceKind: null,
      sourceId: null,
      sourceRef: null,
      sourceTextId: (fields.sourceTextId as string | null | undefined) ?? null,
      sourceVersion: (fields.sourceVersion as number | null | undefined) ?? null,
      editedAt: null,
    };
    d.parts.set(part.id, part);
    d.created.add(part.id);
    placePart(d, part, op);
    nameRef(d, op, part.id);
    return;
  }
  const part = partOf(d, op.partId);
  if (op.op === 'part_set') {
    const fields = only(op.fields, PART_SET_FIELDS, 'fields');
    partValues(fields, 'fields');
    if (fields.bound === true && (part.kind !== 'text' || part.place !== 'lines')) refuse('invalid_input', { field: 'fields.bound', reason: 'only a text in the table belongs to a line' });
    const next: DocumentPart = { ...part, ...(fields as Partial<DocumentPart>) };
    if (next.body !== part.body) next.editedAt = ctx.clock.now();
    d.parts.set(part.id, next);
    d.rows = d.rows.map((r) => (r.id === part.id ? partRow(next) : r));
    if (next.bound && !part.bound) boundPlace(d, part.id);
    return;
  }
  if (op.op === 'part_remove') {
    if (part.sourceKind !== null) refuse('source_head', { id: part.id, source: { kind: part.sourceKind, id: part.sourceId }, wayOut: ['invoice_unpull', 'part_set hidden'] });
    takeOut(d, part.id);
    d.parts.delete(part.id);
    return;
  }
  if (op.op === 'block_move') {
    const block = blockOf(d.rows, part.id);
    if (block.length === 0) refuse('invalid_input', { field: 'partId', reason: 'only a head moves with the lines below it' });
    const after = afterOf(d, op);
    if (after === undefined) refuse('invalid_input', { field: 'after' });
    if (block.some((r) => r.id === after)) refuse('invalid_input', { field: 'after', reason: 'a block cannot stand inside itself' });
    d.rows = withoutRows(d.rows, block);
    // Below another head means below that head's block: a block never tears another head off its lines.
    const other = after === null ? [] : blockOf(d.rows, after as string);
    place(d, block, other.length > 0 ? (other[other.length - 1] as TableRow).id : (after as string | null));
    return;
  }
  if (op.op === 'part_move') {
    if (op.after === part.id) refuse('invalid_input', { field: 'after', reason: 'a row cannot stand below itself' });
    if (op.after === undefined && op.place === undefined) refuse('invalid_input', { field: 'after' });
    const target = op.place === undefined || op.place === 'lines' ? 'lines' : 'outside';
    if (target === 'lines' && op.after === undefined) refuse('invalid_input', { field: 'after' });
    const moved = { ...part };
    takeOut(d, part.id);
    d.parts.set(part.id, moved);
    placePart(d, moved, op);
  }
}

/** US-A10.33: the rows of a saved set, one below the other, each through the act that adds such a row. */
function applySavedLines(ctx: WorkspaceContext, d: Draft, op: DocumentEditOp): void {
  const now = { ...d.stored, ...d.fields } as Draft['stored'];
  const plan = savedLines(ctx, { lineSetId: op.lineSetId, prices: op.prices }, { store: 'document', type: d.type, contactId: now.contactId, currency: now.currency, supplyDate: now.supplyDate, day: d.day() });
  if (!plan.ok) throw new OpRefused(plan);
  const after = afterOf(d, op);
  // Below a line means below the texts that belong to it.
  let above = after === undefined ? lastRow(d) : after === null ? null : (rowWithBound(d.rows, after).at(-1) as TableRow).id;
  let first: string | null = null;
  for (const row of plan.rows) {
    if (row.kind === 'line') applyLineOp(ctx, d, { op: 'line_add', line: row.fields, after: above });
    else applyPartOp(ctx, d, { op: 'part_add', part: row.part, after: above });
    above = [...d.created].at(-1) as string;
    first ??= above;
  }
  nameRef(d, op, first as string);
}

// --- the fields ---------------------------------------------------------------------------------

function applySet(d: Draft, op: DocumentEditOp): void {
  const fields = only(op.fields, SET_FIELDS, 'fields');
  text(fields, SET_FIELDS, 'fields');
  for (const name of ['supplyDate', 'dueDate', 'validUntil'] as const) {
    const v = fields[name];
    if (typeof v === 'string' && !isValidRateDate(v)) refuse('invalid_date', { field: `fields.${name}`, value: v });
  }
  if (fields.currency !== undefined && !isCurrencyCode(fields.currency)) refuse('invalid_currency', { currency: fields.currency });
  if (fields.validUntil !== undefined) {
    if (d.type !== 'quote') refuse('invalid_input', { field: 'fields.validUntil', type: d.type, reason: 'only a quote has a validity' });
    if (typeof fields.validUntil === 'string' && fields.validUntil < d.day()) refuse('validity_in_past', { validUntil: fields.validUntil });
  }
  Object.assign(d.fields, fields);
}

function load(ctx: WorkspaceContext, documentId: string): Draft {
  const doc = ctx.store.db.prepare('SELECT type, contact_id, currency, supply_date FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { type: string; contact_id: string | null; currency: string; supply_date: string | null };
  const parts = readDocumentParts(ctx, documentId);
  return {
    type: doc.type,
    day: dayOfAct(ctx),
    stored: { contactId: doc.contact_id, currency: doc.currency, supplyDate: doc.supply_date },
    fields: {},
    lines: new Map(readPriceLines(ctx, documentId).map((r) => [r.id, payloadOf(r)])),
    rows: documentRows(ctx, documentId),
    parts: new Map(parts.map((p) => [p.id, p])),
    outside: { head: parts.filter((p) => p.place === 'head').map((p) => p.id), foot: parts.filter((p) => p.place === 'foot').map((p) => p.id) },
    linesTouched: false,
    created: new Set(),
    decided: new Set(),
    refs: new Map(),
  };
}

function apply(ctx: WorkspaceContext, d: Draft, op: DocumentEditOp): void {
  switch (op.op) {
    case 'set':
      return applySet(d, op);
    case 'line_add':
    case 'line_set':
    case 'line_remove':
    case 'line_move':
      return applyLineOp(ctx, d, op);
    case 'part_add':
    case 'part_set':
    case 'part_remove':
    case 'part_move':
    case 'block_move': {
      const before = rowOrder(d.rows).lines.join(' ');
      applyPartOp(ctx, d, op);
      if (rowOrder(d.rows).lines.join(' ') !== before) d.linesTouched = true;
      return;
    }
    case 'saved_lines_add':
      return applySavedLines(ctx, d, op);
    default:
      refuse('invalid_input', { field: 'op', op: (op as { op: unknown }).op ?? null, allowed: [...DOCUMENT_EDIT_OPS] });
  }
}

/** Write the composed draft: the fields and lines through the one writer, then the parts. */
function store(ctx: WorkspaceContext, documentId: string, d: Draft, stored: Draft, overrideReason: string | undefined): Result {
  const order = rowOrder(d.rows);
  const patch: Record<string, unknown> = { ...d.fields };
  if (d.linesTouched) patch.lines = order.lines.map((id) => d.lines.get(id));
  let answer: Result = ok({});
  if (Object.keys(patch).length > 0) {
    answer = updateDocument(ctx, { documentId, patch: patch as UpdateDocumentPatch, ...(overrideReason !== undefined ? { overrideReason } : {}) }, { assignedIds: order.lines, ownParts: true, day: d.day });
    if (!answer.ok) return answer;
  }
  removeParts(ctx, documentId, [...stored.parts.keys()].filter((id) => !d.parts.has(id)));
  const update = ctx.store.db.prepare(
    `UPDATE document_part SET place = ?, after_line_id = CASE WHEN ? = 'lines' THEN after_line_id ELSE NULL END, seq = ?, bound = ?, body = ?, label = ?, hidden = ?, lang = ?, edited_at = ?
      WHERE workspace_id = ? AND document_id = ? AND id = ?`,
  );
  for (const part of d.parts.values()) {
    const seq = part.place === 'lines' ? part.seq : d.outside[part.place].indexOf(part.id);
    if (d.created.has(part.id)) insertDocumentPart(ctx, documentId, { ...part, seq });
    else update.run(part.place, part.place, seq, part.bound ? 1 : 0, part.body, part.label, part.hidden ? 1 : 0, part.lang, part.editedAt, ctx.workspaceId, documentId, part.id);
  }
  storeRowOrder(ctx, documentId, d.rows);
  return answer;
}

/** `document_edit`: apply the ops to the stored draft, in order, as one change. */
export function documentEdit(ctx: WorkspaceContext, input: { documentId: string; ops: unknown; preview?: unknown; priceReason?: unknown; overrideReason?: string; idempotencyKey?: string }): Result {
  if (typeof input.documentId !== 'string' || input.documentId.length === 0) return err('invalid_input', { field: 'documentId' });
  if (!Array.isArray(input.ops) || input.ops.length === 0) return err('invalid_input', { field: 'ops' });
  if (input.ops.length > MAX_EDIT_OPS) return err('invalid_input', { field: 'ops', max: MAX_EDIT_OPS });
  if (input.preview !== undefined && typeof input.preview !== 'boolean') return err('invalid_input', { field: 'preview' });
  const ops = input.ops as unknown[];
  // A11 US-A11.34: why the prices of this edit are what they are; kept beside them in the history.
  const refused = priceReasonRefusal(ctx, input.priceReason);
  if (refused !== null) return refused;
  const priceReason = input.priceReason as string | undefined;
  if (input.preview === true) return previewEdit(ctx, input.documentId, ops, priceReason, input.overrideReason);
  return onDraft(ctx, 'document_edit', input, () => writeEdit(ctx, input.documentId, ops, priceReason, input.overrideReason));
}

/**
 * What the ops would change, with nothing stored: the edit itself runs and is rolled back, so the card an agent shows
 * and the edit that follows can never disagree. `changes` reads like an entry of the history.
 */
function previewEdit(ctx: WorkspaceContext, documentId: string, ops: readonly unknown[], priceReason: string | undefined, overrideReason: string | undefined): Result {
  try {
    return ctx.store.tx((): Result => {
      const refused = draftRefusal(ctx, documentId);
      if (refused !== null) return refused;
      const before = readDraftState(ctx, documentId) as DraftState;
      const { v } = ctx.store.db.prepare('SELECT draft_version AS v FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { v: number };
      const result = writeEdit(ctx, documentId, ops, priceReason, overrideReason);
      if (!result.ok) throw new DraftAbort(result);
      const plain = changesBetween(before, readDraftState(ctx, documentId) as DraftState);
      const changes = priceReason === undefined ? plain : withPriceReason(plain, priceReason.trim());
      const { revisionId: _none, document, ...view } = result as unknown as Record<string, unknown>;
      void _none;
      // Nothing is stored, so the draft still is the version it was.
      throw new DraftAbort(ok({ document: { ...(document as object), draftVersion: v }, ...view, preview: true, changes, revisionId: null }));
    });
  } catch (e) {
    if (e instanceof DraftAbort) return e.result;
    throw e;
  }
}

/** The ops applied to the stored draft and written, inside the transaction and the step of history of the caller. */
export function compose(ctx: WorkspaceContext, documentId: string, ops: readonly unknown[], overrideReason?: string): { refused: Result } | { d: Draft; answer: Result } {
  const stored = load(ctx, documentId);
  const d = load(ctx, documentId);
  for (const [index, op] of ops.entries()) {
    try {
      only(op, OP_FIELDS, 'ops');
      apply(ctx, d, op as DocumentEditOp);
    } catch (e) {
      if (e instanceof OpRefused) return { refused: { ...e.result, op: index } as Result };
      throw e;
    }
  }
  const answer = store(ctx, documentId, d, stored, overrideReason);
  return answer.ok ? { d, answer } : { refused: answer };
}

function writeEdit(ctx: WorkspaceContext, documentId: string, ops: readonly unknown[], priceReason: string | undefined, overrideReason: string | undefined): Result {
  let revisionId: string | null = null;
  let refs: Record<string, string> = {};
  let told: Record<string, unknown> = {};
  const written = withRevision(
    ctx,
    documentId,
    'edit',
    () => {
      const done = compose(ctx, documentId, ops, overrideReason);
      if ('refused' in done) return done.refused;
      const { d, answer } = done;
      const followed = d.linesTouched || d.fields.currency !== undefined ? draftFollows(ctx, documentId, { born: false, isNew: (id) => d.created.has(id), decided: (id) => d.decided.has(id) }) : [];
      refs = Object.fromEntries(d.refs);
      const ids = rowOrder(d.rows).lines;
      const named = (list: unknown): unknown[] => (Array.isArray(list) ? (list as { position: number }[]).map((r) => ({ ...r, lineId: ids[r.position - 1] ?? null })) : []);
      const { repriced, priceKept, priceConverted, warnings } = answer as unknown as { repriced?: unknown; priceKept?: unknown; priceConverted?: unknown; warnings?: unknown[] };
      told = {
        repriced: named(repriced),
        ...(priceKept !== undefined ? { priceKept: named(priceKept) } : {}),
        ...(priceConverted !== undefined ? { priceConverted: named(priceConverted) } : {}),
        ...(warnings !== undefined || followed.length > 0 ? { warnings: [...(warnings ?? []), ...followed] } : {}),
      };
      return answer;
    },
    { onRecorded: (id) => (revisionId = id), priceReason },
  );
  if (!written.ok) return written;
  return draftAnswer(ctx, documentId, { revisionId, refs, ...told });
}
