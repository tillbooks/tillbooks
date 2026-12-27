/**
 * A10 US-A10.33: SAVED SETS OF LINES (`line_set`, `line_set_row`). Keep a group of rows under a name, for everybody or
 * for one customer, and add it to a draft.
 *
 * NO SECOND WAY TO WRITE A LINE. A set never writes into a document: `savedLines` judges its rows against the draft they
 * go to and answers line fields as an editor would send them. `documentEdit.ts` applies them as `line_add` and
 * `part_add` in one act, `lineSetOrder.ts` hands them to the one order line writer. So units, fills, prices and VAT codes
 * are decided where they always are.
 *
 * WHOLE OR NOT AT ALL. The judge asks the same gates the write asks (`decideLines`, `fillLineFromItem`), but for every
 * row, and collects what they refuse: `line_set_not_addable` names each row that no longer fits. The gates run again
 * when the lines are written, in the same transaction.
 *
 * PRICES (`documents.line_set_prices`): `current` asks the one filler for the draft's customer, day, quantity and
 * currency; `as_saved` states the price that was saved. A free line has only its own price. A discount typed on a line is
 * kept under both, the way it was agreed (`lineDiscount.ts`): a percent, an amount, an amount that grows.
 *
 * §H-TENANT on every query. Nothing here posts.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isCurrencyCode } from '../fx/rateMath.js';
import { contactDocumentGuard, documentCurrencyFor, readContact, resolveMergeChain } from './contact.js';
import { isContactErased } from './erasure.js';
import { emptyStoredWords } from './erasedWords.js';
import { needsTaxCode } from '../vat/needsTaxCode.js';
import { stockUnitOf, unitsOn } from './itemUnits.js';
import { LABEL, decideLines, decisionOf, sameUnit, stampOfColumns, type Stamp } from './lineDecision.js';
import { SALE_TAX_KINDS, fillLineFromItem, type FilledLine, type LineFillInput, type LineFillOk } from './lineFill.js';
import { dayOfAct } from './documentNumbering.js';
import { readDocumentParts } from './documentParts.js';
import { costCentreRefusal } from './documentCostCentre.js';
import { aboveLineRefusal, DISCOUNT_COLUMNS, discountColumns, discountOf, discountSaid, settleDiscount, storedDiscount, type DiscountColumns } from './lineDiscount.js';
import { lineNet, type LineDiscount } from './lineAmount.js';
import { discountOfOrderCopy } from './orderDiscount.js';
import { documentRows, rowWithBound } from './documentRows.js';

export const LINE_SET_PRICES_SETTING = 'documents.line_set_prices';
export const LINE_SET_PRICES = ['current', 'as_saved'] as const;
export type LineSetPrices = (typeof LINE_SET_PRICES)[number];

/** The most rows one set holds, and the longest name. */
export const MAX_LINE_SET_ROWS = 500;
const NAME_MAX = 200;

/** The documents a set is saved from and added to. A credit note's lines follow the invoice it credits. */
const TYPES: ReadonlySet<string> = new Set(['quote', 'order', 'invoice']);

export const LINE_SET_ROW_KINDS = ['line', 'group', 'text', 'subtotal', 'page_break'] as const;
type RowKind = (typeof LINE_SET_ROW_KINDS)[number];

export interface LineSetRecord {
  id: string;
  name: string;
  contact_id: string | null;
  currency: string;
  created_by: string | null;
  created_at: string;
  updated_by: string | null;
  updated_at: string;
}

/** One stored row. A line has no text columns, a text no line columns. */
export interface LineSetRow {
  seq: number;
  kind: RowKind;
  item_id: string | null;
  description: string | null;
  quantity_milli: number | null;
  unit: string | null;
  unit_num: number | null;
  unit_den: number | null;
  stock_unit: string | null;
  unit_price_minor: number | null;
  price_open: number;
  tax_code: string | null;
  optional: number;
  cost_center_id: string | null;
  discount_kind: string | null;
  discount_value: number | null;
  discount_qty: number | null;
  body: string | null;
  label: string | null;
  bound: number;
  hidden: number;
  lang: string | null;
  source_text_id: string | null;
  source_version: number | null;
}

const ROW_COLUMNS = [
  'seq', 'kind', 'item_id', 'description', 'quantity_milli', 'unit', 'unit_num', 'unit_den', 'stock_unit', 'unit_price_minor',
  'price_open', 'tax_code', 'optional', 'cost_center_id', ...DISCOUNT_COLUMNS, 'body', 'label', 'bound', 'hidden', 'lang', 'source_text_id', 'source_version',
] as const satisfies readonly (keyof LineSetRow)[];

const EMPTY: LineSetRow = {
  seq: 0, kind: 'line', item_id: null, description: null, quantity_milli: null, unit: null, unit_num: null, unit_den: null, stock_unit: null,
  unit_price_minor: null, price_open: 0, tax_code: null, optional: 0, cost_center_id: null, discount_kind: null, discount_value: null, discount_qty: null,
  body: null, label: null, bound: 0, hidden: 0, lang: null, source_text_id: null, source_version: null,
};

/** Carries a refusal out of the transaction: rolled back and never remembered. */
class LineSetAbort {
  constructor(public readonly result: Result) {}
}

const abort = (code: string, detail: Record<string, unknown> = {}): never => {
  throw new LineSetAbort(err(code, detail));
};

/** One write under the lock; a replay of its key answers what the first call answered. */
export function lockedWrite(ctx: WorkspaceContext, verb: string, key: unknown, write: () => Result): Result {
  if (key !== undefined && (typeof key !== 'string' || key.length === 0)) return err('invalid_input', { field: 'idempotencyKey' });
  const run = (): Result => {
    const result = write();
    if (!result.ok) throw new LineSetAbort(result);
    return result;
  };
  try {
    return key === undefined ? ctx.store.tx(run) : ctx.store.rememberIdempotent(ctx.workspaceId, key as string, verb, run);
  } catch (e) {
    if (e instanceof LineSetAbort) return e.result;
    throw e;
  }
}

// --- reading ------------------------------------------------------------------------------------

export function readLineSet(ctx: WorkspaceContext, id: unknown): LineSetRecord | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db.prepare('SELECT * FROM line_set WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as LineSetRecord | undefined;
}

export function readLineSetRows(ctx: WorkspaceContext, setId: string): LineSetRow[] {
  return ctx.store.db
    .prepare(`SELECT ${ROW_COLUMNS.join(', ')} FROM line_set_row WHERE workspace_id = ? AND line_set_id = ? ORDER BY seq`)
    .all(ctx.workspaceId, setId) as LineSetRow[];
}

/** The discount of a row the way a caller says it. */
function saidDiscount(r: LineSetRow): { discount?: object } {
  const d = discountOf(r);
  return d === null ? {} : { discount: discountSaid(d) };
}

function discountOnRow(d: LineDiscount | null): Pick<LineSetRow, (typeof DISCOUNT_COLUMNS)[number]> {
  const [kind, value, qty] = discountColumns(d);
  return { discount_kind: kind, discount_value: value, discount_qty: qty };
}

/** A row as the reads answer it and as `line_set_save` takes it back. */
function rowView(r: LineSetRow): Record<string, unknown> {
  if (r.kind === 'line') {
    return {
      row: r.seq,
      kind: r.kind,
      itemId: r.item_id,
      description: r.description,
      quantityMilli: r.quantity_milli,
      ...(r.unit !== null ? { unit: r.unit } : {}),
      ...(r.unit_num !== null && r.unit_den !== null ? { unitNum: r.unit_num, unitDen: r.unit_den } : {}),
      unitPriceMinor: r.price_open === 1 ? null : r.unit_price_minor,
      taxCode: r.tax_code,
      ...(r.optional === 1 ? { optional: true } : {}),
      ...(r.cost_center_id !== null ? { costCenterId: r.cost_center_id } : {}),
      ...saidDiscount(r),
    };
  }
  return {
    row: r.seq,
    kind: r.kind,
    ...(r.label !== null ? { label: r.label } : {}),
    ...(r.body !== null ? { body: r.body } : {}),
    ...(r.lang !== null ? { lang: r.lang } : {}),
    ...(r.bound === 1 ? { bound: true } : {}),
    ...(r.hidden === 1 ? { hidden: true } : {}),
    ...(r.source_text_id !== null ? { sourceTextId: r.source_text_id, sourceVersion: r.source_version } : {}),
  };
}

function setView(ctx: WorkspaceContext, s: LineSetRecord): Result {
  const contact = s.contact_id === null ? undefined : (ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, s.contact_id) as { name: string } | undefined);
  return ok({
    lineSet: {
      id: s.id,
      name: s.name,
      contactId: s.contact_id,
      contactName: contact?.name ?? null,
      currency: s.currency,
      createdBy: s.created_by,
      createdAt: s.created_at,
      updatedBy: s.updated_by,
      updatedAt: s.updated_at,
      rows: readLineSetRows(ctx, s.id).map(rowView),
    },
  });
}

export function getLineSet(ctx: WorkspaceContext, input: { lineSetId?: unknown }): Result {
  const s = readLineSet(ctx, input.lineSetId);
  return s === undefined ? err('not_found', { lineSetId: input.lineSetId }) : setView(ctx, s);
}

/** What a set comes to on this draft, as its lines would stand there; null when it does not fit or a price is not known. */
function onDraft(ctx: WorkspaceContext, lineSetId: string, to: LineSetTarget): { addable: boolean; totalMinor: number | null } {
  const plan = savedLines(ctx, { lineSetId }, to);
  if (!plan.ok) return { addable: false, totalMinor: null };
  let totalMinor = 0;
  for (const row of plan.rows) {
    if (row.kind !== 'line' || row.fields.optional === true) continue;
    if (row.waits) return { addable: true, totalMinor: null };
    totalMinor += lineNet(row.judged.quantityMilli as number, row.judged.unitPriceMinor as number, row.discount);
  }
  return { addable: true, totalMinor };
}

/**
 * Every set: with `contactId` that customer's first, then those for everybody, then the others. By name in each group.
 * With `documentId` the customer is that draft's, and each set says what it comes to there.
 */
export function listLineSets(ctx: WorkspaceContext, input: { contactId?: unknown; documentId?: unknown }): Result {
  let contactId = input.contactId ?? null;
  if (contactId !== null && typeof contactId !== 'string') return err('invalid_input', { field: 'contactId' });
  let target: LineSetTarget | null = null;
  let isDraft = false;
  if (input.documentId !== undefined) {
    if (typeof input.documentId !== 'string') return err('invalid_input', { field: 'documentId' });
    if (contactId !== null) return err('invalid_input', { field: 'contactId', reason: 'a document has its customer' });
    const doc = ctx.store.db.prepare('SELECT type, status, contact_id, currency, supply_date FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.documentId) as
      | { type: string; status: string; contact_id: string | null; currency: string; supply_date: string | null }
      | undefined;
    if (doc === undefined) return err('not_found', { documentId: input.documentId });
    contactId = doc.contact_id;
    isDraft = doc.status === 'draft';
    target = { store: 'document', type: doc.type, contactId: doc.contact_id, currency: doc.currency, supplyDate: doc.supply_date, day: dayOfAct(ctx)() };
  }
  // A merge moved the sets to the customer that stayed: one who asks by the older record means that customer.
  const asked = contactId === null ? undefined : readContact(ctx, contactId as string);
  if (asked !== undefined) contactId = resolveMergeChain(ctx, asked).id;
  // The customer's own first, then everybody's; in each the newest first, so a set just kept stands on top (the page picked on 24.12.2026).
  const rows = ctx.store.db
    .prepare(
      `SELECT s.*, c.name AS contact_name,
              (SELECT COUNT(*) FROM line_set_row r WHERE r.workspace_id = s.workspace_id AND r.line_set_id = s.id AND r.kind = 'line') AS line_count,
              (SELECT COUNT(*) FROM line_set_row r WHERE r.workspace_id = s.workspace_id AND r.line_set_id = s.id) AS row_count
         FROM line_set s LEFT JOIN contact c ON c.workspace_id = s.workspace_id AND c.id = s.contact_id
        WHERE s.workspace_id = ?
        ORDER BY CASE WHEN s.contact_id = ? THEN 0 WHEN s.contact_id IS NULL THEN 1 ELSE 2 END, s.created_at DESC, s.rowid DESC`,
    )
    .all(ctx.workspaceId, contactId) as (LineSetRecord & { contact_name: string | null; line_count: number; row_count: number })[];
  return ok({
    lineSets: rows.map((r) => ({
      id: r.id,
      name: r.name,
      contactId: r.contact_id,
      contactName: r.contact_name,
      forCustomer: contactId !== null && r.contact_id === contactId,
      currency: r.currency,
      lineCount: r.line_count,
      rowCount: r.row_count,
      updatedAt: r.updated_at,
      ...(target === null ? {} : isDraft ? onDraft(ctx, r.id, target) : { addable: false, totalMinor: null }),
    })),
    ...(target === null ? {} : { documentCurrency: target.currency }),
  });
}

// --- where the rows of a set come from ----------------------------------------------------------

interface Taken {
  currency: string;
  rows: LineSetRow[];
  /** What the source has and a set does not keep: a head that names its source, a charge that follows its goods. */
  left: Record<string, unknown>[];
}

function unitColumns(ctx: WorkspaceContext, itemId: string | null, stamp: Stamp): Pick<LineSetRow, 'unit' | 'unit_num' | 'unit_den' | 'stock_unit'> {
  const stock = itemId === null ? null : stockUnitOf(ctx, itemId);
  if (stamp.kind === 'unit') return { unit: stamp.unit, unit_num: stamp.num, unit_den: stamp.den, stock_unit: stock };
  return { unit: stamp.label ?? null, unit_num: null, unit_den: null, stock_unit: stock };
}

function chosen(value: unknown, field: string): Set<string> | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string' || v.length === 0)) return abort('invalid_input', { field });
  return new Set(value as string[]);
}

interface StoredDocLine extends DiscountColumns {
  id: string;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit: string | null;
  unit_num: number | null;
  unit_den: number | null;
  unit_price_minor: number;
  price_open: number | null;
  tax_code: string | null;
  optional: number;
  line_total_minor: number;
  cost_center_id: string | null;
}

/** The chosen rows of a document's table, in its order. A line brings the texts that belong to it. */
function fromDocument(ctx: WorkspaceContext, documentId: string, rowIds: unknown): Taken {
  const doc = ctx.store.db.prepare('SELECT type, currency FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { type: string; currency: string } | undefined;
  if (doc === undefined) return abort('not_found', { documentId });
  if (!TYPES.has(doc.type)) abort('not_available', { documentId, type: doc.type, reason: 'the lines of a credit note are those of its invoice: save them from there' });
  const table = documentRows(ctx, documentId);
  const picked = chosen(rowIds, 'from.rowIds');
  if (picked !== null) {
    const unknown = [...picked].filter((id) => !table.some((r) => r.id === id));
    if (unknown.length > 0) abort('row_not_found', { field: 'from.rowIds', ids: unknown });
    for (const id of [...picked]) for (const r of rowWithBound(table, id)) picked.add(r.id);
  }
  const lines = new Map(
    (ctx.store.db
      .prepare('SELECT id, item_id, description, quantity_milli, unit, unit_num, unit_den, unit_price_minor, price_open, tax_code, optional, line_total_minor, cost_center_id, discount_kind, discount_value, discount_qty FROM document_line WHERE workspace_id = ? AND document_id = ?')
      .all(ctx.workspaceId, documentId) as StoredDocLine[]).map((l) => [l.id, l]),
  );
  const parts = new Map(readDocumentParts(ctx, documentId).map((p) => [p.id, p]));
  const rows: LineSetRow[] = [];
  const left: Record<string, unknown>[] = [];
  let line: string | null = null;
  let lineKept = false;
  for (const at of table) {
    const take = picked === null || picked.has(at.id);
    if (at.kind === 'line') {
      line = at.id;
      lineKept = take;
      const l = lines.get(at.id) as StoredDocLine;
      if (!take) continue;
      rows.push({
        ...EMPTY,
        item_id: l.item_id,
        description: l.description,
        quantity_milli: l.quantity_milli,
        ...unitColumns(ctx, l.item_id, l.item_id === null ? { kind: 'stock' } : stampOfColumns(l.unit, l.unit_num, l.unit_den)),
        unit_price_minor: l.price_open === 1 ? 0 : l.unit_price_minor,
        price_open: l.price_open === 1 ? 1 : 0,
        tax_code: l.tax_code,
        optional: l.optional === 1 ? 1 : 0,
        cost_center_id: l.cost_center_id,
        ...discountOnRow(storedDiscount(l)),
      });
      continue;
    }
    if (!take) continue;
    const p = parts.get(at.id);
    if (p === undefined) continue;
    if (p.sourceKind !== null) {
      left.push({ what: 'source_head', id: p.id, source: { kind: p.sourceKind, id: p.sourceId } });
      continue;
    }
    rows.push({
      ...EMPTY,
      kind: p.kind,
      body: p.body,
      label: p.label,
      // A text belongs to the line above it only while that line came along.
      bound: p.bound && line !== null && lineKept ? 1 : 0,
      hidden: p.hidden ? 1 : 0,
      lang: p.lang,
      source_text_id: p.sourceTextId,
      source_version: p.sourceVersion,
    });
  }
  return { currency: doc.currency, rows, left };
}

/** The chosen lines of a D03 order. The quantity is what was ordered, a struck remainder included. */
function fromOrder(ctx: WorkspaceContext, salesOrderId: string, lineIds: unknown): Taken {
  const order = ctx.store.db.prepare('SELECT currency FROM sales_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, salesOrderId) as { currency: string } | undefined;
  if (order === undefined) return abort('not_found', { salesOrderId });
  const stored = ctx.store.db
    .prepare('SELECT id, item_id, description, qty, closed_qty, stamp_unit, unit_num, unit_den, unit_price_rappen, tax_code, ancillary, discount_kind, discount_value, discount_qty FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort, rowid')
    .all(ctx.workspaceId, salesOrderId) as {
    id: string; item_id: string | null; description: string | null; qty: number; closed_qty: number | null; stamp_unit: string | null; unit_num: number | null; unit_den: number | null;
    unit_price_rappen: number; tax_code: string | null; ancillary: number; discount_kind: string | null; discount_value: number | null; discount_qty: number | null;
  }[];
  const picked = chosen(lineIds, 'from.soLineIds');
  if (picked !== null) {
    const unknown = [...picked].filter((id) => !stored.some((l) => l.id === id));
    if (unknown.length > 0) abort('row_not_found', { field: 'from.soLineIds', ids: unknown });
  }
  const rows: LineSetRow[] = [];
  const left: Record<string, unknown>[] = [];
  for (const l of stored) {
    if (picked !== null && !picked.has(l.id)) continue;
    // A shipping charge has no VAT code of its own: it takes that of the goods it goes with, and a set has none yet.
    if (l.ancillary === 1) {
      left.push({ what: 'charge_line', id: l.id });
      continue;
    }
    rows.push({
      ...EMPTY,
      item_id: l.item_id,
      description: l.description,
      quantity_milli: l.qty + (l.closed_qty ?? 0),
      // The order prints the article's own unit beside every line (`lineStamp.ts`): that name is no label.
      ...unitColumns(ctx, l.item_id, l.item_id === null ? { kind: 'stock' } : stampOfColumns(l.stamp_unit, l.unit_num, l.unit_den, stockUnitOf(ctx, l.item_id))),
      unit_price_minor: l.unit_price_rappen,
      tax_code: l.tax_code,
      // An amount agreed for the ordered quantity is taken whole, a struck remainder included.
      ...discountOnRow(discountOfOrderCopy(l, l.qty + (l.closed_qty ?? 0))),
    });
  }
  return { currency: order.currency, rows, left };
}

/** The rows that stayed behind, with their words as they stand now; a row that is gone since has none. */
function leftSaid(ctx: WorkspaceContext, left: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const charge = ctx.store.db.prepare('SELECT description FROM so_line WHERE workspace_id = ? AND id = ?');
  const head = ctx.store.db.prepare('SELECT label FROM document_part WHERE workspace_id = ? AND id = ?');
  return left.map((r) =>
    r.what === 'charge_line'
      ? { ...r, description: (charge.get(ctx.workspaceId, r.id) as { description: string | null } | undefined)?.description ?? null }
      : { ...r, label: (head.get(ctx.workspaceId, r.id) as { label: string | null } | undefined)?.label ?? null },
  );
}

const LINE_KEYS = ['row', 'kind', 'itemId', 'description', 'quantityMilli', 'unit', 'unitNum', 'unitDen', 'unitPriceMinor', 'taxCode', 'optional', 'costCenterId', 'discount'];
const PART_KEYS = ['row', 'kind', 'label', 'body', 'lang', 'bound', 'hidden', 'sourceTextId', 'sourceVersion'];

/** The rows a caller states, in the shape `line_set_get` answers them (`row` is the place read, never set). */
function stated(ctx: WorkspaceContext, given: unknown, held: ReadonlySet<string>): LineSetRow[] {
  if (!Array.isArray(given)) return abort('invalid_input', { field: 'rows' });
  let lineAbove = false;
  return given.map((raw, index): LineSetRow => {
    const at = `rows[${index}]`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return abort('invalid_input', { field: at });
    const r = raw as Record<string, unknown>;
    const kind = (r.kind ?? 'line') as RowKind;
    if (!LINE_SET_ROW_KINDS.includes(kind)) abort('invalid_input', { field: `${at}.kind`, allowed: [...LINE_SET_ROW_KINDS] });
    const keys = kind === 'line' ? LINE_KEYS : PART_KEYS;
    const other = Object.keys(r).find((k) => !keys.includes(k));
    if (other !== undefined) abort('invalid_input', { field: `${at}.${other}`, allowed: keys });
    const text = (k: string): string | null => {
      const v = r[k];
      if (v === undefined || v === null) return null;
      return typeof v === 'string' ? v : abort('invalid_input', { field: `${at}.${k}` });
    };
    const flag = (k: string): number => {
      if (r[k] !== undefined && typeof r[k] !== 'boolean') abort('invalid_input', { field: `${at}.${k}` });
      return r[k] === true ? 1 : 0;
    };
    if (kind !== 'line') {
      const bound = flag('bound');
      if (bound === 1 && (kind !== 'text' || !lineAbove)) abort('invalid_input', { field: `${at}.bound`, reason: 'only a text belongs to the line above it, and a line must stand there' });
      const version = r.sourceVersion ?? null;
      if (version !== null && !Number.isSafeInteger(version)) abort('invalid_input', { field: `${at}.sourceVersion` });
      return { ...EMPTY, kind, label: text('label'), body: text('body'), lang: text('lang'), bound, hidden: flag('hidden'), source_text_id: text('sourceTextId'), source_version: version as number | null };
    }
    lineAbove = true;
    return statedLine(ctx, r, at, { itemId: text('itemId') || null, description: text('description'), taxCode: text('taxCode') || null, unit: text('unit') || null, optional: flag('optional'), costCenterId: text('costCenterId') || null }, held);
  });
}

function statedLine(
  ctx: WorkspaceContext,
  r: Record<string, unknown>,
  at: string,
  v: { itemId: string | null; description: string | null; taxCode: string | null; unit: string | null; optional: number; costCenterId: string | null },
  held: ReadonlySet<string>,
): LineSetRow {
  const whole = (k: string, fallback: number | null): number | null => {
    const n = r[k] ?? fallback;
    if (n !== null && (!Number.isSafeInteger(n) || (n as number) < 0)) abort('invalid_input', { field: `${at}.${k}`, reason: 'a whole number, not below 0' });
    return n as number | null;
  };
  const quantityMilli = whole('quantityMilli', 1000) as number;
  const price = whole('unitPriceMinor', null);
  if (v.itemId === null && (v.description === null || v.description.trim() === '')) abort('invalid_input', { field: `${at}.description`, reason: 'a line names an article or has a text' });
  if (v.taxCode !== null && v.taxCode !== 'none' && taxCode(ctx, v.taxCode) === undefined) abort('invalid_reference', { field: `${at}.taxCode`, taxCode: v.taxCode });
  const centre = costCentreRefusal(ctx, v.costCenterId, undefined, held);
  if (centre !== null) throw new LineSetAbort({ ...centre, field: `${at}.costCenterId` });
  const settled = settleDiscount(ctx, { itemId: v.itemId, quantityMilli }, { discount: r.discount }, undefined, 0);
  const above = settled.ok ? aboveLineRefusal(quantityMilli, price ?? 0, settled.discount, 0, price === null) : settled.result;
  if (!settled.ok || above !== null) {
    const { position: _none, field, ...said } = above as unknown as Record<string, unknown>;
    void _none;
    throw new LineSetAbort({ ...said, field: `${at}.${String(field)}` } as unknown as Result);
  }
  let stamp: Stamp = { kind: 'stock' };
  if (v.itemId === null) {
    if (v.unit !== null || r.unitNum != null || r.unitDen != null) abort('invalid_input', { field: `${at}.unit`, reason: 'a unit belongs to an article: write it into the text of a free line' });
  } else {
    if (ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, v.itemId) === undefined) abort('invalid_reference', { field: `${at}.itemId`, itemId: v.itemId });
    // The unit a line of a document would get for the same words (`lineDecision.ts`).
    const d = decideLines(ctx, [], [{ itemId: v.itemId, quantityMilli, ...(v.unit !== null ? { unit: v.unit } : {}), unitNum: r.unitNum, unitDen: r.unitDen, ...(price !== null ? { unitPriceMinor: price } : {}) }], { idKey: 'id', context: 'create', scope: { documentDate: dayOfAct(ctx) } });
    if (!d.ok) throw new LineSetAbort({ ...d.result, field: `${at}.unit` } as unknown as Result);
    const decision = decisionOf(d.lines[0]);
    if (decision?.kind === 'decided') stamp = decision.stamp;
    else if (v.unit !== null && v.unit !== stockUnitOf(ctx, v.itemId)) abort('setting_off', { field: `${at}.unit`, setting: 'items.units', unit: v.unit });
  }
  return {
    ...EMPTY,
    item_id: v.itemId,
    description: v.description,
    quantity_milli: quantityMilli,
    ...unitColumns(ctx, v.itemId, stamp),
    unit_price_minor: price ?? 0,
    price_open: price === null ? 1 : 0,
    tax_code: v.taxCode,
    optional: v.optional,
    cost_center_id: v.costCenterId,
    ...discountOnRow(settled.discount),
  };
}

// --- the writes ---------------------------------------------------------------------------------

export interface SaveLineSetInput {
  lineSetId?: unknown;
  name?: unknown;
  contactId?: unknown;
  from?: unknown;
  rows?: unknown;
  currency?: unknown;
  idempotencyKey?: unknown;
}

function takeRows(ctx: WorkspaceContext, input: SaveLineSetInput, contactId: string | null, held: ReadonlySet<string>): Taken | null {
  if (input.from !== undefined && input.rows !== undefined) abort('invalid_input', { field: 'rows', reason: 'the rows come from a document or are stated, not both' });
  if (input.currency !== undefined && input.rows === undefined) abort('invalid_input', { field: 'currency', reason: 'a set saved from a document has its currency' });
  if (input.from !== undefined) {
    const from = input.from;
    if (typeof from !== 'object' || from === null || Array.isArray(from)) return abort('invalid_input', { field: 'from' });
    const f = from as Record<string, unknown>;
    const other = Object.keys(f).find((k) => !['documentId', 'rowIds', 'salesOrderId', 'soLineIds'].includes(k));
    if (other !== undefined) abort('invalid_input', { field: `from.${other}` });
    if (typeof f.documentId === 'string' && f.salesOrderId === undefined && f.soLineIds === undefined) return fromDocument(ctx, f.documentId, f.rowIds);
    if (typeof f.salesOrderId === 'string' && f.documentId === undefined && f.rowIds === undefined) return fromOrder(ctx, f.salesOrderId, f.soLineIds);
    return abort('invalid_input', { field: 'from', reason: 'documentId with rowIds, or salesOrderId with soLineIds' });
  }
  if (input.rows === undefined) return null;
  if (input.currency !== undefined && !isCurrencyCode(input.currency)) abort('invalid_currency', { currency: input.currency });
  return { currency: (input.currency as string | undefined) ?? documentCurrencyFor(ctx, contactId), rows: stated(ctx, input.rows, held), left: [] };
}

/** `line_set_save`: a new set, or with `lineSetId` a changed one (what the call leaves out stays). */
export function saveLineSet(ctx: WorkspaceContext, input: SaveLineSetInput): Result {
  const saved = lockedWrite(ctx, 'line_set_save', input.idempotencyKey, () => {
    const was = input.lineSetId === undefined ? undefined : readLineSet(ctx, input.lineSetId);
    if (input.lineSetId !== undefined && was === undefined) return err('not_found', { lineSetId: input.lineSetId });
    if (input.name !== undefined && typeof input.name !== 'string') return err('invalid_input', { field: 'name' });
    const name = (input.name as string | undefined)?.trim() ?? was?.name ?? '';
    if (name.length === 0 || name.length > NAME_MAX) return err('invalid_input', { field: 'name', maxLength: NAME_MAX });
    const contactId = input.contactId === undefined ? (was?.contact_id ?? null) : input.contactId === null || input.contactId === '' ? null : input.contactId;
    if (contactId !== null && typeof contactId !== 'string') return err('invalid_input', { field: 'contactId' });
    if (contactId !== null && contactId !== was?.contact_id) {
      if (ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) === undefined) return err('invalid_reference', { field: 'contactId', contactId });
      const guard = contactDocumentGuard(ctx, contactId, undefined);
      if (guard !== null && 'ok' in guard && !guard.ok && guard.error === 'contact_merged') return guard;
      if (isContactErased(ctx, contactId)) return err('not_available', { field: 'contactId', reason: 'contact_erased' });
    }
    // Asked only when the name or the customer moves: a merge may have left two sets of one name, and both stay editable.
    if (was === undefined || name !== was.name || contactId !== was.contact_id) {
      const others = ctx.store.db.prepare('SELECT id, name FROM line_set WHERE workspace_id = ? AND contact_id IS ? AND id <> ?').all(ctx.workspaceId, contactId, was?.id ?? '') as { id: string; name: string }[];
      const taken = others.find((o) => o.name.toLowerCase() === name.toLowerCase());
      if (taken !== undefined) return err('name_taken', { field: 'name', name: taken.name, lineSetId: taken.id });
    }
    // A set sent back as it was read keeps a cost centre archived since; it is named when the set is added.
    const held = new Set(was === undefined ? [] : readLineSetRows(ctx, was.id).flatMap((r) => r.cost_center_id ?? []));
    const taken = takeRows(ctx, input, contactId, held);
    if (taken === null && was === undefined) return err('invalid_input', { field: 'from', reason: 'a new set takes the lines of a document or the rows you state' });
    if (taken !== null && !taken.rows.some((r) => r.kind === 'line')) return err('invalid_input', { field: input.rows !== undefined ? 'rows' : 'from', reason: 'a set holds at least one line', ...(taken.left.length > 0 ? { left: leftSaid(ctx, taken.left) } : {}) });
    if (taken !== null && taken.rows.length > MAX_LINE_SET_ROWS) return err('invalid_input', { field: input.rows !== undefined ? 'rows' : 'from', max: MAX_LINE_SET_ROWS, rows: taken.rows.length });

    const now = ctx.clock.now();
    const id = was?.id ?? ctx.ids.next('lineset');
    if (was === undefined) {
      ctx.store.db
        .prepare('INSERT INTO line_set (id, workspace_id, name, contact_id, currency, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, name, contactId, (taken as Taken).currency, ctx.actor, now, ctx.actor, now);
    } else {
      ctx.store.db
        .prepare('UPDATE line_set SET name = ?, contact_id = ?, currency = ?, updated_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(name, contactId, taken?.currency ?? was.currency, ctx.actor, now, ctx.workspaceId, id);
    }
    if (taken !== null) {
      ctx.store.db.prepare('DELETE FROM line_set_row WHERE workspace_id = ? AND line_set_id = ?').run(ctx.workspaceId, id);
      const insert = ctx.store.db.prepare(`INSERT INTO line_set_row (id, workspace_id, line_set_id, ${ROW_COLUMNS.join(', ')}) VALUES (?, ?, ?, ${ROW_COLUMNS.map(() => '?').join(', ')})`);
      taken.rows.forEach((r, index) => {
        const row: LineSetRow = { ...r, seq: index + 1 };
        insert.run(ctx.ids.next('linesetrow'), ctx.workspaceId, id, ...ROW_COLUMNS.map((c) => row[c]));
      });
    }
    // Given away, nothing says any more whose it was: like a deletion.
    if (was !== undefined && was.contact_id !== null && was.contact_id !== contactId) emptyStoredWords(ctx, new Set([id]));
    return ok({ lineSetId: id, left: taken?.left ?? [] });
  });
  if (!saved.ok) return saved;
  // Remembered is which set it was and which rows stayed behind, never their words (`erasedWords.ts`): the answer is read, also
  // when the call comes again.
  const { lineSetId, left } = saved as unknown as { lineSetId: string; left: Record<string, unknown>[] };
  const set = readLineSet(ctx, lineSetId);
  return ok({ lineSetId, ...(set === undefined ? { lineSet: null } : (setView(ctx, set) as unknown as Record<string, unknown>)), left: leftSaid(ctx, left) });
}

/** `line_set_delete`: the set and its rows. The documents it was added to keep their lines. */
export function deleteLineSet(ctx: WorkspaceContext, input: { lineSetId?: unknown; idempotencyKey?: unknown }): Result {
  return lockedWrite(ctx, 'line_set_delete', input.idempotencyKey, () => {
    const s = readLineSet(ctx, input.lineSetId);
    if (s === undefined) return err('not_found', { lineSetId: input.lineSetId });
    // Once the set is gone nothing says whose it was: what holds its words beside it goes now, not at the customer's erasure.
    if (s.contact_id !== null) emptyStoredWords(ctx, new Set([s.id]));
    ctx.store.db.prepare('DELETE FROM line_set_row WHERE workspace_id = ? AND line_set_id = ?').run(ctx.workspaceId, s.id);
    ctx.store.db.prepare('DELETE FROM line_set WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, s.id);
    return ok({ lineSetId: s.id, deleted: true });
  });
}

// --- adding a set -------------------------------------------------------------------------------

/** The draft a set goes to, as it stands at that moment. */
export interface LineSetTarget {
  store: 'document' | 'sales_order';
  /** The document's type; null for a D03 order. */
  type: string | null;
  contactId: string | null;
  currency: string;
  supplyDate: string | null;
  /** The day the draft is priced on. */
  day: string;
}

/** A row ready to be added: a line as an editor states it (`fields`) and as the gates judged it, or a part. */
export type SavedRow =
  | { kind: 'line'; fields: Record<PropertyKey, unknown>; judged: FilledLine; seq: number; discount: LineDiscount | null; costCenterId: string | null; /** Its price is not known yet. */ waits: boolean }
  | { kind: 'part'; part: Record<string, unknown> };

/** §H-TENANT: the code as this book has it. */
function taxCode(ctx: WorkspaceContext, code: string): { kind: string; active: number } | undefined {
  return ctx.store.db.prepare('SELECT kind, active FROM tax_code WHERE workspace_id = ? AND code = ? ORDER BY valid_from DESC LIMIT 1').get(ctx.workspaceId, code) as { kind: string; active: number } | undefined;
}

/** A free line's code; an article's is judged by the filler. The same three answers. */
function codeProblem(ctx: WorkspaceContext, code: string | null): Result | null {
  if (code === null || code === 'none') return null;
  const row = taxCode(ctx, code);
  if (row === undefined) return err('invalid_reference', { field: 'taxCode', taxCode: code });
  if (!SALE_TAX_KINDS.has(row.kind)) return err('tax_code_wrong_direction', { taxCode: code, kind: row.kind });
  return row.active === 1 ? null : err('archived_tax_code', { field: 'taxCode', taxCode: code });
}

const savedStamp = (r: LineSetRow): Stamp => stampOfColumns(r.unit, r.unit_num, r.unit_den);

/**
 * How a saved line names its unit. A stock-unit line says so by name: with units on, a line without a unit takes the
 * unit the article is sold in, and 3 pieces would become 3 boxes.
 */
function unitFields(ctx: WorkspaceContext, r: LineSetRow): Record<PropertyKey, unknown> {
  const stamp = savedStamp(r);
  if (stamp.kind === 'unit') return { unit: stamp.unit, unitNum: stamp.num, unitDen: stamp.den };
  if (!unitsOn(ctx)) return {};
  const stock = stockUnitOf(ctx, r.item_id as string);
  if (stock !== null) return { unit: stock, unitNum: 1, unitDen: 1, ...(stamp.label !== undefined ? { [LABEL]: stamp.label } : {}) };
  return stamp.label !== undefined ? { unit: stamp.label } : {};
}

function judgeLine(ctx: WorkspaceContext, r: LineSetRow, set: LineSetRecord, prices: LineSetPrices, to: LineSetTarget): { problems: Result[]; row: SavedRow | null } {
  const problems: Result[] = [];
  const article = r.item_id !== null;
  const asked = article && prices === 'current';
  const open = !asked && r.price_open === 1;
  const price = asked || open ? null : (r.unit_price_minor as number);
  if (r.optional === 1 && to.type !== 'quote') problems.push(err('invalid_input', { field: 'optional', type: to.type ?? 'sales_order', reason: 'only a quote has optional positions' }));
  if (price !== null && price !== 0 && set.currency !== to.currency) problems.push(err('currency_mismatch', { priceCurrency: set.currency, documentCurrency: to.currency }));
  // An amount off is in the currency of the set, whatever price the line gets.
  else if (r.discount_value !== null && r.discount_value !== 0 && r.discount_kind !== 'percent' && set.currency !== to.currency) problems.push(err('currency_mismatch', { field: 'discount', priceCurrency: set.currency, documentCurrency: to.currency }));
  // An order line has no cost centre: `lineSetOrder.ts` names it as left.
  const centre = to.store === 'document' ? costCentreRefusal(ctx, r.cost_center_id, undefined) : null;
  if (centre !== null) problems.push(centre);
  if (open && to.store === 'sales_order') problems.push(err('line_without_price', { reason: 'an order line needs its price' }));

  const base = {
    itemId: r.item_id,
    description: r.description,
    quantityMilli: r.quantity_milli as number,
    taxCode: r.tax_code,
    ...(r.optional === 1 ? { optional: true } : {}),
  };
  let judged: FilledLine;
  let waiting = open;
  let unit: Record<PropertyKey, unknown> = {};
  if (article) {
    const itemId = r.item_id as string;
    const stock = stockUnitOf(ctx, itemId);
    const exists = ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) !== undefined;
    if (!exists) return { problems: [...problems, err('unknown_item', { itemId })], row: null };
    if (r.stock_unit !== null && r.stock_unit !== stock) problems.push(err('unit_factor_changed', { itemId, unit: r.stock_unit, live: stock, reason: 'the article is counted in another unit now' }));
    unit = unitFields(ctx, r);
    const saved = savedStamp(r);
    if (!unitsOn(ctx) && saved.kind === 'stock' && saved.label !== undefined) problems.push(err('setting_off', { setting: 'items.units', unit: saved.label }));
    // Under `name_only` the fill asks no price, and the line of a document waits for one (`documentEdit.ts`).
    const waits = open || (asked && to.store === 'document' && getSetting<string>(ctx, 'items.line.fill') === 'name_only');
    waiting = waits;
    // No stored line stands behind it, so no price is kept across a currency (`currency_mismatch` above is the rule here).
    const d = decideLines(ctx, [], [{ ...base, ...unit, fillFromItem: true, ...(waits ? { unitPriceMinor: 0 } : price !== null ? { unitPriceMinor: price } : {}) } as Record<PropertyKey, unknown>], { idKey: 'id', context: 'update', currencyChanges: false, scope: { supplyDate: to.supplyDate, documentDate: to.day } });
    if (!d.ok) return { problems: [...problems, d.result], row: null };
    const decision = decisionOf(d.lines[0]);
    // A second wall: the unit is stated whole above, so the decision has refused a changed factor already.
    if (decision?.kind === 'decided' && !sameUnit(decision.stamp, saved)) problems.push(err('unit_factor_changed', { itemId, unit: r.unit, reason: 'the line would count in another unit than it was saved in' }));
    const filled = fill(ctx, d.lines[0] as LineFillInput, r.seq, to);
    if (!filled.ok) return { problems: [...problems, filled], row: null };
    judged = (filled as unknown as LineFillOk).line;
  } else {
    const code = codeProblem(ctx, r.tax_code);
    if (code !== null) problems.push(code);
    const filled = fill(ctx, { ...base, unitPriceMinor: price ?? 0 }, r.seq, to);
    if (!filled.ok) return { problems: [...problems, filled], row: null };
    judged = (filled as unknown as LineFillOk).line;
  }
  if (to.store === 'sales_order') {
    const code = needsTaxCode(ctx, [judged], {}, to.day);
    if (code !== null) problems.push(err('needs_tax_code', { field: 'taxCode' }));
  }
  const above = aboveLineRefusal(base.quantityMilli, judged.unitPriceMinor as number, discountOf(r), r.seq, waiting);
  if (above !== null) problems.push(above);
  if (problems.length > 0) return { problems, row: null };
  // What no fill decides goes along as it was saved.
  const own = { ...(to.store === 'document' && r.cost_center_id !== null ? { costCenterId: r.cost_center_id } : {}), ...saidDiscount(r) };
  // An open article line is stated whole: a fill would ask the price that is not known yet.
  const fields: Record<PropertyKey, unknown> = open
    ? { ...base, ...own, ...unit, description: judged.description ?? null, taxCode: judged.taxCode ?? null, unitPriceMinor: null }
    : { ...base, ...own, ...unit, ...(article ? { fillFromItem: true } : {}), ...(price !== null ? { unitPriceMinor: price } : {}) };
  return { problems, row: { kind: 'line', fields, judged, seq: r.seq, discount: discountOf(r), costCenterId: r.cost_center_id, waits: waiting } };
}

function fill(ctx: WorkspaceContext, line: LineFillInput, position: number, to: LineSetTarget): Result {
  return fillLineFromItem(ctx, line, position, {
    verb: to.store === 'document' ? 'document' : 'sales_order',
    legacyContactId: to.contactId,
    contactId: to.contactId,
    currency: to.currency,
    supplyDate: to.supplyDate,
    documentDate: to.day,
    documentType: to.type,
    // D04.2: an order line is written from this fill, so it is the one that says how the price was made.
    explain: to.store === 'sales_order',
  });
}

/**
 * The rows of a set, judged for the draft they go to. Reads only. Every row that no longer fits is named at once, and
 * then nothing is handed back: a set is added whole or not at all.
 */
export function savedLines(ctx: WorkspaceContext, input: { lineSetId?: unknown; prices?: unknown; withoutTexts?: unknown }, to: LineSetTarget): Result<{ set: LineSetRecord; prices: LineSetPrices; rows: SavedRow[] }> {
  const refuse = (code: string, detail: Record<string, unknown>) => err(code, detail) as Err;
  if (input.prices !== undefined && !LINE_SET_PRICES.includes(input.prices as LineSetPrices)) return refuse('invalid_input', { field: 'prices', allowed: [...LINE_SET_PRICES] });
  if (to.type !== null && !TYPES.has(to.type)) return refuse('not_available', { type: to.type, reason: 'a set is added to a quote, an order or an invoice' });
  const set = readLineSet(ctx, input.lineSetId);
  if (set === undefined) return refuse('not_found', { field: 'lineSetId', lineSetId: input.lineSetId });
  const prices = (input.prices as LineSetPrices | undefined) ?? getSetting<LineSetPrices>(ctx, LINE_SET_PRICES_SETTING);
  const stored = readLineSetRows(ctx, set.id);
  const texts = stored.filter((r) => r.kind !== 'line');
  if (to.store === 'sales_order' && texts.length > 0 && input.withoutTexts !== true) {
    return refuse('rows_not_on_order', { lineSetId: set.id, rows: texts.map((r) => ({ row: r.seq, kind: r.kind, text: r.label ?? r.body })), wayOut: ['withoutTexts: true'] });
  }
  const rows: SavedRow[] = [];
  const problems: Record<string, unknown>[] = [];
  for (const r of stored) {
    if (r.kind !== 'line') {
      if (to.store === 'sales_order') continue;
      rows.push({
        kind: 'part',
        part: { kind: r.kind, body: r.body, label: r.label, hidden: r.hidden === 1, lang: r.lang, bound: r.bound === 1, sourceTextId: r.source_text_id, sourceVersion: r.source_version },
      });
      continue;
    }
    const judged = judgeLine(ctx, r, set, prices, to);
    for (const p of judged.problems) {
      const { ok: _ok, position: _position, line: _line, ...said } = p as unknown as Record<string, unknown>;
      void _ok;
      void _position;
      void _line;
      problems.push({ row: r.seq, description: r.description ?? itemName(ctx, r.item_id), ...(r.item_id !== null ? { itemId: r.item_id } : {}), ...said });
    }
    if (judged.row !== null) rows.push(judged.row);
  }
  if (problems.length > 0) return refuse('line_set_not_addable', { lineSetId: set.id, name: set.name, problems });
  return ok({ set, prices, rows });
}

function itemName(ctx: WorkspaceContext, itemId: string | null): string | null {
  if (itemId === null) return null;
  return (ctx.store.db.prepare('SELECT name FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { name: string } | undefined)?.name ?? null;
}
