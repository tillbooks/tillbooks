/**
 * D00 US-D00.37 («gilt ab», 24.12.2026): WHAT MOVES ON THE DAY A UNIT OF AN ITEM CHANGES ITS SIZE, before the day comes.
 *
 * From 1 February a box holds 10 pieces, no longer 12. A price per box then says another price per piece, a price per piece
 * another one per box; the supplier's pack has a size of its own and does not follow; and orders, agreements,
 * offers, drafts, Serien and purchase requests stand there written with 12. `item_unit_moves` answers all of it for one planned day, or for a size nobody
 * has entered yet (`unit`, `num`, `den`). It decides nothing and writes nothing.
 *
 * NO PRICE IS WORKED OUT HERE. Each figure is what the one door (`chargedPrice`) answers for a line of that day: on the
 * evening before and on the day, for everyone who pays a price of their own, per unit, and at every quantity where a price
 * steps, from the smallest. Whether the size is the reason is asked too, never guessed: the same line, had no size changed.
 * A size only tried is asked the same way (`withTriedSizes`). A price that is no whole Rappen in a unit is null, because a line in that unit
 * is refused then, never rounded (R4). The one figure beside it is marked `workedOutFrom`: what a price per box comes to
 * per piece, for the reader's eye; no line is charged by it.
 *
 * §H-TENANT on every query. Whoever may not read sales gets of the written lines the purchase requests alone: `withheld` says so.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookDayOf, bookToday } from '../time/day.js';
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
import { supplierPacksOf } from '../purchase/supplierPrices.js';
import { drawnOf, openOf } from './agreementDraw.js';
import { chargedPrice } from './chargedPrice.js';
import { LARGEST_SIZE, OPEN_REQUEST_LINE, convertUnitPrice, priceUnitOf, readItemUnits, sizeOf, stockUnitOf, unitFactor, unitHistory, sharedUnitsOf, unitNameOf, unitsOn, withTriedSizes } from './itemUnits.js';
import type { UnitFactor } from './itemUnits.js';
import { listsOfItem } from './priceLists.js';
import type { ListOfItem, ResolvePriceInput, ResolvedPrice } from './priceLists.js';
import { previousDay, quantityPoints } from './priceSteps.js';
import { parseTags, segmentKey, segmentsOfContact, survivorOf } from './segmentLists.js';

export interface ItemUnitMovesInput {
  itemId?: string;
  /** The day; absent: the next one a unit of the item changes on. */
  day?: string | null;
  /** A size nobody has entered: this unit would hold `num/den` from `day` on. */
  unit?: string;
  num?: number;
  den?: number;
  /** `all`: every line of an open record written in a further unit of the item, whatever size it stores, also when no day is planned. */
  written?: string;
  /** With `written: all`: only the lines in this unit, and only orders or only Serien. Asked before the list is cut to its length. */
  writtenUnit?: string;
  writtenKind?: string;
}

/** Whose price it is: the item's own, its price for returned goods, one of a list for the item, or for its price group. */
export type Source = 'item' | 'credit' | 'list' | 'group';

/** What one unit costs on one day. */
export interface ChargedSide {
  /** Null: a line in this unit is refused that day, and `error` says why. */
  readonly priceMinor: number | null;
  /** On a refused side the currency of `stated`; null where the refusal names no price. */
  readonly currency: string | null;
  readonly error?: string;
  /** A unit that is a fraction of the main unit (1/3): a line takes only multiples of this quantity, any other is refused. */
  readonly quantityStepMilli?: number;
  /** Whose price the side is. A refused side says `list` with the id of its list, else null: the refusal does not tell the item's own price and its price for returned goods apart. */
  readonly by: Source | null;
  readonly priceListId?: string;
  /** The name of that list, so each side says its own: for customers in several segments another list may win from the day on. */
  readonly listName?: string;
  /** The item is a set that costs the sum of its parts. */
  readonly kit?: true;
  /** The price as it is stated, and the unit it is stated in. */
  readonly stated?: { readonly minor: number; readonly unit: string | null };
}

/** A price that says something else from the day on: the item's own one, or that of one list. */
export interface MovedPrice {
  readonly source: Source;
  readonly priceListId?: string;
  readonly name?: string;
  readonly priceGroup?: string;
  /** For customers in these segments together: from the day on another of their lists wins. */
  readonly segments?: readonly string[];
  /** The unit `from` and `to` are for. */
  readonly unit: string | null;
  readonly from: ChargedSide;
  readonly to: ChargedSide;
  /** Set where the figures hold from a quantity on or only below one (thousandths of `unit`, or of `workedOutFrom`). */
  readonly fromQtyMilli?: number;
  readonly belowQtyMilli?: number;
  /** Not charged: the price per this unit, said per the main unit. */
  readonly workedOutFrom?: string;
}

/** A unit that holds another size from the day on. */
export interface MovedUnit {
  readonly unit: string;
  readonly from: UnitFactor;
  readonly to: UnitFactor;
}
/** The pack a supplier sells the item in, named like a unit that changes; `follows`: it holds what the unit holds from the day on. */
export interface MovedPack {
  readonly supplierContactId: string;
  readonly supplierName: string | null;
  readonly unit: string;
  readonly factor: number;
  readonly validFrom: string;
  readonly follows: boolean;
}
/** A set that costs the sum of its parts, where this item's own price is stated in a unit that changes. */
export interface MovedSet {
  readonly itemId: string;
  readonly name: string;
}
/** The whole answer of `item_unit_moves`. `src/core/sales/itemUnitMovesRows.ts` reads every field of it, or says why not. */
export type ItemUnitMovesAnswer = {
  readonly itemId: string;
  readonly stockUnit: string | null;
  /** The day answered for; null: no day is planned, or only the written lines were asked (`asked.written`). */
  readonly day: string | null;
  /** Every day ahead a unit of the item changes on. */
  readonly days: readonly string[];
  /** What the caller sent, so the answer says by itself what it is an answer to. */
  readonly asked: { readonly written?: 'all'; readonly writtenUnit?: string; readonly writtenKind?: string; readonly tried?: { readonly unit: string; readonly num: number; readonly den: number } };
  readonly units: readonly MovedUnit[];
  readonly prices: readonly MovedPrice[];
  readonly payersLeft: number;
  readonly packs: readonly MovedPack[];
  readonly written: readonly WrittenLine[];
  readonly writtenCount: number;
  /** Only where lines of sales could stand in `written`: a unit changes on the day, or all written lines were asked. */
  readonly withheld?: 'read_sales';
  readonly sets: readonly MovedSet[];
  readonly onHand: number;
};

/** A line of an open record and the size it was written with. A stored fact, no forecast of what is made of it later. */
export interface WrittenLine {
  readonly kind: 'document' | 'sales_order' | 'sales_agreement' | 'recurring_schedule' | 'requisition';
  readonly id: string;
  /** Of a document: invoice, quote, credit_note and so on. */
  readonly type?: string;
  /** Of a Serie: its rhythm (monthly, quarterly, yearly, custom). */
  readonly interval?: string;
  readonly number: string | null;
  readonly contactId: string | null;
  readonly contactName: string | null;
  readonly date: string | null;
  readonly unit: string;
  readonly quantityMilli: number;
  readonly num: number;
  readonly den: number;
}

/** After so many questions (a good second) no further payer is asked for; `payersLeft` says how many were not. */
const QUESTIONS_ASKED = 4000;

/** So many written lines are named, the newest first; `writtenCount` says how many there are. */
const WRITTEN_SHOWN = 50;

const same = (a: UnitFactor, b: UnitFactor): boolean => a.num === b.num && a.den === b.den;
const STOCK: UnitFactor = { num: 1, den: 1 };
const INEXACT = 'unit_conversion_inexact';

export function itemUnitMoves(ctx: WorkspaceContext, input: ItemUnitMovesInput): Result {
  const itemId = input.itemId;
  if (typeof itemId !== 'string' || itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  const item = ctx.store.db.prepare('SELECT price_group FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { price_group: string | null } | undefined;
  if (item === undefined) return err('not_found', { itemId });
  if (!unitsOn(ctx)) return err('setting_off', { setting: 'items.units', reason: 'items.units is off: the item has one unit' });
  const asked = input.day ?? null;
  if (asked !== null && (typeof asked !== 'string' || !isValidRateDate(asked))) return err('invalid_input', { field: 'day', reason: 'a day, YYYY-MM-DD' });

  const units = readItemUnits(ctx, itemId);
  const today = bookToday(ctx);
  const planned = [...new Set(units.flatMap((u) => unitHistory(ctx, itemId, u)?.changes.map((c) => c.validFrom) ?? []))].sort();
  const days = planned.filter((d) => d > today);
  const trial = trialSize(input, units);
  if ('error' in trial) return trial.error;
  if (trial.size !== null && asked === null) return err('invalid_input', { field: 'day', reason: 'a size that is only tried needs its day' });
  const day = asked === null ? (days[0] ?? null) : toIsoDay(asked);
  const stockUnit = stockUnitOf(ctx, itemId);
  if (input.written !== undefined && input.written !== 'all') return err('invalid_input', { field: 'written', reason: 'all, or absent' });
  // Every written line is its own question: it has no day, and nothing of a day is worked out beside it.
  if (input.written === 'all' && (asked !== null || trial.size !== null)) return err('invalid_input', { field: 'written', reason: 'all written lines are asked without a day and without a tried size' });
  const said = {
    ...(input.written === 'all' ? { written: 'all' as const } : {}),
    ...(input.writtenUnit === undefined ? {} : { writtenUnit: input.writtenUnit }),
    ...(input.writtenKind === undefined ? {} : { writtenKind: input.writtenKind }),
    ...(trial.size === null ? {} : { tried: { unit: trial.size.unit, num: trial.size.factor.num, den: trial.size.factor.den } }),
  };
  const head = { itemId, stockUnit, day: input.written === 'all' ? null : day, days, asked: said };
  const sales = ctx.capabilities.assert('read_sales').ok;
  if ((input.writtenUnit !== undefined || input.writtenKind !== undefined) && input.written !== 'all') return err('invalid_input', { field: input.writtenUnit !== undefined ? 'writtenUnit' : 'writtenKind', reason: 'only with written: all' });
  if (input.writtenUnit !== undefined && !units.includes(input.writtenUnit)) return err('invalid_input', { field: 'writtenUnit', reason: 'a further unit of this item: a line in the main unit stores no size' });
  if (input.writtenKind !== undefined && input.writtenKind !== 'orders' && input.writtenKind !== 'series') return err('invalid_input', { field: 'writtenKind', reason: 'orders or series' });
  // An order is a sales order, or a document of the type order: both are «Auftrag» to whom they are named.
  const isAsked = (l: { kind: string; type?: string }): boolean =>
    input.writtenKind === undefined || (input.writtenKind === 'series' ? l.kind === 'recurring_schedule' : l.kind === 'sales_order' || (l.kind === 'document' && l.type === 'order'));
  const every =
    input.written === 'all'
      ? openLines(ctx, itemId, units, sales).filter((l) => (input.writtenUnit === undefined || l.unit === input.writtenUnit) && isAsked(l))
      : null;
  if (day === null || every !== null) {
    const written = every ?? [];
    return ok<ItemUnitMovesAnswer>({ ...head, units: [], prices: [], payersLeft: 0, packs: [], written: written.slice(0, WRITTEN_SHOWN), writtenCount: written.length, ...(every !== null && !sales ? { withheld: 'read_sales' as const } : {}), sets: [], onHand: onHandOf(ctx, itemId) });
  }

  const eve = previousDay(day);
  const book = trial.size === null ? ctx : withTriedSizes(ctx, [{ itemId, day, ...trial.size }]);
  const before = (unit: string | null): UnitFactor | undefined => unitFactor(book, itemId, unit, { at: eve });
  const after = (unit: string | null): UnitFactor | undefined => unitFactor(book, itemId, unit, { at: day });
  const changed = units.flatMap((unit) => {
    const [from, to] = [before(unit), after(unit)];
    return from === undefined || to === undefined || same(from, to) ? [] : [{ unit, from, to }];
  });
  const names = changed.map((c) => c.unit);
  const written = changed.length > 0 ? writtenLines(ctx, itemId, new Map(changed.map((c) => [c.unit, c.to])), sales) : [];
  return ok<ItemUnitMovesAnswer>({
    ...head,
    units: changed,
    ...(changed.length === 0 ? { prices: [], payersLeft: 0 } : movedPrices(book, itemId, item.price_group, { units, changed, stockUnit, eve, day })),
    packs: names.length === 0 ? [] : supplierPacksOf(ctx, itemId, names, day).map((p) => ({ ...p, follows: same({ num: p.factor, den: 1 }, after(p.unit) ?? STOCK) })),
    written: written.slice(0, WRITTEN_SHOWN),
    writtenCount: written.length,
    ...(sales || changed.length === 0 ? {} : { withheld: 'read_sales' as const }),
    sets: pricedSetsOf(ctx, itemId, names),
    onHand: onHandOf(ctx, itemId),
  });
}

function trialSize(input: ItemUnitMovesInput, units: readonly string[]): { size: { unit: string; factor: UnitFactor } | null } | { error: Result } {
  if (input.unit === undefined && input.num === undefined && input.den === undefined) return { size: null };
  const unit = unitNameOf(input.unit);
  if (unit === null || !units.includes(unit)) return { error: err('invalid_input', { field: 'unit', reason: 'a unit of the item: item_unit_list names them' }) };
  const [num, den] = [input.num, input.den ?? 1];
  const factor = sizeOf(num, den);
  if (factor === null) return { error: err('unit_factor_invalid', { unit, num, den, reason: `num and den are positive integers up to ${LARGEST_SIZE}` }) };
  return { size: { unit, factor } };
}

interface Move {
  readonly units: readonly string[];
  readonly changed: readonly { readonly unit: string; readonly from: UnitFactor; readonly to: UnitFactor }[];
  readonly stockUnit: string | null;
  readonly eve: string;
  readonly day: string;
}

/**
 * Who pays a price of their own: everybody, whoever returns goods, a segment, a warehouse, a customer. Each is asked for as an
 * invoice asks (all lists of a customer together, then the next level), so no rule about which row wins stands here. `lists`
 * are the payer's own: an answer that comes from another level belongs to the payer that level is for.
 */
interface Payer {
  readonly who: Partial<ResolvePriceInput>;
  readonly segments?: readonly string[];
  /** Customers in several segments with a list: only where another of their lists wins from the day on. */
  readonly switches?: true;
  readonly lists: ReadonlySet<string> | null;
  /** Every row the answer can step on, also where it falls to the next level. */
  readonly rows: ListOfItem['rows'];
}

function payersOf(ctx: WorkspaceContext, itemId: string, eve: string, day: string): { payers: Payer[]; names: ReadonlyMap<string, string> } {
  const lists = listsOfItem(ctx, itemId, eve, day);
  const of = (key: 'segment' | 'warehouseId' | 'contactId', keyOf: (v: string) => string = (v) => v): [string, ListOfItem[]][] => {
    const by = new Map<string, ListOfItem[]>();
    for (const l of lists) if (l[key] !== null) by.set(keyOf(l[key]), [...(by.get(keyOf(l[key])) ?? []), l]);
    return [...by];
  };
  const own = (mine: readonly ListOfItem[]): Pick<Payer, 'lists' | 'rows'> => ({ lists: new Set(mine.map((l) => l.id)), rows: mine.flatMap((l) => l.rows) });
  const segments = of('segment', segmentKey);
  const bySegment = new Map(segments);
  return {
    names: new Map(lists.map((l) => [l.id, l.name])),
    payers: [
      { who: {}, lists: null, rows: [] },
      { who: { forCredit: true }, lists: null, rows: [] },
      ...segments.map(([segment, mine]) => ({ who: {}, segments: [segment], ...own(mine) })),
      ...togetherIn(ctx, bySegment).map((together) => ({ who: {}, segments: together, switches: true as const, ...own(together.flatMap((s) => bySegment.get(s) ?? [])) })),
      ...of('warehouseId').map(([warehouseId, mine]) => ({ who: { warehouseId }, ...own(mine) })),
      // Whoever was merged into another customer is on no new line.
      ...of('contactId')
        .filter(([contactId]) => survivorOf(ctx, contactId) === contactId)
        .map(([contactId, mine]) => {
          const next = segmentsOfContact(ctx, contactId).flatMap((s) => bySegment.get(segmentKey(s)) ?? []);
          return { who: { contactId }, lists: own(mine).lists, rows: own([...mine, ...next]).rows };
        }),
    ],
  };
}

/** The segments with a list that customers are in at the same time, in the customer's order, each combination once. */
function togetherIn(ctx: WorkspaceContext, priced: ReadonlyMap<string, unknown>): string[][] {
  if (priced.size < 2) return [];
  const rows = ctx.store.db.prepare('SELECT DISTINCT segments FROM contact WHERE workspace_id = ? AND segments IS NOT NULL AND merged_into_id IS NULL ORDER BY segments').all(ctx.workspaceId) as { segments: string }[];
  const sets = rows.map((r) => [...new Set(parseTags(r.segments).map(segmentKey))].filter((s) => priced.has(s))).filter((s) => s.length > 1);
  return [...new Map(sets.map((s) => [s.join('\n'), s])).values()];
}

/**
 * The prices that say something else from the day on, because of the size. Whether the size is the reason is not read off the
 * rows, it is asked: in a unit that keeps its size, the same line on the same day with the old sizes (`held`), and on the
 * evening before with the new ones (`early`). In a unit that changes every other price is named, also where its row is a new one.
 */
function movedPrices(ctx: WorkspaceContext, itemId: string, priceGroup: string | null, move: Move): { prices: MovedPrice[]; payersLeft: number } {
  const { changed, eve, day, stockUnit } = move;
  const sizes = new Map(changed.map((c) => [c.unit, c]));
  const held = withTriedSizes(ctx, changed.map((c) => ({ itemId, unit: c.unit, day, factor: c.from })));
  const early = withTriedSizes(ctx, changed.map((c) => ({ itemId, unit: c.unit, day: eve, factor: c.to })));
  const { payers, names } = payersOf(ctx, itemId, eve, day);
  const units = [...new Set([stockUnit, ...move.units, ...sharedUnitsOf(ctx, stockUnit)])];
  const steps = new Map(units.map((unit) => [unit, [eve, day].map((at) => unitFactor(ctx, itemId, unit, { at })?.den ?? 1)]));
  /** Each side with the name of its list. */
  const whose = (res: Result, step: number): ChargedSide => {
    const s = sideOf(res, step);
    const listName = s.priceListId === undefined ? undefined : names.get(s.priceListId);
    return listName === undefined ? s : { ...s, listName };
  };
  const out: MovedPrice[] = [];
  let asked = 0;
  let done = 0;
  for (const payer of payers) {
    if (asked >= QUESTIONS_ASKED) break;
    done += 1;
    const mine = (s: ChargedSide): boolean => (payer.lists === null ? (payer.who.forCredit === true) === (s.by === 'credit') : s.priceListId !== undefined && payer.lists.has(s.priceListId));
    for (const unit of units) {
      const [stepBefore, stepAfter] = steps.get(unit) as [number, number];
      const ask = (book: WorkspaceContext, at: string, quantityMilli: number): ChargedSide =>
        whose(
          chargedPrice(book, { itemId, at, quantityMilli, ...(unit === null ? {} : { unit }), ...payer.who }, { ignoreArchived: true, trail: true, ...(payer.segments === undefined ? {} : { segments: payer.segments }) }),
          at === day ? stepAfter : stepBefore,
        );
      // From the smallest quantity there is; the answers of neighbouring steps that are the same are one range.
      const breaks = payer.rows.length === 0 ? [] : [eve, day].flatMap((d) => quantityPoints(ctx, itemId, unit === stockUnit ? null : unit, payer.rows, [d]).breaks);
      const ranges: { at: number; from: ChargedSide; to: ChargedSide; moves: boolean }[] = [];
      for (const at of [...new Set([1, ...breaks])].sort((a, b) => a - b)) {
        asked += 2;
        const [from, to] = [ask(ctx, eve, at), ask(ctx, day, at)];
        const moves = !sameFigure(from, to) && (sizes.has(unit ?? '') || !sameFigure(ask(held, day, at), to) || !sameFigure(ask(early, eve, at), from));
        const range = { at, from, to, moves };
        const last = ranges.at(-1);
        if (last === undefined || last.moves !== moves || !alike(last.from, from) || !alike(last.to, to)) ranges.push(range);
      }
      for (const [i, { at, from, to, moves }] of ranges.entries()) {
        const said = [to, from].find(mine);
        if (said === undefined) continue;
        const next = ranges[i + 1];
        const listId = payer.lists === null ? undefined : said.priceListId;
        const entry = {
          source: said.by ?? 'item',
          ...(listId === undefined ? {} : { priceListId: listId, name: names.get(listId) as string }),
          ...(said.by === 'group' && priceGroup !== null ? { priceGroup } : {}),
          ...(at > 1 ? { fromQtyMilli: at } : {}),
          ...(next === undefined ? {} : { belowQtyMilli: next.at }),
        };
        if (payer.switches === true && from.priceListId === to.priceListId) continue;
        if (moves) out.push({ ...entry, ...(payer.switches === true ? { segments: payer.segments } : {}), unit, from, to });
        if (payer.switches === true) continue;
        // A list's price per box: no line per piece takes it, yet it says what a piece in the box costs from now on. The
        // item's own price per box is what a line per piece is charged by, so that entry stands above already.
        const size = sizes.get(unit ?? '');
        if (payer.lists === null || size === undefined || (from.stated?.unit !== unit && to.stated?.unit !== unit)) continue;
        const [was, now] = [perStock(from, size.from), perStock(to, size.to)];
        if (!sameFigure(was, now)) out.push({ ...entry, unit: stockUnit, from: was, to: now, workedOutFrom: unit as string });
      }
    }
  }
  return { prices: out, payersLeft: payers.length - done };
}

function sideOf(res: Result, quantityStep: number): ChargedSide {
  const step = quantityStep === 1 ? {} : { quantityStepMilli: quantityStep };
  if (res.ok) {
    const r = res as unknown as ResolvedPrice;
    return {
      priceMinor: r.priceMinor,
      currency: r.currency,
      ...step,
      by: r.source === 'credit' ? 'credit' : r.priceListId === undefined ? 'item' : r.viaGroup === true ? 'group' : 'list',
      ...(r.priceListId === undefined ? {} : { priceListId: r.priceListId }),
      ...(r.kit === true ? { kit: true as const } : {}),
      ...(r.trail === undefined ? {} : { stated: r.trail.stated }),
    };
  }
  const no = res as unknown as { error: string; priceListId?: string; priceMinor?: number; currency?: string; fromUnit?: string | null };
  return {
    priceMinor: null,
    currency: no.currency ?? null,
    error: no.error,
    ...step,
    by: no.priceListId === undefined ? null : 'list',
    ...(no.priceListId === undefined ? {} : { priceListId: no.priceListId }),
    ...(typeof no.priceMinor === 'number' && no.fromUnit !== undefined ? { stated: { minor: no.priceMinor, unit: no.fromUnit } } : {}),
  };
}

/** The price of a unit of `size` main units, said per main unit. */
function perStock(s: ChargedSide, size: UnitFactor): ChargedSide {
  if (s.priceMinor === null) return s;
  const priceMinor = convertUnitPrice(s.priceMinor, size, STOCK);
  return priceMinor === null ? { ...s, priceMinor, error: INEXACT } : { ...s, priceMinor };
}

const alike = (a: ChargedSide, b: ChargedSide): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Refused on both days for the same reason is the same: what is stated behind a refusal moves nothing a line is charged, its currency included. */
const sameFigure = (a: ChargedSide, b: ChargedSide): boolean => a.priceMinor === b.priceMinor && a.error === b.error && (a.priceMinor === null || a.currency === b.currency);

/** The sets whose price is the sum of their parts, where this item's own price is stated in a unit that changes. */
function pricedSetsOf(ctx: WorkspaceContext, itemId: string, names: readonly string[]): { itemId: string; name: string }[] {
  if (getSetting<string>(ctx, 'items.price.kit_mode') === 'own' || !names.includes(priceUnitOf(ctx, itemId) ?? '')) return [];
  return ctx.store.db
    .prepare(
      `SELECT DISTINCT i.id AS itemId, i.name AS name FROM item_component c JOIN item i ON i.id = c.set_item_id AND i.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.component_item_id = ? AND i.archived = 0 ORDER BY i.name, i.id`,
    )
    .all(ctx.workspaceId, itemId) as { itemId: string; name: string }[];
}

function onHandOf(ctx: WorkspaceContext, itemId: string): number {
  return (ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, itemId) as { n: number }).n;
}

/**
 * The lines of open records written in a unit that changes, with another size than the one of the day: drafts and open offers,
 * orders, agreements, Serien, purchase requests. It says what stands there, not what becomes of it: a Serie at the item's
 * price of the day bills the size of the day, a request saved again takes the size of that day. An order line already
 * delivered and billed, and a request line already ordered, is done.
 */
function writtenLines(ctx: WorkspaceContext, itemId: string, next: ReadonlyMap<string, UnitFactor>, sales: boolean): WrittenLine[] {
  const lines = [...(sales ? salesLines(ctx, itemId, [...next.keys()]) : []), ...requestedLines(ctx, itemId, [...next.keys()])];
  return lines
    .filter((k) => !same({ num: k.num, den: k.den }, next.get(k.unit) as UnitFactor))
    .sort((a, b) => ((a.date ?? '') < (b.date ?? '') ? 1 : (a.date ?? '') > (b.date ?? '') ? -1 : a.id < b.id ? -1 : 1));
}

const newestFirst = (a: WrittenLine, b: WrittenLine): number => ((a.date ?? '') < (b.date ?? '') ? 1 : (a.date ?? '') > (b.date ?? '') ? -1 : a.id < b.id ? -1 : 1);
/** Every line of an open record written in one of these units, whatever size it stores. */
function openLines(ctx: WorkspaceContext, itemId: string, names: readonly string[], sales: boolean): WrittenLine[] {
  if (names.length === 0) return [];
  return [...(sales ? salesLines(ctx, itemId, names) : []), ...requestedLines(ctx, itemId, names)].sort(newestFirst);
}

/** A line as it is read, with the moment its record was made: that moment's day in the book stands in where the record has no day of its own. */
type Made = WrittenLine & { madeAt: string };
const dated = (ctx: WorkspaceContext) => ({ madeAt, ...line }: Made): WrittenLine => ({ ...line, date: line.date ?? bookDayOf(ctx, madeAt) });

function salesLines(ctx: WorkspaceContext, itemId: string, names: readonly string[]): WrittenLine[] {
  const { db } = ctx.store;
  const marks = names.map(() => '?').join(', ');
  const documents = (db
    .prepare(
      `SELECT 'document' AS kind, d.id, d.type, d.number, d.contact_id AS contactId, c.name AS contactName, d.issue_date AS date, d.created_at AS madeAt,
              l.unit, l.quantity_milli AS quantityMilli, l.unit_num AS num, l.unit_den AS den
         FROM document_line l JOIN document d ON d.id = l.document_id AND d.workspace_id = l.workspace_id
         LEFT JOIN contact c ON c.id = d.contact_id AND c.workspace_id = d.workspace_id
        WHERE l.workspace_id = ? AND l.item_id = ? AND l.unit IN (${marks}) AND l.unit_num IS NOT NULL
          AND (d.status = 'draft' OR (d.type IN ('quote', 'order') AND d.status IN ('issued', 'sent', 'accepted', 'confirmed')))`,
    )
    .all(ctx.workspaceId, itemId, ...names) as Made[]).map(dated(ctx));
  const orders = db
    .prepare(
      `SELECT 'sales_order' AS kind, o.id, o.number, o.contact_id AS contactId, c.name AS contactName, o.order_date AS date,
              l.stamp_unit AS unit, l.qty AS quantityMilli, l.unit_num AS num, l.unit_den AS den
         FROM so_line l JOIN sales_order o ON o.id = l.sales_order_id AND o.workspace_id = l.workspace_id
         LEFT JOIN contact c ON c.id = o.contact_id AND c.workspace_id = o.workspace_id
        WHERE l.workspace_id = ? AND l.item_id = ? AND l.stamp_unit IN (${marks}) AND l.unit_num IS NOT NULL AND o.status NOT IN ('cancelled', 'invoiced')
          AND l.qty > MIN(l.delivered_qty, l.invoiced_qty)`,
    )
    .all(ctx.workspaceId, itemId, ...names) as WrittenLine[];
  const agreements: WrittenLine[] = (db
    .prepare(
      `SELECT 'sales_agreement' AS kind, a.id, a.number, a.contact_id AS contactId, c.name AS contactName, a.valid_from AS date, a.created_at AS madeAt,
              l.unit, l.qty AS quantityMilli, l.unit_num AS num, l.unit_den AS den, l.id AS lineId
         FROM sales_agreement_line l JOIN sales_agreement a ON a.id = l.agreement_id AND a.workspace_id = l.workspace_id
         LEFT JOIN contact c ON c.id = a.contact_id AND c.workspace_id = a.workspace_id
        WHERE l.workspace_id = ? AND l.item_id = ? AND l.unit IN (${marks}) AND l.unit_num IS NOT NULL AND a.closed_at IS NULL`,
    )
    .all(ctx.workspaceId, itemId, ...names) as (Made & { lineId: string })[])
    // A line called off in full is finished; the orders that took it stand for themselves.
    .filter((l) => openOf({ qty: l.quantityMilli }, drawnOf(ctx, { id: l.lineId, item_id: itemId, unit_num: l.num, unit_den: l.den }).called).num > 0n)
    .map(({ lineId: _, ...l }) => dated(ctx)(l));
  const serien = [
    serieLines(ctx, 'lines_json', '$', '', itemId, names),
    serieLines(ctx, 'pending_change', '$.lines', '', itemId, names),
    // A one-off line whose draft still stands is named with that draft; thrown away, the line waits on the Serie again.
    serieLines(ctx, 'next_only', '$', "AND NOT EXISTS (SELECT 1 FROM document d WHERE d.workspace_id = s.workspace_id AND d.id = json_extract(j.value, '$.draft.documentId'))", itemId, names),
  ];
  // A planned change repeats the lines it leaves alone: a line is named once, however many places hold it, and two lines
  // that are the same in one place are two.
  const said = new Map<string, number>();
  const serienOnce = serien.flatMap((place) => {
    const here = new Map<string, number>();
    return place.filter((k) => {
      const key = JSON.stringify([k.id, k.unit, k.quantityMilli, k.num, k.den]);
      const n = (here.get(key) ?? 0) + 1;
      here.set(key, n);
      return n > (said.get(key) ?? 0) && said.set(key, n) !== undefined;
    });
  });
  return [...orders, ...agreements, ...documents, ...serienOnce];
}

/** The lines of purchase requests that still order something. */
function requestedLines(ctx: WorkspaceContext, itemId: string, names: readonly string[]): WrittenLine[] {
  return (ctx.store.db
    .prepare(
      `SELECT 'requisition' AS kind, r.id, r.number, l.preferred_supplier_id AS contactId, c.name AS contactName, NULL AS date, r.created_at AS madeAt,
              l.uom AS unit, l.qty_milli AS quantityMilli, l.uom_factor AS num, 1 AS den
         FROM requisition_line l JOIN requisition r ON r.id = l.requisition_id AND r.workspace_id = l.workspace_id
         LEFT JOIN contact c ON c.id = l.preferred_supplier_id AND c.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.item_id = ? AND l.uom IN (${names.map(() => '?').join(', ')}) AND l.uom_factor IS NOT NULL
          AND ${OPEN_REQUEST_LINE}`,
    )
    .all(ctx.workspaceId, itemId, ...names) as Made[]).map(dated(ctx));
}

/** The lines of the Serien that have not ended, from one of the three places a Serie keeps lines in. */
function serieLines(ctx: WorkspaceContext, column: 'lines_json' | 'pending_change' | 'next_only', path: string, only: string, itemId: string, names: readonly string[]): WrittenLine[] {
  return ctx.store.db
    .prepare(
      `SELECT 'recurring_schedule' AS kind, s.id, s.name AS number, s.interval AS interval, s.contact_id AS contactId, c.name AS contactName, s.next_run_date AS date,
              json_extract(j.value, '$.unit') AS unit, COALESCE(json_extract(j.value, '$.quantityMilli'), 1000) AS quantityMilli,
              json_extract(j.value, '$.unitNum') AS num, json_extract(j.value, '$.unitDen') AS den
         FROM recurring_schedule s, json_each(CASE WHEN json_valid(s.${column}) THEN s.${column} ELSE '[]' END, '${path}') j
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status <> 'ended' AND json_extract(j.value, '$.itemId') = ? AND json_extract(j.value, '$.unit') IN (${names.map(() => '?').join(', ')})
          AND json_extract(j.value, '$.unitNum') IS NOT NULL ${only}`,
    )
    .all(ctx.workspaceId, itemId, ...names) as WrittenLine[];
}
