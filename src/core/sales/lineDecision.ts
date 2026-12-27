/**
 * D00 G1 (US-D00.37), the re-cut v4.3 (`docs/planning/critics/g1-recut-design-v4-2012.md`): THE ONE DECIDER of a sales
 * line's unit and of whether its stored price is kept. Every create, update and engine copy of a document, quote,
 * order or Serie line asks `decideLine` (through `decideLines`, `decideCopied` or the hint) and writes what it
 * answers; nothing else picks a unit, keeps a price or infers a factor (house rule: enumeration fails, use a
 * chokepoint). The decision table of the design's section 4 is the fixture of this module
 * (`test/masterdata/g1-golden/decision-table.fixture.mjs`).
 *
 * The rules, in one place:
 *  - THE PRICE RULE: a sent price is `sent` on the decided stamp; else a fill is `resolved`; else, when the decided
 *    stamp equals the stored stamp (labels ignored) and the call changes no currency, the stored price is `kept`;
 *    else `resolved`. A price is never kept across a stamp change or a currency change.
 *  - `fillFromItem` never changes the stamp; it only turns "no price sent" into `resolved`.
 *  - A unit name the item does not know is a text label on the stock unit (A10), never refused; once stored, that
 *    line stays a stock-unit line with its label on every path (L1), whatever the item learns later. A label enters
 *    only that way: a caller's string `label` is stripped, an engine copy carries a source's label on `LABEL`.
 *  - Units off (D278): `legacy` (the line goes to today's path untouched), except the stock unit at 1/1, an exact id
 *    whose stored line carries a whole stamp, and any other factor, which is refused `unit_factor_invalid`.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { itemHasOtherUnits, stockUnitOf, unitFactor, unitSaid, unitsOn, type UnitDay } from './itemUnits.js';
import { priceDayOf, type LineDayScope } from './priceDay.js';

/** The frozen decision a line carries from `decideLines` to its writer (guard 4 compares it by value). */
export const DECIDED: unique symbol = Symbol('till.g1.decided');

/** A source's label on an engine copy (E3): a symbol, so no JSON input can carry one (round 3 R2). */
export const LABEL: unique symbol = Symbol('till.g1.label');

/** A line's unit: the stock unit (with an optional free text label), or a whole triple. */
export type Stamp = { readonly kind: 'stock'; readonly label?: string } | { readonly kind: 'unit'; readonly unit: string; readonly num: number; readonly den: number };

/** The one stored line an exact id names (same record, same item). */
export interface StoredLine {
  id: string;
  /** The stored line's item, null for a line with none. Required: an id matches only a line of the same item (r8 F4). */
  itemId: string | null;
  stamp: Stamp;
  priceMinor: number;
  currency?: string | null;
  quantityMilli?: number | null;
}

/** The payload line as the decider reads it. */
export interface PayloadLine {
  itemId?: string | null | undefined;
  unit?: string | null | undefined;
  unitNum?: number | null | undefined;
  unitDen?: number | null | undefined;
  unitPriceMinor?: number | null | undefined;
  quantityMilli?: number | null | undefined;
  fill?: boolean;
  [LABEL]?: string;
}

/** What the decider knows of the item, read once by the caller (`itemFactsOf`). */
export interface ItemFacts {
  stockUnit: string | null;
  /** The item's `unit_sales` at its live factor, or STOCK. */
  sales: Stamp;
  /** Whether the item is sold in more than its stock unit. */
  otherUnits: boolean;
  /** The live stamp of the unit the payload names: STOCK, a triple, `'unknown'`, or null when none is named. */
  named: Stamp | 'unknown' | null;
}

export type DecidedPrice = { readonly source: 'kept' | 'sent'; readonly minor: number } | { readonly source: 'resolved' };

export type RefusalCode = 'unit_factor_required' | 'unit_factor_changed' | 'unit_factor_invalid' | 'unit_conversion_inexact';

export type LineDecision =
  | { readonly kind: 'legacy' }
  | {
      readonly kind: 'decided';
      readonly stamp: Stamp;
      readonly keepId: string | null;
      readonly quantityMilli: number | null;
      readonly price: DecidedPrice;
    }
  | { readonly kind: 'refused'; readonly code: RefusalCode; readonly detail: Readonly<Record<string, unknown>> };

export const STOCK: Stamp = Object.freeze({ kind: 'stock' });

const LEGACY: LineDecision = Object.freeze({ kind: 'legacy' });

const present = (v: unknown): boolean => v !== undefined && v !== null;

function positiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/** Two stamps are the same unit: the label never counts (round 3 R1). */
export function sameUnit(a: Stamp, b: Stamp): boolean {
  if (a.kind === 'stock' || b.kind === 'stock') return a.kind === b.kind;
  return a.unit === b.unit && a.num === b.num && a.den === b.den;
}

function frozenStamp(s: Stamp): Stamp {
  if (s.kind === 'unit') return Object.freeze({ kind: 'unit', unit: s.unit, num: s.num, den: s.den });
  return typeof s.label === 'string' && s.label.length > 0 ? Object.freeze({ kind: 'stock', label: s.label }) : STOCK;
}

/** r8 ruling (2): the units-off factor refusal's reason, as every verb answers it today (`document.ts`, `recurring.ts`). */
/** The reason of a known unit sent without its factor (A7u, B9): the field to send and where its value is read. */
export const FACTOR_REQUIRED_REASON = 'a known unit travels with its factor: send unitNum and unitDen as item_unit_list answers them (at: the day of the line)';

export const FACTOR_REFUSAL_REASON = "a unit factor is kept only as the line already stores it or as the item's live factor: leave it out and the engine stamps it";

function refused(code: RefusalCode, detail: Record<string, unknown> = {}): LineDecision {
  return Object.freeze({ kind: 'refused', code, detail: Object.freeze({ ...detail }) });
}

/** A decision on `stamp`: the price rule, the quantity, and the exactness check of every stamp other than STOCK. */
function decided(stamp: Stamp, stored: StoredLine | null, line: PayloadLine, currencyChanges: boolean): LineDecision {
  const quantityMilli = present(line.quantityMilli) ? (line.quantityMilli as number) : present(stored?.quantityMilli) ? (stored?.quantityMilli as number) : null;
  if (stamp.kind === 'unit' && quantityMilli !== null && (quantityMilli * stamp.num) % stamp.den !== 0) {
    return refused('unit_conversion_inexact', { unit: stamp.unit, num: stamp.num, den: stamp.den, quantityMilli, reason: 'the quantity does not convert to whole thousandths of the stock unit' });
  }
  let price: DecidedPrice;
  if (present(line.unitPriceMinor)) price = Object.freeze({ source: 'sent', minor: line.unitPriceMinor as number });
  else if (line.fill === true) price = Object.freeze({ source: 'resolved' });
  else if (stored !== null && sameUnit(stamp, stored.stamp) && !currencyChanges) price = Object.freeze({ source: 'kept', minor: stored.priceMinor });
  else price = Object.freeze({ source: 'resolved' });
  return Object.freeze({ kind: 'decided', stamp: frozenStamp(stamp), keepId: stored?.id ?? null, quantityMilli, price });
}

/**
 * THE DECIDER (design section 2): one payload line against the stored line its exact id names, the item's facts,
 * the setting and the context. Pure; the answer is frozen.
 */
export function decideLine(
  stored: StoredLine | null,
  line: PayloadLine,
  item: ItemFacts,
  on: boolean,
  context: 'create' | 'update',
  currencyChanges = false,
): LineDecision {
  const unit = typeof line.unit === 'string' && line.unit.length > 0 ? line.unit : null;
  const hasFactor = present(line.unitNum) || present(line.unitDen);
  const whole = unit !== null && positiveInt(line.unitNum) && positiveInt(line.unitDen);
  const num = line.unitNum as number;
  const den = line.unitDen as number;
  const s = stored?.stamp ?? null;
  const storedWhole = s !== null && s.kind === 'unit' ? s : null;
  const storedStock = s !== null && s.kind === 'stock' ? s : null;
  const isStock = unit !== null && unit === item.stockUnit;
  const sameAsStored = storedWhole !== null && whole && unit === storedWhole.unit && num === storedWhole.num && den === storedWhole.den;

  // --- Units off (D278, section 7) -------------------------------------------------------------------------------
  if (!on) {
    if (hasFactor) {
      if (whole && isStock && num === 1 && den === 1) return decided(storedStock ?? STOCK, stored, line, currencyChanges); // A3, B4 at 1/1
      if (sameAsStored) return decided(storedWhole as Stamp, stored, line, currencyChanges); // B6: the whole stamp the same id stores
      // r8 ruling (2): the FROZEN shape (D278), not a new reason; `decideLines` line-indexes the field for a Serie.
      return refused('unit_factor_invalid', { field: 'unitNum', unit, unitNum: line.unitNum, unitDen: line.unitDen, reason: FACTOR_REFUSAL_REASON });
    }
    if (storedWhole !== null && (unit === null || unit === storedWhole.unit)) return decided(storedWhole, stored, line, currencyChanges); // B1 to B3, B9
    return LEGACY;
  }

  // --- Units on -------------------------------------------------------------------------------------------------
  if (hasFactor && !whole) return refused('unit_factor_required', { unit, unitNum: line.unitNum ?? null, unitDen: line.unitDen ?? null, reason: 'a unit travels with its whole factor (unit, unitNum, unitDen)' }); // A9

  if (unit === null) {
    // B1, B2, B3 (and L1 through them). v4.4 (r8 checkpoint F3, orchestrator ruling): a kept stale triple is
    // `resolved` like any other stamp; the resolver prices it and refuses only a price stated in that unit
    // (`priceLists.ts`, factorChanged). One rule for every shape, so no branch here.
    if (stored !== null && s !== null) return decided(s, stored, line, currencyChanges);
    if (present(line.unitPriceMinor)) {
      if (context === 'update' && item.otherUnits) return refused('unit_factor_required', { reason: 'the item is sold in more than one unit: name the unit of this price' }); // A1u
      return decided(STOCK, null, line, currencyChanges); // A1 (the F6 ruling)
    }
    return decided(item.sales, null, line, currencyChanges); // A2
  }

  if (whole) {
    if (isStock) {
      if (num !== 1 || den !== 1) return refused('unit_factor_changed', { unit, unitNum: num, unitDen: den, reason: 'the stock unit is 1/1' }); // A4, B5
      const engineLabel = line[LABEL];
      if (stored === null && typeof engineLabel === 'string' && engineLabel.length > 0) return decided({ kind: 'stock', label: engineLabel }, null, line, currencyChanges); // L1 via E3
      return decided(storedStock ?? STOCK, stored, line, currencyChanges); // A3, B4 (a stored label is kept)
    }
    const named = item.named;
    if (named === null || named === 'unknown' || named.kind !== 'unit') return refused('unit_factor_invalid', { unit, reason: 'the item does not know this unit, so a factor for it claims nothing' }); // A10f
    if (sameAsStored) return decided(storedWhole as Stamp, stored, line, currencyChanges); // B6
    if (named.num === num && named.den === den) return decided(named, stored, line, currencyChanges); // A5, B7, L1 re-stamp
    if (stored !== null) return refused('unit_factor_changed', { unit, sent: { num, den }, live: { num: named.num, den: named.den } }); // B8
    return context === 'create'
      ? refused('unit_factor_invalid', { unit, sent: { num, den }, live: { num: named.num, den: named.den } }) // A6
      : refused('unit_factor_changed', { unit, sent: { num, den }, live: { num: named.num, den: named.den } }); // A6u
  }

  // A unit name without a factor.
  if (isStock) return decided(storedStock ?? STOCK, stored, line, currencyChanges); // A3, B4 by name
  if (storedStock !== null && storedStock.label === unit) return decided(storedStock, stored, line, currencyChanges); // B9l
  const named = item.named;
  if (named === null || named === 'unknown' || named.kind !== 'unit') return decided({ kind: 'stock', label: unit }, stored, line, currencyChanges); // A10, B9a
  // F4 (r7): the refusal names the missing field and where its value is read, so an MCP caller is never at a dead end.
  if (stored !== null) return refused('unit_factor_required', { field: 'unitNum', unit, reason: FACTOR_REQUIRED_REASON }); // B9
  if (context === 'update' && present(line.unitPriceMinor)) return refused('unit_factor_required', { field: 'unitNum', unit, reason: FACTOR_REQUIRED_REASON }); // A7u
  return decided(named, null, line, currencyChanges); // A7, A8
}

/**
 * The pure core of an engine copy (E1, E2, E6, E7, the partial credit): the source's stamp and price are kept (B1); a
 * restated price is `sent` on the source stamp, a restated quantity is checked for exactness on it.
 */
export function decideCopy(source: StoredLine, restated: { priceMinor?: number; quantityMilli?: number } | undefined, on: boolean): LineDecision {
  const line: PayloadLine = {
    ...(restated?.quantityMilli !== undefined ? { quantityMilli: restated.quantityMilli } : {}),
    ...(restated?.priceMinor !== undefined ? { unitPriceMinor: restated.priceMinor } : {}),
    fill: false,
  };
  if (!on) return source.stamp.kind === 'unit' ? decided(source.stamp, source, line, false) : LEGACY;
  return decided(source.stamp, source, line, false);
}

/** An engine copy of a stored line through the one decider. */
export function decideCopied(ctx: WorkspaceContext, source: StoredLine, restated?: { priceMinor?: number; quantityMilli?: number }): LineDecision {
  return decideCopy(source, restated, unitsOn(ctx));
}

function liveStamp(ctx: WorkspaceContext, itemId: string, stockUnit: string | null, named: string | null | undefined, at: UnitDay): Stamp | 'unknown' | null {
  if (named === undefined || named === null || named.length === 0) return null;
  const unit = unitSaid(named, stockUnit);
  if (unit === stockUnit) return STOCK;
  const f = unitFactor(ctx, itemId, unit, { at });
  return f === undefined ? 'unknown' : Object.freeze({ kind: 'unit', unit, num: f.num, den: f.den });
}

/** The only write-time reader of live factors (it wraps `unitFactor`): live on the day of the line (`priceDayOf`). */
export function itemFactsOf(ctx: WorkspaceContext, itemId: string, namedUnit: string | null | undefined, at: UnitDay): ItemFacts {
  const stockUnit = stockUnitOf(ctx, itemId);
  const on = unitsOn(ctx);
  let sales: Stamp = STOCK;
  if (on) {
    const row = ctx.store.db.prepare('SELECT unit_sales FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { unit_sales?: string | null } | undefined;
    const live = liveStamp(ctx, itemId, stockUnit, row?.unit_sales ?? null, at);
    if (live !== null && live !== 'unknown') sales = live;
  }
  return {
    stockUnit,
    sales,
    otherUnits: itemHasOtherUnits(ctx, itemId),
    named: liveStamp(ctx, itemId, stockUnit, namedUnit, at),
  };
}

/** The decision a line carries, or undefined when none was made (a legacy line, an item-less line). */
export function decisionOf(line: unknown): LineDecision | undefined {
  if (line === null || typeof line !== 'object') return undefined;
  return (line as { [DECIDED]?: LineDecision })[DECIDED];
}

type AnyLine = Record<PropertyKey, unknown>;

/** The line with the decision applied: the canonical unit keys, the price, the quantity and the `DECIDED` mark. */
function applyDecision<L extends AnyLine>(line: L, d: Extract<LineDecision, { kind: 'decided' }>): L {
  const out: AnyLine = { ...line };
  delete out.unitNum;
  delete out.unitDen;
  if (d.stamp.kind === 'unit') {
    out.unit = d.stamp.unit;
    out.unitNum = d.stamp.num;
    out.unitDen = d.stamp.den;
  } else if (typeof d.stamp.label === 'string') {
    out.unit = d.stamp.label;
  } else {
    delete out.unit;
  }
  if (d.price.source === 'resolved') delete out.unitPriceMinor;
  else out.unitPriceMinor = d.price.minor;
  if (d.quantityMilli !== null) out.quantityMilli = d.quantityMilli;
  delete out[LABEL];
  out[DECIDED] = d;
  return out as L;
}

/**
 * Every line of one call through the one decider: resolves each exact id against the record's stored lines (read by
 * the caller inside its write transaction), strips a caller's string `label` (round 3 R2), reads the item's facts,
 * decides, and applies. An unknown id with units on is `line_id_unknown` (C1); one stored id named twice is
 * `invalid_input` (C3); an id of a line of another item is the A row of that payload (C2).
 */
export function decideLines<L extends AnyLine>(
  ctx: WorkspaceContext,
  storedLines: readonly StoredLine[],
  payload: readonly L[],
  opts: { idKey: string; context: 'create' | 'update'; /** The day each line is priced on: the same scope its filler gets. */ scope: LineDayScope; currencyChanges?: boolean; linesField?: string },
): { ok: true; lines: L[] } | { ok: false; result: Result } {
  const on = unitsOn(ctx);
  const byId = new Map(storedLines.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const lines: L[] = [];
  for (let i = 0; i < payload.length; i += 1) {
    const position = i + 1;
    // An engine copy decided this line already (`decideCopied`, the hint): its decision travels, never re-judged.
    if (decisionOf(payload[i]) !== undefined) {
      lines.push(payload[i] as L);
      continue;
    }
    const line: AnyLine = { ...(payload[i] as AnyLine) };
    delete line.label;
    const itemId = typeof line.itemId === 'string' && line.itemId.length > 0 ? line.itemId : null;
    if (itemId === null) {
      lines.push(line as L);
      continue;
    }
    const id = line[opts.idKey];
    let stored: StoredLine | null = null;
    if (typeof id === 'string' && id.length > 0) {
      const s = byId.get(id);
      if (s === undefined) {
        if (on) return { ok: false, result: err('line_id_unknown', { position, field: opts.idKey, id, reason: 'the id names no line of this record' }) };
      } else if (s.itemId === itemId) {
        if (seen.has(id) && (on || s.stamp.kind === 'unit')) {
          return { ok: false, result: err('invalid_input', { position, field: opts.idKey, id, reason: 'one stored line is named twice' }) };
        }
        seen.add(id);
        stored = s;
      }
    }
    if (typeof line.unit === 'string') line.unit = unitSaid(line.unit, stockUnitOf(ctx, itemId));
    const facts = itemFactsOf(ctx, itemId, typeof line.unit === 'string' ? line.unit : null, priceDayOf(line, opts.scope));
    const pl: PayloadLine = {
      itemId,
      unit: line.unit as string | null | undefined,
      unitNum: line.unitNum as number | null | undefined,
      unitDen: line.unitDen as number | null | undefined,
      unitPriceMinor: line.unitPriceMinor as number | null | undefined,
      quantityMilli: line.quantityMilli as number | null | undefined,
      fill: line.fill === true || line.fillFromItem === true,
      ...(typeof line[LABEL] === 'string' ? { [LABEL]: line[LABEL] as string } : {}),
    };
    const d = decideLine(stored, pl, facts, on, opts.context, opts.currencyChanges === true);
    if (d.kind === 'refused') {
      // A verb that names its lines by index (a Serie: `lines[2].unitNum`) answers the field that way, as today.
      const field = d.detail.field === 'unitNum' && opts.linesField !== undefined ? { field: `${opts.linesField}[${position}].unitNum` } : {};
      return { ok: false, result: err(d.code, { ...d.detail, ...field, position, itemId }) };
    }
    if (d.kind === 'legacy') {
      delete line[LABEL];
      lines.push(line as L);
      continue;
    }
    const applied = applyDecision(line as L, d) as AnyLine;
    // A `resolved` price is the resolver's (design section 2): units on, the verb's filler prices the line for the
    // decided stamp, so the line goes to it as a fill. Units off (D278) the line stays as sent.
    if (on && d.price.source === 'resolved' && applied.fillFromItem !== true) applied.fillFromItem = true;
    lines.push(applied as L);
  }
  return { ok: true, lines };
}

/** An engine copy of a payload-shaped line: `decideCopied` on its source, applied to the line (E1, E2, E6, E7). */
export function copiedLine<L extends AnyLine>(ctx: WorkspaceContext, line: L, source: StoredLine, restated?: { priceMinor?: number; quantityMilli?: number }): { ok: true; line: L } | { ok: false; result: Result } {
  const d = decideCopied(ctx, source, restated);
  if (d.kind === 'refused') return { ok: false, result: err(d.code, { ...d.detail, itemId: source.itemId }) };
  if (d.kind === 'legacy') return { ok: true, line };
  return { ok: true, line: applyDecision({ ...line }, d) };
}

function positive(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/**
 * A stored stamp from a row's unit columns: a whole triple is a unit; a bare name other than the stock unit is a
 * stock-unit line carrying that name as text (L1, forever); nothing, or the stock unit's own name, is STOCK.
 */
export function stampOfColumns(unit: string | null | undefined, num: number | null | undefined, den: number | null | undefined, stockUnit: string | null = null): Stamp {
  if (typeof unit === 'string' && unit.length > 0 && positive(num) && positive(den)) return Object.freeze({ kind: 'unit', unit, num, den });
  if (typeof unit === 'string' && unit.length > 0 && unit !== stockUnit) return Object.freeze({ kind: 'stock', label: unit });
  return STOCK;
}

/**
 * (v4.3, R1; q1) The read half of an L1 line: a stored label (a unit name with no factor) answers as `unitLabel`, so
 * an editor sends it back unchanged (shape 1). Only with `items.units` on, and never for the stock unit's own name, so
 * a develop-era order line's G0 print stamp reads as on develop (D278).
 */
export function unitLabelOf(ctx: WorkspaceContext, itemId: string | null, unit: string | null | undefined, num: number | null | undefined): { unitLabel?: string } {
  if (itemId === null || typeof unit !== 'string' || unit.length === 0 || (num !== null && num !== undefined)) return {};
  if (!unitsOn(ctx)) return {};
  return unit === stockUnitOf(ctx, itemId) ? {} : { unitLabel: unit };
}

/**
 * The unit keys a re-fill of a stored line sends to THE decider (v4.1 E3b, units on): a stamped source names its unit
 * (A8, the live factor), a STOCK source the stock unit at 1/1 (A3, never "no unit", which would be A2), a label source
 * the stock unit at 1/1 with its label on `LABEL` (L1). Read only by `decideRefill`.
 */
function refillUnitKeys(stamp: Stamp, stockUnit: string | null): Record<PropertyKey, unknown> {
  if (stamp.kind === 'unit') return { unit: stamp.unit };
  if (stockUnit === null) return {};
  return { unit: stockUnit, unitNum: 1, unitDen: 1, ...(typeof stamp.label === 'string' ? { [LABEL]: stamp.label } : {}) };
}

/**
 * Why a refill was not re-priced, as `itemPriceKept` reports it (the Serie run's shape, E3c). v4.8: a kept entry also
 * names `currency`, the currency its kept price is read in (the record's), so a price kept across a currency change
 * is visible on the answer.
 */
export interface RefillKept {
  readonly error: 'setting_off';
  readonly setting: 'items.units';
}

/** v4.6: units off, a whole-stamped source is kept as stored (the resolver prices no unit while units are off). */
const REFILL_KEPT_UNITS_OFF: RefillKept = Object.freeze({ error: 'setting_off', setting: 'items.units' });

/** What THE refill answers: a line to fill, a source to copy as stored (`kept`), or a refusal. */
export type RefillDecision =
  | { ok: true; line: Record<PropertyKey, unknown>; kept?: undefined }
  | { ok: true; kept: RefillKept; line?: undefined }
  | { ok: false; result: Result };

/** The key `decideRefill` names its source by: no payload of any verb carries it. */
const REFILL_SOURCE = 'refillSourceId';

/**
 * v4.5 (r8 critic F2, orchestrator ruling): THE refill of a stored line at the item's current price, decided here and
 * nowhere else (E3a the document duplicate, E3b the order duplicate, E3c the Serie run under `item_current`). The
 * caller hands the source as the decider reads it and a payload with NO unit keys; this answers the decided line.
 * - Units on: a fill with the source's refill keys (A8, A3, L1 through `refillUnitKeys`).
 * - Units off, a whole-stamped source (v4.6, coordinator ruling 1): KEPT. The resolver prices no unit while units are
 *   off, so the line is copied as stored (stamp, factor and price) and the caller reports it on `itemPriceKept`
 *   (`{ position, error: 'setting_off' }`), the way the Serie run (E3c) always reported a refill it could not price.
 *   Never a stock-unit price on a quantity counted in boxes, and never a refusal of the whole copy: a book that once
 *   stamped lines and then switched units off must still duplicate them (D278, no prison).
 * - Units off, any other source: today's legacy fill (D278). `stockName` sends the stock unit's name, as the order and
 *   Serie payloads did before G1; the document duplicate sent no unit.
 */
export function decideRefill(
  ctx: WorkspaceContext,
  source: StoredLine,
  payload: Record<PropertyKey, unknown>,
  /** `scope`: the day the filler prices the refill on. */
  opts: { scope: LineDayScope; stockName?: boolean },
): RefillDecision {
  const itemId = source.itemId as string;
  const stock = stockUnitOf(ctx, itemId);
  // A refill that reaches the filler is a fill: its price is resolved, whatever key the verb's filler reads.
  const one = (line: AnyLine): RefillDecision => {
    const d = decideLines(ctx, [], [{ ...payload, ...line, itemId, fill: true }], { idKey: REFILL_SOURCE, context: 'create', scope: opts.scope, currencyChanges: false });
    if (!d.ok) return d;
    const { [REFILL_SOURCE]: _source, fill: _fill, ...decided } = d.lines[0] as AnyLine;
    void _source;
    return { ok: true as const, line: 'fill' in payload ? { ...decided, fill: _fill } : decided };
  };
  if (unitsOn(ctx)) return one(refillUnitKeys(source.stamp, stock));
  if (source.stamp.kind === 'unit') return { ok: true, kept: REFILL_KEPT_UNITS_OFF }; // v4.6: copied as stored
  return one(opts.stockName === true && stock !== null && stock.length > 0 ? { unit: stock } : {});
}

/**
 * v4.8 (coordinator ruling on the r8 re-check, F3 and F4): what a currency change does to the stored lines of a record,
 * decided here and nowhere else. Every engine path that writes the currency of a record holding priced lines (a
 * document, a quote, an order, a Serie) or copies stored lines into a record of another currency (the order duplicate
 * for another customer) asks `currencyDecision`; the census in `test/masterdata/line-decision-chokepoint.test.mjs`
 * lists them, and a path that skips this helper reds it.
 * - `same`: the call changes no currency (`to` not sent, or equal to `from`).
 * - `develop`: `items.units` off (D278): the change is today's, byte for byte. No stored line is re-decided; a line
 *   the call sends keeps no stored price (`changes`, the decider's `currencyChanges`, which with units off reaches
 *   only a line stamped while units were on, and answers it as today's unstamped line).
 * - `redecide`: `items.units` on: a Serie re-decides every stored item line the call does not send in the new
 *   currency, or refuses `currency_mismatch` naming the line (v4.7), and names every re-priced line on
 *   `itemPriceRedecided`. A document, a quote and an order keep today's answer (their stored lines go as they are;
 *   a line filled from an item refuses, G0), R8-P7d.
 * The caller hands the codes as it compares them (a Serie's null is the book's base currency, normalised by the
 * caller); this compares them as given, so every caller keeps its own comparison byte for byte.
 */
export type CurrencyDecision =
  | { readonly kind: 'same'; readonly changes: false }
  | { readonly kind: 'develop' | 'redecide'; readonly changes: true; readonly from: string | null; readonly to: string | null };

const SAME_CURRENCY: CurrencyDecision = Object.freeze({ kind: 'same', changes: false });

export function currencyDecision(ctx: WorkspaceContext, from: string | null, to: string | null | undefined): CurrencyDecision {
  if (to === undefined || to === from) return SAME_CURRENCY;
  return Object.freeze({ kind: unitsOn(ctx) ? 'redecide' : 'develop', changes: true, from, to });
}

/** The stored lines of one document, as the decider reads them (§H-TENANT; read inside the caller's write). */
export function storedDocumentLines(ctx: WorkspaceContext, documentId: string): StoredLine[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id, l.item_id, l.unit, l.unit_num, l.unit_den, l.unit_price_minor, l.quantity_milli, d.currency
         FROM document_line l JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
        WHERE l.workspace_id = ? AND l.document_id = ? ORDER BY l.position`,
    )
    .all(ctx.workspaceId, documentId) as { id: string; item_id: string | null; unit: string | null; unit_num: number | null; unit_den: number | null; unit_price_minor: number; quantity_milli: number; currency: string | null }[];
  return rows.map((r) => ({ id: r.id, itemId: r.item_id, stamp: stampOfColumns(r.unit, r.unit_num, r.unit_den), priceMinor: r.unit_price_minor, quantityMilli: r.quantity_milli, currency: r.currency }));
}

/** One stored document line by id, as the decider reads it, or null (§H-TENANT). */
export function storedDocumentLine(ctx: WorkspaceContext, lineId: string): StoredLine | null {
  const r = ctx.store.db
    .prepare('SELECT document_id FROM document_line WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, lineId) as { document_id: string } | undefined;
  if (r === undefined) return null;
  return storedDocumentLines(ctx, r.document_id).find((l) => l.id === lineId) ?? null;
}

/**
 * The stored lines of one order. `stamp_unit` is also the G0 print stamp (the stock unit's name, written beside a
 * stock line), so a bare `stamp_unit` equal to the stock unit is STOCK, and any other bare name a label (L1).
 */
export function storedSoLines(ctx: WorkspaceContext, orderId: string): StoredLine[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id, l.item_id, l.stamp_unit, l.unit_num, l.unit_den, l.unit_price_rappen, l.qty, o.currency
         FROM so_line l JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
        WHERE l.workspace_id = ? AND l.sales_order_id = ? ORDER BY l.sort`,
    )
    .all(ctx.workspaceId, orderId) as { id: string; item_id: string | null; stamp_unit: string | null; unit_num: number | null; unit_den: number | null; unit_price_rappen: number; qty: number; currency: string | null }[];
  return rows.map((r) => soStoredLine(ctx, r));
}

function soStoredLine(ctx: WorkspaceContext, r: { id: string; item_id: string | null; stamp_unit: string | null; unit_num: number | null; unit_den: number | null; unit_price_rappen: number; qty: number; currency?: string | null }): StoredLine {
  const stock = r.item_id !== null ? stockUnitOf(ctx, r.item_id) : null;
  return { id: r.id, itemId: r.item_id, stamp: stampOfColumns(r.stamp_unit, r.unit_num, r.unit_den, stock), priceMinor: r.unit_price_rappen, quantityMilli: r.qty, currency: r.currency ?? null };
}

/** A Serie's stored template lines (`lines_json`, `pending_change`, `next_only`), as the decider reads them. */
export function storedTemplateLines(ctx: WorkspaceContext, raw: readonly unknown[] | null | undefined, currency: string | null = null): StoredLine[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredLine[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const l = entry as Record<string, unknown>;
    if (typeof l.id !== 'string' || l.id.length === 0) continue;
    out.push(templateLineSource(ctx, l, currency, l.id));
  }
  return out;
}

/** One stored template line as the source of an engine copy (E2, E7); `id` names it for the decision only. */
export function templateLineSource(ctx: WorkspaceContext, line: object, currency: string | null, id = 'template'): StoredLine {
  const l = line as Record<string, unknown>;
  const itemId = typeof l.itemId === 'string' && l.itemId.length > 0 ? l.itemId : null;
  return {
    id,
    itemId,
    stamp: stampOfColumns(l.unit as string | null | undefined, l.unitNum as number | null | undefined, l.unitDen as number | null | undefined, itemId !== null ? stockUnitOf(ctx, itemId) : null),
    priceMinor: typeof l.unitPriceMinor === 'number' ? l.unitPriceMinor : 0,
    quantityMilli: typeof l.quantityMilli === 'number' ? l.quantityMilli : null,
    currency,
  };
}
