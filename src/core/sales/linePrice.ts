/**
 * A10 US-A10.29: WHERE A LINE'S PRICE COMES FROM, and when it is asked again. A quantity price (list 10.00, from 100
 * pieces 8.00) is only right while the line's price follows its quantity, so the line stores the origin of its price:
 *
 *  - `calculated`: the one resolver gave it. When the quantity, the unit, the date, the currency or the customer of the
 *    line changes, it is asked again in the same transaction (`documents.reprice_lines` = `on_change`, the default;
 *    `keep` leaves the price of the pick).
 *  - `typed`: a person or an agent stated it. It stays until it is taken back (`line_set {price: 'calculated'}`).
 *  - `source`: it came with an order, a quote or an invoice and stays the source's price, whatever the quantity.
 *
 * A caller who rewrites all lines sends the old price back with the line's id: that is no statement. The price is his
 * only when it differs from the stored one. A line stored before the column is `calculated` while its price equals the
 * value its fill stamped, else `typed`.
 *
 * WHEN THE UNIT OF A LINE CHANGES and nobody states a price in the same call (D315): a price belongs to its unit.
 *  - A `source` price is carried into the new unit (`unitMath.ts`), exactly or rounded once to the Rappen. The answer
 *    names both prices (`priceConverted`), and a rounded one also as the warning `price_rounded` with the difference.
 *    It starts from what was agreed (`agreedPrice.ts`), never from the rounded price before, so there and back again is
 *    the same price.
 *  - A `calculated` price is asked again; under `keep` the price of the pick is carried like a source's.
 *  - A `typed` price stays the number the person typed, now per the new unit. The warning `price_kept` names it.
 *
 * WHEN THE RESOLVER REFUSES (an archived article, a unit whose factor changed): a line that keeps its unit and currency
 * keeps its price and the answer names it (`priceKept`), so typing a quantity is never blocked by the price list. In
 * another unit the old number would be a wrong price, so that change is refused. When the DOCUMENT changes its currency
 * the number stays as it did before (the lines count as typed, `filledCurrencyPatchRefusal` still refuses a filled
 * one), and the answer names every line whose price is not one of the new currency.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { DECIDED, decideLines, decisionOf, sameUnit, stampOfColumns, storedDocumentLines, type Stamp } from './lineDecision.js';
import { priceLine, type LineFillInput } from './lineFill.js';
import { PRICED_IN } from './lineWriter.js';
import { NO_TRACE, TRACE, keepTrace, newTrace, type TraceWord } from './priceTrace.js';
import { stockUnitOf, unitsOn } from './itemUnits.js';
import { factorMove, priceDayOf, type FactorMove } from './priceDay.js';
import type { DiscountColumns } from './lineDiscount.js';
import { AGREED, agreedOf, ownPrice, standsForAnother, storedAgreed, type AgreedColumns } from './agreedPrice.js';
import { convertedPrice, factorsOf, namedUnit, priceRounded, stockUnitNamed, type ConvertedPrice, type NamedUnit } from './unitMath.js';

export const PRICE_ORIGINS = ['calculated', 'typed', 'source'] as const;
export type PriceOrigin = (typeof PRICE_ORIGINS)[number];

export const REPRICE_LINES_SETTING = 'documents.reprice_lines';

/**
 * What the caller of `document_edit` said about the price itself: `calculated` asks the resolver whatever changed,
 * `typed` states the number even when it equals the stored one. A symbol, so no JSON input carries it.
 */
export const PRICE_ACT: unique symbol = Symbol('till.sales.priceAct');

type AnyLine = Record<PropertyKey, unknown>;

export interface OriginRow {
  price_origin?: string | null;
  price_open?: number | null;
  unit_price_minor: number;
  filled_price_minor?: number | null;
}

/** The origin of a stored line's price. */
export function originOf(row: OriginRow): PriceOrigin {
  if ((PRICE_ORIGINS as readonly unknown[]).includes(row.price_origin)) return row.price_origin as PriceOrigin;
  return typeof row.filled_price_minor === 'number' && row.filled_price_minor === row.unit_price_minor ? 'calculated' : 'typed';
}

/** «gilt ab»: a line whose size was agreed elsewhere keeps it whatever its day: by its link, or by a price it still holds. */
export function keepsItsSize(ctx: WorkspaceContext, row: StoredPriceLine): boolean {
  return originOf(row) === 'source' || standsForAnother(ctx, row) || agreedOf(ctx, row) !== null;
}

interface StoredPriceLine extends OriginRow, AgreedColumns, DiscountColumns {
  id: string;
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  supply_period_end: string | null;
  optional: number;
  unit: string | null;
  unit_num: number | null;
  unit_den: number | null;
  filled_from_item_at: string | null;
  filled_tax_code: string | null;
  filled_account_id: string | null;
  price_row_id: string | null;
  cost_center_id?: string | null;
  price_trace_id?: string | null;
  credited_line_position?: number | null;
}

/** The lines of a draft with what their price depends on. */
export function readPriceLines(ctx: WorkspaceContext, documentId: string): StoredPriceLine[] {
  return ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid')
    .all(ctx.workspaceId, documentId) as StoredPriceLine[];
}

/**
 * A stored line as a caller would send it back unchanged: its id, its values and the stamps the last read answered. Its
 * discount is left out: a line that says nothing of it keeps it (`lineDiscount.ts`).
 */
export function payloadOf(row: StoredPriceLine): AnyLine {
  return {
    id: row.id,
    itemId: row.item_id,
    description: row.description,
    quantityMilli: row.quantity_milli,
    unitPriceMinor: row.unit_price_minor,
    taxCode: row.tax_code,
    supplyDate: row.supply_date,
    supplyPeriodEnd: row.supply_period_end,
    ...(row.optional === 1 ? { optional: true } : {}),
    ...(row.price_open === 1 ? { priceOpen: true } : {}),
    ...(row.cost_center_id != null ? { costCenterId: row.cost_center_id } : {}),
    filledFromItemAt: row.filled_from_item_at,
    filledPriceMinor: row.filled_price_minor ?? null,
    filledTaxCode: row.filled_tax_code,
    filledAccountId: row.filled_account_id,
    priceRowId: row.price_row_id,
    ...(row.unit !== null ? { unit: row.unit } : {}),
    ...(row.unit !== null && row.unit_num !== null && row.unit_den !== null ? { unitNum: row.unit_num, unitDen: row.unit_den } : {}),
  };
}

/** What a price is asked for beside the line itself. */
export interface PriceScope {
  contactId: string | null;
  currency: string;
  supplyDate: string | null;
}

export interface Repriced {
  lineId: string | null;
  position: number;
  beforeMinor: number | null;
  afterMinor: number;
}

export interface PriceKept {
  lineId: string | null;
  position: number;
  priceMinor: number;
  /** The resolver's refusal, by code. */
  reason: string;
}

/** A typed price that now counts per another unit. */
export interface TypedPriceKept {
  lineId: string | null;
  position: number;
  priceMinor: number;
  fromUnit: string | null;
  toUnit: string | null;
}

/** A line whose unit holds another number on its new day. */
export interface FactorMoved extends FactorMove {
  lineId: string | null;
  position: number;
}

export type PriceConverted = ConvertedPrice & { lineId: string | null; position: number };

/** What a call says about prices beside `repriced` and `priceKept`: every converted one, and the warnings about units. */
export function unitPriceAnswer(converted: readonly PriceConverted[]): { priceConverted?: PriceConverted[] } {
  return converted.length > 0 ? { priceConverted: [...converted] } : {};
}

export function unitPriceWarnings(priced: { converted: readonly PriceConverted[]; typedKept: readonly TypedPriceKept[]; factorMoved: readonly FactorMoved[] }): unknown[] {
  return [...(priced.typedKept.length > 0 ? [{ code: 'price_kept', lines: [...priced.typedKept], count: priced.typedKept.length }] : []), ...priceRounded(priced.converted), ...factorMovedWarning(priced.factorMoved)];
}

/** «gilt ab»: the lines that count another number now, because their day moved over a change of the unit. */
export const factorMovedWarning = (moved: readonly FactorMoved[]): unknown[] => (moved.length > 0 ? [{ code: 'unit_factor_moved', lines: [...moved], count: moved.length }] : []);

export interface RepriceAnswer<L> {
  ok: true;
  lines: L[] | undefined;
  /** By index: the engine priced this line in this call, so it keeps the stamps it carries. */
  fresh: boolean[];
  repriced: Repriced[];
  priceKept: PriceKept[];
  converted: PriceConverted[];
  typedKept: TypedPriceKept[];
  factorMoved: FactorMoved[];
}

/** An origin the engine settled for a line of this call. A symbol, so no JSON input carries it. */
export const SETTLED_ORIGIN: unique symbol = Symbol('till.sales.settledOrigin');

/** A stamp as the answers name it: the stock unit by its own name. */
const named = (ctx: WorkspaceContext, itemId: string, stamp: Stamp): NamedUnit =>
  stamp.kind === 'unit' ? namedUnit(stamp.unit, factorsOf({ unit_num: stamp.num, unit_den: stamp.den })) : stockUnitNamed(stamp.label ?? stockUnitOf(ctx, itemId));

/** Whether a changed customer, currency or date reaches a line that states no date of its own. */
function scopeChanged(was: PriceScope, now: PriceScope, own: { before: string | null; after: string | null }): boolean {
  return was.contactId !== now.contactId || was.currency !== now.currency || (own.before ?? was.supplyDate) !== (own.after ?? now.supplyDate);
}

/**
 * The lines of one rewrite with every calculated price that depends on what changed asked again. `lines` undefined (the
 * patch names no line) answers the stored lines when the customer, the currency or the date moves a price of theirs,
 * else undefined: a patch that moves no price rewrites no line.
 */
export function repriceLines<L>(
  ctx: WorkspaceContext,
  input: { documentId: string; type: string; lines: readonly L[] | undefined; was: PriceScope; now: PriceScope; /** The act's one day (`dayOfAct`). */ day: () => string },
): RepriceAnswer<L> | { ok: false; result: Result } {
  const none: RepriceAnswer<L> = { ok: true, lines: input.lines as L[] | undefined, fresh: [], repriced: [], priceKept: [], converted: [], typedKept: [], factorMoved: [] };
  const follows = getSetting<string>(ctx, REPRICE_LINES_SETTING) !== 'keep';
  const { was, now } = input;
  const stored = readPriceLines(ctx, input.documentId);
  // «gilt ab»: whether the line's day moved over a change of its unit. A line from an order or an offer keeps what was agreed.
  const factorMoveOf = (r: StoredPriceLine, after: unknown): FactorMove | null => {
    if (!follows || r.item_id === null || r.unit === null || r.unit_num === null || r.unit_den === null) return null;
    const moved = factorMove(
      ctx,
      r.item_id,
      { unit: r.unit, num: r.unit_num, den: r.unit_den },
      priceDayOf({ supplyDate: r.supply_date }, { supplyDate: was.supplyDate, documentDate: input.day }),
      priceDayOf({ supplyDate: after }, { supplyDate: now.supplyDate, documentDate: input.day }),
    );
    return moved === null || keepsItsSize(ctx, r) ? null : moved;
  };
  let given = input.lines;
  if (given === undefined) {
    const moved = follows && stored.some((r) => (r.item_id !== null && r.price_open !== 1 && originOf(r) === 'calculated' && scopeChanged(was, now, { before: r.supply_date, after: r.supply_date })) || factorMoveOf(r, r.supply_date) !== null);
    if (!moved) return none;
    given = stored.map((r) => payloadOf(r) as L);
  }
  if (!Array.isArray(given)) return none;
  const byId = new Map(stored.map((r) => [r.id, r]));
  const deciderLines = storedDocumentLines(ctx, input.documentId);
  const currencyChanges = was.currency !== now.currency;
  const taken = new Set<string>();
  const out: RepriceAnswer<L> = { ok: true, lines: [], fresh: [], repriced: [], priceKept: [], converted: [], typedKept: [], factorMoved: [] };
  for (const [index, sent] of (given as readonly L[]).entries()) {
    const position = index + 1;
    let l = sent;
    let line = l as AnyLine | null;
    const asSent = (): void => {
      (out.lines as L[]).push(l);
      out.fresh.push(false);
    };
    if (line === null || typeof line !== 'object') {
      asSent();
      continue;
    }
    const act = line[PRICE_ACT];
    const itemId = typeof line.itemId === 'string' && line.itemId.length > 0 ? line.itemId : null;
    if (act === 'calculated' && itemId === null) {
      return { ok: false, result: err('invalid_input', { field: 'price', position, reason: 'only a line with an article has a calculated price' }) };
    }
    // One stored line is one line: a second use of its id is judged by the decider, like any other new line.
    const row = typeof line.id === 'string' && !taken.has(line.id) ? byId.get(line.id) : undefined;
    if (row !== undefined) taken.add(row.id);
    const same = row !== undefined && row.item_id === itemId;
    if (same && !Object.prototype.hasOwnProperty.call(line, PRICED_IN) && line[DECIDED] === undefined && !unitChanged(line, row as StoredPriceLine)) {
      const r = row as StoredPriceLine;
      const move = factorMoveOf(r, line.supplyDate ?? null);
      if (move !== null) {
        const typed = line.unitPriceMinor === undefined && r.price_open !== 1 && originOf(r) === 'typed' && act !== 'calculated' && line.fillFromItem !== true;
        line = { ...line, unit: move.unit, unitNum: move.to.num, unitDen: move.to.den, ...(typed ? { unitPriceMinor: r.unit_price_minor } : {}) };
        l = line as L;
        out.factorMoved.push({ lineId: r.id, position, ...move });
      }
    }
    const quantity = (line.quantityMilli ?? (unitsOn(ctx) && same ? row?.quantity_milli : 1000)) as number;
    const unitMoved = same && unitChanged(line, row as StoredPriceLine);
    if (act !== 'calculated') {
      const engine = Object.prototype.hasOwnProperty.call(line, PRICED_IN) || line[DECIDED] !== undefined;
      const statesOther = line.unitPriceMinor !== undefined && line.unitPriceMinor !== null && line.unitPriceMinor !== row?.unit_price_minor;
      const depends =
        follows &&
        !engine &&
        itemId !== null &&
        same &&
        act !== 'typed' &&
        line.fillFromItem !== true &&
        line.priceOpen !== true &&
        !statesOther &&
        originOf(row as StoredPriceLine) === 'calculated' &&
        (quantity !== (row as StoredPriceLine).quantity_milli ||
          unitMoved ||
          scopeChanged(was, now, { before: (row as StoredPriceLine).supply_date, after: (line.supplyDate as string | null | undefined) ?? null }));
      if (!depends) {
        if (engine || !same || itemId === null || row?.price_open === 1 || act === 'typed' || statesOther || line.fillFromItem === true || line.priceOpen === true) {
          asSent();
          continue;
        }
        const stored = row as StoredPriceLine;
        const probe = decideLines(ctx, deciderLines, [{ ...line, unitPriceMinor: stored.unit_price_minor }], { idKey: 'id', context: 'update', scope: { supplyDate: now.supplyDate, documentDate: input.day }, currencyChanges });
        const decision = probe.ok ? decisionOf(probe.lines[0]) : undefined;
        const from = stampOfColumns(stored.unit, stored.unit_num, stored.unit_den, stockUnitOf(ctx, itemId));
        if (decision?.kind !== 'decided' || sameUnit(decision.stamp, from)) {
          asSent();
          continue;
        }
        const to = named(ctx, itemId, decision.stamp);
        const agreed = agreedOf(ctx, stored);
        const origin = stored.price_origin == null && agreed !== null ? 'source' : originOf(stored);
        if (origin === 'typed') {
          // Left out, the price is asked from the list (the decider's rule); sent back, it is the number the person typed.
          if (typeof line.unitPriceMinor === 'number') out.typedKept.push({ lineId: stored.id, position, priceMinor: stored.unit_price_minor, fromUnit: named(ctx, itemId, from).unit, toUnit: to.unit });
          asSent();
          continue;
        }
        const base = agreed ?? ownPrice(ctx, stored);
        const converted = convertedPrice(quantity, base.priceMinor, base, to);
        out.converted.push({ lineId: stored.id, position, ...converted });
        (out.lines as L[]).push({ ...line, unitPriceMinor: converted.afterMinor, [SETTLED_ORIGIN]: origin, [AGREED]: base } as L);
        out.fresh.push(false);
        continue;
      }
    }
    // The decider picks the stamp for a price that is asked again; the filler's price door then prices exactly it.
    const { unitPriceMinor: _price, priceOpen: _open, fillFromItem: _fill, ...rest } = line;
    void _price;
    void _open;
    void _fill;
    const decided = decideLines(ctx, deciderLines, [{ ...rest, fill: true } as AnyLine], { idKey: 'id', context: 'update', scope: { supplyDate: now.supplyDate, documentDate: input.day }, currencyChanges });
    const priced = decided.ok
      ? priceLine(ctx, decided.lines[0] as unknown as LineFillInput, position, {
          verb: 'document',
          legacyContactId: now.contactId,
          contactId: now.contactId,
          currency: now.currency,
          supplyDate: now.supplyDate,
          documentDate: input.day(),
          documentType: input.type,
          explain: true,
        })
      : ({ ...(decided.result as object), position } as unknown as Result);
    if (!priced.ok) {
      // Another unit has no price to keep, and a caller who asked for the price gets the answer.
      if (act === 'calculated' || row === undefined || unitMoved) return { ok: false, result: withMove(priced, out.factorMoved.find((m) => m.position === position)) };
      out.priceKept.push({ lineId: row.id, position, priceMinor: row.unit_price_minor, reason: (priced as { error: string }).error });
      if (currencyChanges) {
        (out.lines as L[]).push({ ...line, [PRICE_ACT]: 'typed' } as L);
        out.fresh.push(false);
      } else {
        // The kept price goes along: a line that left it out would have it asked again by the filler, and be refused.
        (out.lines as L[]).push((typeof line.unitPriceMinor === 'number' ? l : { ...line, unitPriceMinor: row.unit_price_minor }) as L);
        out.fresh.push(false);
      }
      continue;
    }
    const p = priced as unknown as { priceMinor: number; pricedIn: unknown; priceRowId?: string };
    const next: AnyLine = { ...(decided as { lines: AnyLine[] }).lines[0] };
    for (const key of ['fill', 'fillFromItem', 'filledTaxCode', 'filledAccountId', 'priceRowId', 'costPriceMinor', 'costSource']) delete next[key];
    next.unitPriceMinor = p.priceMinor;
    next[PRICED_IN] = p.pricedIn;
    next.filledFromItemAt = same ? (row?.filled_from_item_at ?? null) : null;
    // The draft hint compares the article's price with what the line was filled at: that is the new price now.
    next.filledPriceMinor = act === 'calculated' || typeof row?.filled_price_minor === 'number' ? p.priceMinor : null;
    if (same && row?.filled_tax_code != null) next.filledTaxCode = row.filled_tax_code;
    if (same && row?.filled_account_id != null) next.filledAccountId = row.filled_account_id;
    if (p.priceRowId !== undefined) next.priceRowId = p.priceRowId;
    (out.lines as L[]).push(next as L);
    out.fresh.push(true);
    const before = row === undefined || row.price_open === 1 ? null : row.unit_price_minor;
    if (before !== p.priceMinor) out.repriced.push({ lineId: row?.id ?? null, position, beforeMinor: before, afterMinor: p.priceMinor });
  }
  return out;
}

/** A refusal of a line whose unit holds another number on its new day: what moved, and the way on. */
export function withMove(refused: Result, move: FactorMoved | undefined): Result {
  if (move === undefined) return refused;
  const { unit, from, to } = move;
  return { ...(refused as object), factorMoved: { unit, from, to }, reason: 'on the new day this unit holds another number, and the price for it cannot be asked: state unitPriceMinor with the day' } as unknown as Result;
}

function unitChanged(line: AnyLine, row: StoredPriceLine): boolean {
  const unit = typeof line.unit === 'string' && line.unit.length > 0 ? line.unit : null;
  if (unit === null) return false; // no unit named: the line keeps its stamp
  if (unit !== row.unit) return !(row.unit === null && line.unitNum === 1 && line.unitDen === 1);
  return (line.unitNum ?? row.unit_num) !== row.unit_num || (line.unitDen ?? row.unit_den) !== row.unit_den;
}

/**
 * The origin each line is stored with. `lines` are the lines about to be written, `sent` what the call handed over,
 * by index. An engine copy states its own (`source` when it does not); a price the resolver gave in this call is
 * calculated; a price that is the stored one keeps its origin; every other price was stated.
 *
 * Beside it what the line was agreed at (US-A10.32): a copy and a conversion state it, a price of the list and a new
 * currency end it, and every other line of the same article keeps it, whatever price was typed.
 *
 * And which trace the line points to (D04.2, spec D04 §4.4): the price that was asked just now has its own; a copy and a
 * state that comes back state theirs; a line of the same article keeps the one it has, whatever is typed over it, while
 * the document keeps its customer and its currency (`document.kept`); every other line has none.
 */
export function originsFor<L extends object>(
  lines: readonly L[] | undefined,
  sent: readonly unknown[] | undefined,
  stored: readonly StoredPriceLine[],
  copied: readonly boolean[] | undefined,
  document: { currency: string; kept: boolean },
  currencyChanges = false,
  /** By index: the stored line each line is, also where the caller sent no id (`draftLineMatch.ts`). */
  succeeds: readonly (string | undefined)[] = [],
): L[] | undefined {
  if (!Array.isArray(lines)) return lines as undefined;
  const byId = new Map(stored.map((r) => [r.id, r]));
  return (lines as readonly L[]).map((l, index) => {
    const line = l as unknown as AnyLine;
    const given = (sent?.[index] ?? {}) as AnyLine;
    let origin: PriceOrigin;
    const is = typeof given.id === 'string' ? given.id : succeeds[index];
    const row = is === undefined ? undefined : byId.get(is);
    const states = copied?.[index] === true || given[SETTLED_ORIGIN] !== undefined;
    const fresh = line[PRICED_IN] !== undefined && line[PRICED_IN] !== null;
    const keeps = row !== undefined && row.item_id === (line.itemId ?? null) && !currencyChanges;
    const agreed = fresh ? null : states ? (given[AGREED] ?? null) : keeps ? storedAgreed(row) : null;
    if (fresh) origin = 'calculated';
    else if (copied?.[index] === true) origin = (line.priceOrigin as PriceOrigin | null | undefined) ?? 'source';
    else {
      if (line[SETTLED_ORIGIN] !== undefined || given[SETTLED_ORIGIN] !== undefined) origin = (line[SETTLED_ORIGIN] ?? given[SETTLED_ORIGIN]) as PriceOrigin;
      else if (given[PRICE_ACT] === 'typed') origin = 'typed';
      else if (row !== undefined && row.item_id === (line.itemId ?? null) && row.price_open !== 1 && row.unit_price_minor === line.unitPriceMinor) origin = originOf(row);
      else origin = typeof line.filledPriceMinor === 'number' && line.filledPriceMinor === line.unitPriceMinor ? 'calculated' : 'typed';
    }
    const said = given[TRACE] as TraceWord | undefined;
    const trace = fresh ? newTrace(document.currency) : (said ?? (copied?.[index] === true ? undefined : keeps && document.kept ? keepTrace(row.price_trace_id) : NO_TRACE));
    return { ...l, priceOrigin: origin, [AGREED]: agreed, [TRACE]: trace };
  });
}
