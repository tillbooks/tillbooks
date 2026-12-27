/**
 * D00 G1 (R1): THE ONE LINE WRITER. Re-cut 19.12.2026 (`docs/planning/critics/g1-recut-design-1912.md`, v2 wins).
 *
 * Three code critics failed G1 on one class: a line whose unit price belongs to another factor than the line's stamp.
 * Each fix listed writers by grep and each round found one more, because the code treated a unit's NAME as its
 * identity. The re-cut makes two things exact:
 *
 *  - A PRICED UNIT IS A TRIPLE `{ unit, num, den }` (`PricedUnit`). A price is only ever resolved together with the
 *    factor it was resolved for, and travels as one value (`UnitPrice`, built by the resolver or by `manualPrice` on
 *    a line's own stamp). A name alone is never a priced unit: when the factor of "box" goes from 12 to 10, a price per
 *    box of 10 is a different value from a price per box of 12, and the guard below tells them apart.
 *  - ONE WRITER FOR EVERY MONEY AND STAMP COLUMN OF A LINE. `quantity_milli`, `unit_price_minor`, `line_total_minor`,
 *    `unit`, `unit_num`, `unit_den` of `document_line`, and `qty`, `unit_price_rappen`, `unit_price_base_rappen`,
 *    `stamp_unit`, `unit_num`, `unit_den` of `so_line`, are written only here: the two INSERTs, `updateLinePrice`,
 *    `restampLine`, `updateSoLineQuantity`, `closeSoLineQuantity` and the stamp updates.
 *    `test/masterdata/line-money-writer-guard.test.mjs` reads those columns from the schema per table and fails on any
 *    INSERT or UPDATE of them anywhere else in `src/` (the backup restore, which copies whole rows, is named there).
 *
 * Before it writes, `assertLineStamp` refuses (throws `unit_stamp_missing`, an internal invariant) a line that names
 * an item and a unit other than its stock unit, the item has a factor for that unit, and the line carries no whole
 * factor stamp; a line with half a stamp; and a line whose unit price was resolved for another TRIPLE than the one it
 * is written in (`PRICED_IN`). A verb meets a named refusal before it gets here (THE decider, `lineDecision.ts`: `unit_factor_invalid`,
 * `unit_factor_changed`); the throw is the backstop for a path that skipped that check.
 *
 * D278: with `items.units` off a unit label is a label (no factor applies), exactly as before: only a half stamp or a
 * price tagged for another unit is refused, and neither can occur off.
 */

import type { WorkspaceContext } from '../context.js';
import { knowsUnit, stockUnitOf, unitFactor, unitsOn, type UnitDay } from './itemUnits.js';
import { DECIDED, decisionOf, type LineDecision, type Stamp } from './lineDecision.js';
import type { AgreedPrice } from './agreedPrice.js';
import { lineNet, type LineDiscount } from './lineAmount.js';
import { aboveLineRefusal, discountColumns, DiscountRefused, discountOf, type DiscountColumns } from './lineDiscount.js';
import { WRITTEN, freshStamp } from './writtenAccount.js';
import { EXPLAINED, TRACE, newTrace, pointerOf, type Explained, type TraceWord } from './priceTrace.js';

/**
 * A priced unit: the unit's name AND the factor it stood for when the price was resolved (`num`/`den` stock units per
 * one of it; the stock unit is 1/1, an item with no stock unit has the name null). The guard compares all three.
 */
export interface PricedUnit {
  readonly unit: string | null;
  readonly num: number;
  readonly den: number;
  /** D04.2: how the price was made, when the caller asked for it. Travels with the price, never part of a comparison. */
  readonly [EXPLAINED]?: Explained;
}

declare const UNIT_PRICE_BRAND: unique symbol;

/**
 * A unit price together with the priced unit it is a price of. Branded, so a raw number or a name-only price does not
 * type-check where a price is written; built only by the resolver (`unitPriceFor`) and by `manualPrice` (a price a
 * person typed, on the line's own stamp). The brand is compile-time help: the runtime check is `assertLineStamp`.
 */
export type UnitPrice = PricedUnit & { readonly minor: number; readonly [UNIT_PRICE_BRAND]: true };

/** The resolver's constructor of a `UnitPrice` (the resolver is the one place a price meets its factor). */
export function unitPriceFor(minor: number, unit: string | null, num: number, den: number): UnitPrice {
  return { minor, unit, num, den } as UnitPrice;
}

/** A price a person typed for a line, priced in the line's own stamp (no stamp: the stock unit, 1/1). */
export function manualPrice(line: { unit?: string | null; unitNum?: number | null; unitDen?: number | null }, stockUnit: string | null, minor: number): UnitPrice {
  const whole = typeof line.unit === 'string' && line.unit.length > 0 && positiveInt(line.unitNum) && positiveInt(line.unitDen);
  return whole ? unitPriceFor(minor, line.unit as string, line.unitNum as number, line.unitDen as number) : unitPriceFor(minor, stockUnit, 1, 1);
}

/**
 * The resolver's price a fill put on a line, as a `UnitPrice`: the line's unit price with the triple the resolver
 * tagged it with (`PRICED_IN`). Null when the fill did not resolve the price (a typed price, a serialised line).
 */
export function filledUnitPrice(line: { unitPriceMinor?: number | null; [PRICED_IN]?: PricedUnit | null }): UnitPrice | null {
  const tag = line[PRICED_IN];
  if (tag === undefined || tag === null || typeof line.unitPriceMinor !== 'number') return null;
  const price = unitPriceFor(line.unitPriceMinor, tag.unit, tag.num, tag.den);
  return tag[EXPLAINED] === undefined ? price : { ...price, [EXPLAINED]: tag[EXPLAINED] };
}

/** Whether two priced units are the same: the name AND the factor (never the name alone). */
export function samePricedUnit(a: PricedUnit, b: PricedUnit): boolean {
  return (a.unit ?? null) === (b.unit ?? null) && a.num === b.num && a.den === b.den;
}

/**
 * The priced unit a fill resolved a line's unit price for (the triple). A symbol, so it rides along an engine path (a
 * spread copies it) and can never arrive from a caller's JSON; a path that serialises the line simply loses it, and
 * the price check then does not run.
 */
export const PRICED_IN: unique symbol = Symbol('till.g1.pricedIn');

/** The internal invariant a line writer throws: a path wrote, or tried to write, a line without its unit stamp. */
export class UnitStampMissing extends Error {
  readonly code = 'unit_stamp_missing';
  constructor(readonly detail: Record<string, unknown>) {
    super(`unit_stamp_missing: ${JSON.stringify(detail)}`);
    this.name = 'UnitStampMissing';
  }
}

/** The keys of a line the guard reads (both line tables use these names on the way in). */
export interface GuardedLine {
  itemId?: string | null;
  unit?: string | null;
  unitNum?: number | null;
  unitDen?: number | null;
  [PRICED_IN]?: PricedUnit | null;
  /** D04.2: which trace the line points to, said by the path (`priceTrace.ts`). */
  [TRACE]?: TraceWord | null;
  /** V7: the account the line was written with, when the path knows it (`writtenAccount.ts`). */
  [WRITTEN]?: string | null;
}

function positiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/**
 * THE GUARD. Returns the stamp to write (whole, or null when the line is in its stock unit or names no item).
 * Throws `UnitStampMissing` for a line no writer may store.
 */
export function assertLineStamp(ctx: WorkspaceContext, line: GuardedLine, where: string): { unit: string; unitNum: number; unitDen: number } | null {
  const itemId = typeof line.itemId === 'string' && line.itemId.length > 0 ? line.itemId : null;
  const named = typeof line.unit === 'string' && line.unit.length > 0 ? line.unit : null;
  const hasNum = line.unitNum !== undefined && line.unitNum !== null;
  const hasDen = line.unitDen !== undefined && line.unitDen !== null;
  const whole = named !== null && positiveInt(line.unitNum) && positiveInt(line.unitDen);
  if (itemId === null) return null;
  // A half stamp: a factor without its unit, or a unit with half a factor. Never written, never read as a factor.
  if (!whole && (hasNum || hasDen)) {
    throw new UnitStampMissing({ where, itemId, unit: named, unitNum: line.unitNum ?? null, unitDen: line.unitDen ?? null, reason: 'half a unit stamp' });
  }
  const stock = stockUnitOf(ctx, itemId);
  if (!whole && named !== null && named !== stock && unitsOn(ctx) && knowsUnit(ctx, itemId, named)) {
    throw new UnitStampMissing({ where, itemId, unit: named, stockUnit: stock, reason: 'a line in another unit than the stock unit carries its factor' });
  }
  if (Object.prototype.hasOwnProperty.call(line, PRICED_IN)) {
    const pricedIn = line[PRICED_IN] ?? null;
    const writtenIn = writtenUnit(line, stock);
    // The whole triple: a price per box of 10 on a line stamped box of 12 is refused, though both say "box".
    if (pricedIn === null || !samePricedUnit(pricedIn, writtenIn)) {
      throw new UnitStampMissing({ where, itemId, pricedIn, writtenIn, reason: 'the unit price was resolved for another unit or factor than the line is written in' });
    }
  }
  return whole ? { unit: named as string, unitNum: line.unitNum as number, unitDen: line.unitDen as number } : null;
}

/** The stamp columns a writer stores: a whole triple, a label on the stock unit (name, no factor), or none. */
export interface WrittenStamp {
  unit: string;
  unitNum: number | null;
  unitDen: number | null;
}

/** The priced unit of a decided stamp: its triple, or the stock unit at 1/1 (a label prices as the stock unit). */
export function pricedUnitOf(stamp: Stamp, stockUnit: string | null): PricedUnit {
  return stamp.kind === 'unit' ? { unit: stamp.unit, num: stamp.num, den: stamp.den } : { unit: stockUnit, num: 1, den: 1 };
}

/**
 * GUARD 4 (design v4.4 section 9): the writer reads the stamp from the line's `DECIDED`, never from `line.unit`, and
 * compares the line it is handed with that frozen decision BY VALUE. With `items.units` on, an item line is refused
 * (`unit_stamp_missing`) unless it carries a decision, its unit keys equal the decided stamp (label included), a kept
 * or sent price equals the decision's, a resolved price carries `PRICED_IN` equal to the stamp's priced unit, and the
 * written quantity is the one the exactness check ran on. Units off (D278, section 7): a line with no decision is
 * today's line, and a whole stamp is written only as a decision (a kept stamp, or the stock unit at 1/1).
 */
export function decidedStamp(
  ctx: WorkspaceContext,
  line: GuardedLine,
  written: { priceMinor: number; quantityMilli: number },
  where: string,
): WrittenStamp | null {
  const itemId = typeof line.itemId === 'string' && line.itemId.length > 0 ? line.itemId : null;
  if (itemId === null) return null;
  const d = decisionOf(line);
  if (d === undefined || d.kind !== 'decided') {
    if (unitsOn(ctx)) throw new UnitStampMissing({ where, itemId, reason: 'an item line reaches the writer without its decision (lineDecision.ts)' });
    const legacy = assertLineStamp(ctx, line, where);
    if (legacy !== null) throw new UnitStampMissing({ where, itemId, unit: legacy.unit, reason: 'with items.units off a whole stamp is written only as a kept decision' });
    return null;
  }
  return checkDecided(ctx, itemId, line, d, written, where);
}

function checkDecided(
  ctx: WorkspaceContext,
  itemId: string,
  line: GuardedLine,
  d: Extract<LineDecision, { kind: 'decided' }>,
  written: { priceMinor: number; quantityMilli: number },
  where: string,
): WrittenStamp | null {
  const st = d.stamp;
  const fail = (reason: string, extra: Record<string, unknown> = {}): never => {
    throw new UnitStampMissing({ where, itemId, stamp: st, reason, ...extra });
  };
  const named = typeof line.unit === 'string' && line.unit.length > 0 ? line.unit : null;
  const num = line.unitNum ?? null;
  const den = line.unitDen ?? null;
  if (st.kind === 'unit') {
    if (named !== st.unit || num !== st.num || den !== st.den) fail('the line\'s unit keys are not its decided stamp', { unit: named, unitNum: num, unitDen: den });
  } else if (named !== (st.label ?? null) || num !== null || den !== null) {
    fail('the line\'s unit keys are not its decided stamp', { unit: named, unitNum: num, unitDen: den });
  }
  const stock = stockUnitOf(ctx, itemId);
  const pricedIn = Object.prototype.hasOwnProperty.call(line, PRICED_IN) ? (line[PRICED_IN] ?? null) : undefined;
  if (d.price.source === 'resolved') {
    if (pricedIn === undefined || pricedIn === null || !samePricedUnit(pricedIn, pricedUnitOf(st, stock))) fail('a resolved price is priced in another unit than the decided stamp', { pricedIn: pricedIn ?? null });
  } else {
    if (written.priceMinor !== d.price.minor) fail('the written price is not the decided one', { written: written.priceMinor, decided: d.price.minor });
    if (pricedIn !== undefined && (pricedIn === null || !samePricedUnit(pricedIn, pricedUnitOf(st, stock)))) fail('the unit price was resolved for another unit or factor than the line is written in', { pricedIn });
  }
  if (d.quantityMilli !== null && written.quantityMilli !== d.quantityMilli) fail('the written quantity is not the one the decision checked', { written: written.quantityMilli, decided: d.quantityMilli });
  if (st.kind === 'unit') return { unit: st.unit, unitNum: st.num, unitDen: st.den };
  return typeof st.label === 'string' && st.label.length > 0 ? { unit: st.label, unitNum: null, unitDen: null } : null;
}

/**
 * The decided keys a filled or copied line carries on to the line a path builds from it: the unit keys as the
 * decision applied them, `DECIDED` and `PRICED_IN` (each only when present), and the price row when asked. A path
 * that rebuilds a line spreads these, so it never assigns a unit key itself (design v4.4 section 9, walk 2).
 */
export function decidedKeysOf(line: object, withPriceRow = false): Record<PropertyKey, unknown> {
  const src = line as Record<PropertyKey, unknown>;
  const out: Record<PropertyKey, unknown> = {};
  for (const key of ['unit', 'unitNum', 'unitDen'] as const) if (src[key] !== undefined && src[key] !== null) out[key] = src[key];
  if (withPriceRow && typeof src.priceRowId === 'string') out.priceRowId = src.priceRowId;
  if (src[DECIDED] !== undefined) out[DECIDED] = src[DECIDED];
  if (Object.prototype.hasOwnProperty.call(src, PRICED_IN)) out[PRICED_IN] = src[PRICED_IN];
  return out;
}

/** D04.2: the trace a written line points to. The guard has already compared the price's unit with the line's. */
function tracePointer(ctx: WorkspaceContext, line: GuardedLine, priceMinor: number, where: string): string | null {
  if (typeof line.itemId !== 'string' || line.itemId.length === 0) return null;
  const pricedIn = line[PRICED_IN] ?? undefined;
  const w = pricedIn ?? { unit: null, num: 1, den: 1 };
  return pointerOf(ctx, line[TRACE], pricedIn?.[EXPLAINED], { minor: priceMinor, unit: w.unit ?? null, num: w.num, den: w.den }, where);
}

/** The priced unit a line is written in: its whole stamp, else the stock unit at 1/1. */
function writtenUnit(line: GuardedLine, stock: string | null): PricedUnit {
  const whole = typeof line.unit === 'string' && line.unit.length > 0 && positiveInt(line.unitNum) && positiveInt(line.unitDen);
  return whole ? { unit: line.unit as string, num: line.unitNum as number, den: line.unitDen as number } : { unit: stock, num: 1, den: 1 };
}

// --- document_line ----------------------------------------------------------------------------

/** Every column of one `document_line` row, as the writer stores it (the stamps are decided by the guard). */
export interface DocumentLineRow extends GuardedLine {
  id: string;
  documentId: string;
  position: number;
  description: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
  creditedLinePosition: number | null;
  optional: boolean;
  sourceLinePosition: number | null;
  supplyPeriodEnd: string | null;
  filledFromItemAt: string | null;
  filledPriceMinor: number | null;
  filledTaxCode: string | null;
  filledAccountId: string | null;
  priceRowId: string | null;
  costPriceMinor: number | null;
  costSource: string | null;
  /** A10 US-A10.28: the line has no price yet (stored at 0). */
  priceOpen?: boolean;
  /** A10 US-A10.29: calculated, typed or source. */
  priceOrigin?: string | null;
  /** A10 US-A10.32: the price and unit the line was agreed at (`agreedPrice.ts`). */
  agreed?: AgreedPrice | null;
  /** A11 US-A11.33: the line's own cost centre. */
  costCenterId?: string | null;
  /** D04.3a: the discount of the line (`lineDiscount.ts`). */
  discount?: LineDiscount | null;
}

/** What `insertDocumentLine` stores and `updateDocumentLine` compares, by column, in the order of the INSERT. */
const DOCUMENT_LINE_COLUMNS = [
  'position', 'item_id', 'description', 'quantity_milli', 'unit_price_minor', 'line_total_minor', 'tax_code', 'supply_date', 'credited_line_position', 'optional', 'source_line_position', 'supply_period_end', 'filled_from_item_at',
  'filled_price_minor', 'filled_tax_code', 'filled_account_id', 'unit', 'unit_num', 'unit_den', 'price_row_id', 'cost_price_minor', 'cost_source', 'price_open', 'price_origin',
  'agreed_price_minor', 'agreed_unit', 'agreed_unit_num', 'agreed_unit_den', 'cost_center_id', 'price_trace_id',
  'discount_kind', 'discount_value', 'discount_qty',
] as const;

/** The guard, then the values of `DOCUMENT_LINE_COLUMNS`: the one place a line's stamp is judged and its row is made. */
function documentLineValues(ctx: WorkspaceContext, row: DocumentLineRow): (string | number | null)[] {
  const stamp = decidedStamp(ctx, row, { priceMinor: row.unitPriceMinor, quantityMilli: row.quantityMilli }, 'document_line');
  const hasItem = typeof row.itemId === 'string' && row.itemId.length > 0;
  const agreed = row.priceOpen === true ? null : (row.agreed ?? null);
  return [
    row.position,
    hasItem ? (row.itemId as string) : null,
    row.description,
    row.quantityMilli,
    row.unitPriceMinor,
    row.lineTotalMinor,
    row.taxCode,
    row.supplyDate,
    row.creditedLinePosition,
    row.optional ? 1 : 0,
    row.sourceLinePosition,
    row.supplyPeriodEnd,
    row.filledFromItemAt,
    hasItem ? row.filledPriceMinor : null,
    hasItem ? row.filledTaxCode : null,
    hasItem ? row.filledAccountId : null,
    stamp?.unit ?? null,
    stamp?.unitNum ?? null,
    stamp?.unitDen ?? null,
    // v4.9 (D278): the price row link only with units on, as `insertSoLine` (a later units-on switch reads it).
    hasItem && unitsOn(ctx) ? row.priceRowId : null,
    hasItem ? row.costPriceMinor : null,
    hasItem ? row.costSource : null,
    row.priceOpen === true ? 1 : null,
    row.priceOpen === true ? null : (row.priceOrigin ?? null),
    agreed?.priceMinor ?? null,
    agreed?.unit ?? null,
    agreed?.unitNum ?? null,
    agreed?.unitDen ?? null,
    row.costCenterId ?? null,
    row.priceOpen === true ? null : tracePointer(ctx, row, row.unitPriceMinor, 'document_line'),
    ...discountColumns(row.discount),
  ];
}

/** THE ONE `document_line` INSERT. */
export function insertDocumentLine(ctx: WorkspaceContext, row: DocumentLineRow): void {
  const values = documentLineValues(ctx, row);
  const written = row[WRITTEN] !== undefined ? row[WRITTEN] : freshStamp(ctx, { item_id: (values[1] ?? null) as string | null });
  ctx.store.db
    .prepare(
      `INSERT INTO document_line (id, document_id, workspace_id, ${DOCUMENT_LINE_COLUMNS.join(', ')}, written_account_id)
       VALUES (?, ?, ?, ${DOCUMENT_LINE_COLUMNS.map(() => '?').join(', ')}, ?)`,
    )
    .run(row.id, row.documentId, ctx.workspaceId, ...values, written);
}

/**
 * THE rewrite of a stored `document_line` under its own id (US-A10.31): the same guard as the INSERT, then only the
 * columns that differ. A line that did not change is not written at all, so nothing that hangs on it moves. The marks
 * the engine keeps beside the content stay: where a converted line came from always, the account a fee line books on
 * while the line names the same item. Answers whether anything was written.
 */
export function updateDocumentLine(ctx: WorkspaceContext, row: DocumentLineRow): boolean {
  const values = documentLineValues(ctx, row);
  const stored = ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? AND id = ?')
    .get(ctx.workspaceId, row.documentId, row.id) as Record<string, string | number | null> | undefined;
  if (stored === undefined) throw new Error(`updateDocumentLine: no line ${row.id} on document ${row.documentId}`);
  const next = new Map<string, string | number | null>(DOCUMENT_LINE_COLUMNS.map((c, i) => [c, values[i] ?? null]));
  if (stored.source_line_position !== null) next.set('source_line_position', stored.source_line_position ?? null);
  if (next.get('item_id') !== stored.item_id) {
    next.set('account_override_id', null);
    // V7: another item is another account; a line that keeps its item keeps what it was written with.
    next.set('written_account_id', row[WRITTEN] !== undefined ? row[WRITTEN] : freshStamp(ctx, { item_id: (next.get('item_id') ?? null) as string | null }));
  } else if (row[WRITTEN] !== undefined) {
    // The rewrite decided which stored line this one is (`carriedStamps`).
    next.set('written_account_id', row[WRITTEN]);
  }
  const changed = [...next].filter(([column, value]) => (stored[column] ?? null) !== value);
  if (changed.length === 0) return false;
  ctx.store.db
    .prepare(`UPDATE document_line SET ${changed.map(([column]) => `${column} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
    .run(...changed.map(([, value]) => value), ctx.workspaceId, row.id);
  return true;
}

// --- so_line ----------------------------------------------------------------------------------

/** Every column of one `so_line` row the order writes at create or edit (the stamps are decided by the guard). */
export interface SoLineRow extends GuardedLine {
  id: string;
  salesOrderId: string;
  description: string | null;
  qty: number;
  unitPriceRappen: number;
  fxRate: string | null;
  taxCode: string | null;
  sort: number;
  supplyDate: string | null;
  sourceLinePosition: number | null;
  supplyPeriodEnd: string | null;
  createdAt: string;
  ancillary: boolean;
  priceRowId?: string | null;
  /** US-D00.37: where the price came from (`PriceOrigin`). */
  priceOrigin: string;
  /** US-D00.37: whether the line came from the offer the order was made from. */
  fromOffer: boolean;
  /** D04.3a: the discount of the line; an amount with the quantity it was agreed for. */
  discount?: LineDiscount | null;
}

/**
 * THE ONE `so_line` INSERT: the row and, in the same call, its G1 unit stamp (`stamp_unit`, the unit the confirmation
 * and the delivery note print, with its factor) and the price row the fill resolved. A line with no stamp writes
 * none, so an order of today is unchanged; `writeSoLinePrintStamp` then stamps the stock unit beside the name.
 */
export function insertSoLine(ctx: WorkspaceContext, row: SoLineRow): void {
  const stamp = decidedStamp(ctx, row, { priceMinor: row.unitPriceRappen, quantityMilli: row.qty }, 'so_line');
  ctx.store.db
    .prepare(
      `INSERT INTO so_line
         (id, workspace_id, sales_order_id, item_id, description, qty, unit_price_rappen, unit_price_base_rappen, fx_rate, tax_code, delivered_qty, backorder_qty, invoiced_qty, sort, supply_date, source_line_position, supply_period_end, created_at, ancillary, written_account_id, price_trace_id, discount_kind, discount_value, discount_qty)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      ctx.workspaceId,
      row.salesOrderId,
      row.itemId ?? null,
      row.description,
      row.qty,
      row.unitPriceRappen,
      row.fxRate,
      row.taxCode,
      row.sort,
      row.supplyDate,
      row.sourceLinePosition,
      row.supplyPeriodEnd,
      row.createdAt,
      row.ancillary ? 1 : 0,
      row[WRITTEN] !== undefined ? row[WRITTEN] : freshStamp(ctx, { item_id: row.itemId ?? null }),
      tracePointer(ctx, row, row.unitPriceRappen, 'so_line'),
      ...discountColumns(row.discount),
    );
  // v4.9 (coordinator ruling 20.12.2026, D278): the price row is a link a later units-on switch reads (it would take a
  // units-off line for a list-priced one), so with units off it stays NULL, as develop writes it.
  const priceRowId = unitsOn(ctx) && typeof row.priceRowId === 'string' ? row.priceRowId : null;
  if (unitsOn(ctx)) ctx.store.db.prepare('UPDATE so_line SET price_origin = ?, from_offer = ? WHERE workspace_id = ? AND id = ?').run(row.priceOrigin, row.fromOffer ? 1 : 0, ctx.workspaceId, row.id);
  if (stamp === null && priceRowId === null) return;
  ctx.store.db
    .prepare('UPDATE so_line SET stamp_unit = COALESCE(?, stamp_unit), unit_num = ?, unit_den = ?, price_row_id = ? WHERE workspace_id = ? AND id = ?')
    .run(stamp?.unit ?? null, stamp?.unitNum ?? null, stamp?.unitDen ?? null, priceRowId, ctx.workspaceId, row.id);
}

/**
 * The G0 print stamp of an order line (`lineStamp.ts`): the item's name and its STOCK unit, each written once while
 * still null. It never writes a non-stock unit (the COALESCE keeps a G1 stamp `insertSoLine` wrote), so it needs no
 * factor; it lives here because it writes `stamp_unit`.
 */
export function writeSoLinePrintStamp(ctx: WorkspaceContext, soLineId: string, name: string, stockUnit: string | null): void {
  ctx.store.db
    .prepare('UPDATE so_line SET stamp_name = COALESCE(stamp_name, ?), stamp_unit = COALESCE(stamp_unit, ?) WHERE workspace_id = ? AND id = ?')
    .run(name, stockUnit, ctx.workspaceId, soLineId);
}

/** A price of the list is agreed with nobody (US-A10.32), and an agreed price in another currency is none. */
const NOT_AGREED = 'agreed_price_minor = NULL, agreed_unit = NULL, agreed_unit_num = NULL, agreed_unit_den = NULL';

/** The kept lines of a document whose currency changes: they lose what they were filled with and what was agreed. */
export function forgetFillAndAgreement(ctx: WorkspaceContext, documentId: string): void {
  ctx.store.db
    .prepare(`UPDATE document_line SET filled_price_minor = NULL, filled_tax_code = NULL, filled_account_id = NULL, price_row_id = NULL, ${NOT_AGREED} WHERE workspace_id = ? AND document_id = ?`)
    .run(ctx.workspaceId, documentId);
}

/**
 * D04.2 (row 7 of its table): a document or an order with another customer or another currency. What stands on it was not
 * priced for that one, so a line that is not priced again in the act points to nothing.
 */
export function forgetTraces(ctx: WorkspaceContext, of: { documentId: string } | { salesOrderId: string }): void {
  const [table, column, id] = 'documentId' in of ? ['document_line', 'document_id', of.documentId] : ['so_line', 'sales_order_id', of.salesOrderId];
  ctx.store.db.prepare(`UPDATE ${table} SET price_trace_id = NULL WHERE workspace_id = ? AND ${column} = ? AND price_trace_id IS NOT NULL`).run(ctx.workspaceId, id);
}

// --- updates of a written line (re-cut v2 point 1, 4) ------------------------------------------

/** The stored stamp of one `document_line` (§H-TENANT), as the guard reads it. */
function storedDocumentLine(ctx: WorkspaceContext, lineId: string): StoredWrittenLine | undefined {
  const row = ctx.store.db
    .prepare('SELECT item_id, position, unit, unit_num, unit_den, quantity_milli, discount_kind, discount_value, discount_qty FROM document_line WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, lineId) as ({ item_id: string | null; position: number; unit: string | null; unit_num: number | null; unit_den: number | null; quantity_milli: number } & DiscountColumns) | undefined;
  if (row === undefined) return undefined;
  return { itemId: row.item_id, unit: row.unit, unitNum: row.unit_num, unitDen: row.unit_den, quantityMilli: row.quantity_milli, position: row.position, discount: discountOf(row) };
}

type StoredWrittenLine = GuardedLine & { quantityMilli: number; position: number; discount: LineDiscount | null };

/** What the line comes to at another price, with its own discount. An amount above the new price refuses the whole call. */
function totalAt(stored: StoredWrittenLine, priceMinor: number): number {
  const refused = aboveLineRefusal(stored.quantityMilli, priceMinor, stored.discount, stored.position);
  if (refused !== null) throw new DiscountRefused(refused);
  return lineNet(stored.quantityMilli, priceMinor, stored.discount);
}

/**
 * D04.3a: the discount of a written `document_line` and what the line comes to with it. A line that bills a part of an
 * order line gets both from the part its link was given (`orderDiscount.ts`), after the line itself stands.
 */
export function writeLineDiscount(ctx: WorkspaceContext, lineId: string, discount: LineDiscount | null, totalMinor: number): void {
  ctx.store.db
    .prepare('UPDATE document_line SET discount_kind = ?, discount_value = ?, discount_qty = ?, line_total_minor = ? WHERE workspace_id = ? AND id = ?')
    .run(...discountColumns(discount), totalMinor, ctx.workspaceId, lineId);
}

/**
 * THE price UPDATE of a written `document_line` (the draft hint's take). The price must be a `UnitPrice` for exactly
 * the line's stored stamp (the whole triple; no stamp: the stock unit at 1/1), else `unit_stamp_missing` is thrown:
 * a price for the live factor never lands on a line stamped with an older one. Writes the price, the filled price and
 * the total (`lineNet`) only while the line still holds its filled price; answers the rows changed.
 */
export function updateLinePrice(
  ctx: WorkspaceContext,
  lineId: string,
  decision: LineDecision,
  price: UnitPrice,
  /** The document's currency: the price was asked for it (D04.2). */
  currency: string,
  /** D04.3a: the line bills an order line with a discount; what comes off is settled once every line of the call stands. */
  discountLater = false,
): number {
  const read = storedDocumentLine(ctx, lineId);
  if (read === undefined) return 0;
  const stored = discountLater ? { ...read, discount: null } : read;
  // Guard 4 (E4): the refill's decision keeps the stored stamp, and the price is resolved for exactly it.
  if (typeof stored.itemId === 'string' && (decision.kind === 'decided' || unitsOn(ctx))) {
    if (decision.kind !== 'decided') throw new UnitStampMissing({ where: 'document_line.price', itemId: stored.itemId, reason: 'a refill writes only a decided line' });
    checkDecided(ctx, stored.itemId, { ...stored, [PRICED_IN]: price, [DECIDED]: decision } as GuardedLine, decision, { priceMinor: price.minor, quantityMilli: stored.quantityMilli }, 'document_line.price');
  }
  assertLineStamp(ctx, { ...stored, [PRICED_IN]: price }, 'document_line.price');
  return ctx.store.db
    .prepare(
      `UPDATE document_line SET unit_price_minor = ?, filled_price_minor = ?, line_total_minor = ?, price_trace_id = ?, ${NOT_AGREED} WHERE workspace_id = ? AND id = ? AND unit_price_minor = filled_price_minor`,
    )
    .run(price.minor, price.minor, totalAt(stored, price.minor), tracePointer(ctx, { ...stored, [PRICED_IN]: price, [TRACE]: newTrace(currency) }, price.minor, 'document_line.price'), ctx.workspaceId, lineId).changes;
}

/**
 * THE re-stamp of a written `document_line` (re-cut v2 point 4, `document_item_changes_apply` with `restamp`): the
 * line takes the factor the unit has on the line's day and the price resolved for it, in one write. The price must be priced in exactly
 * the new stamp (`PRICED_IN`), and the stamp must be the item's factor for the line's unit on that day; anything else throws.
 * The quantity stays (it counts the unit the person sold); the total follows. Answers the rows changed.
 */
export function restampLine(
  ctx: WorkspaceContext,
  lineId: string,
  decision: LineDecision,
  price: UnitPrice,
  /** The day of the line (`priceDayOf`), the one its price was asked for. */
  at: UnitDay,
  /** The document's currency: the price was asked for it (D04.2). */
  currency: string,
  /** As in `updateLinePrice`. */
  discountLater = false,
): number {
  const read = storedDocumentLine(ctx, lineId);
  const stored = read !== undefined && discountLater ? { ...read, discount: null } : read;
  if (decision.kind !== 'decided' || decision.stamp.kind !== 'unit') {
    throw new UnitStampMissing({ where: 'document_line.restamp', lineId, reason: 'a re-stamp writes only a decided unit stamp' });
  }
  const stamp = { unit: decision.stamp.unit, unitNum: decision.stamp.num, unitDen: decision.stamp.den };
  if (stored === undefined || stored.unit !== stamp.unit) return 0;
  // Guard 4 (E5): the new stamp is the decision's, the price is resolved for it, the quantity stays.
  if (typeof stored.itemId === 'string') {
    checkDecided(ctx, stored.itemId, { itemId: stored.itemId, ...stamp, [PRICED_IN]: price, [DECIDED]: decision } as GuardedLine, decision, { priceMinor: price.minor, quantityMilli: stored.quantityMilli }, 'document_line.restamp');
  }
  const live = typeof stored.itemId === 'string' ? unitFactor(ctx, stored.itemId, stamp.unit, { at }) : undefined;
  if (live === undefined || live.num !== stamp.unitNum || live.den !== stamp.unitDen) {
    throw new UnitStampMissing({ where: 'document_line.restamp', itemId: stored.itemId, stamp, live: live ?? null, reason: 'a re-stamp takes the factor of the day of the line only' });
  }
  const checked = assertLineStamp(ctx, { itemId: stored.itemId ?? null, ...stamp, [PRICED_IN]: price }, 'document_line.restamp');
  // A typed price stays the number the person typed, now per the unit as it is on that day: the stamp alone moves.
  if (decision.price.source === 'sent') {
    return ctx.store.db
      .prepare('UPDATE document_line SET unit = ?, unit_num = ?, unit_den = ? WHERE workspace_id = ? AND id = ? AND unit_price_minor = ?')
      .run(checked?.unit ?? null, checked?.unitNum ?? null, checked?.unitDen ?? null, ctx.workspaceId, lineId, price.minor).changes;
  }
  return ctx.store.db
    .prepare(
      `UPDATE document_line SET unit = ?, unit_num = ?, unit_den = ?, unit_price_minor = ?, filled_price_minor = ?, line_total_minor = ?, price_trace_id = ?, ${NOT_AGREED} WHERE workspace_id = ? AND id = ? AND unit_price_minor = filled_price_minor`,
    )
    .run(checked?.unit ?? null, checked?.unitNum ?? null, checked?.unitDen ?? null, price.minor, price.minor, totalAt(stored, price.minor), tracePointer(ctx, { ...stored, ...stamp, [PRICED_IN]: price, [TRACE]: newTrace(currency) }, price.minor, 'document_line.restamp'), ctx.workspaceId, lineId).changes;
}

/**
 * THE quantity UPDATE of an `so_line` (`sales_order_update` qty edit): the quantity counts the line's stamped unit,
 * which stays as written (the stamp converts the new quantity for delivery and stock). Answers the rows changed.
 */
export function updateSoLineQuantity(ctx: WorkspaceContext, soLineId: string, qty: number): number {
  return ctx.store.db.prepare('UPDATE so_line SET qty = ? WHERE workspace_id = ? AND id = ?').run(qty, ctx.workspaceId, soLineId).changes;
}

/**
 * THE close of an `so_line`'s open rest (`sales_order_close`): the quantity drops to what was delivered, the dropped
 * rest is kept in `closed_qty`, the backorder clears. The stamp and the price stay. Answers the rows changed.
 */
export function closeSoLineQuantity(ctx: WorkspaceContext, soLineId: string, qty: number): number {
  return ctx.store.db
    .prepare('UPDATE so_line SET closed_qty = closed_qty + (qty - ?), qty = ?, backorder_qty = 0 WHERE workspace_id = ? AND id = ?')
    .run(qty, qty, ctx.workspaceId, soLineId).changes;
}
