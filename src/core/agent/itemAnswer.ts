/**
 * D00 US-D00.80 and .81 (P7, the agent panel): `item_questions` says what can be asked about one item, `item_answer` answers one
 * of them. No model, no text of its own and no new figure: an answer is the facts of the verbs that own them (`./itemQuestions.ts`), and
 * what they mean as `statements` (`./itemStatements.ts`), which the Studio and an agent put into words. Both are reads; nothing leaves the machine and nothing is stored.
 *
 * FOUR RULES:
 *  - The rights of the ASKER decide, for the whole question, before anything is read. The door asks them (`actionCapabilities.ts`), and
 *    the engine asks them again, so a caller inside TILL is held too, and the blocks of the asker's role (`access.action_rights`) for
 *    every verb the answer reads: an answer is no way around a verb that is closed. What only a part of an answer would show (the value
 *    of an order) is left out without the right, and `costsVisible: false` says so.
 *  - AN ANSWER HAS NO STORE. It gets a reader that takes the verbs its question names and no other (`ItemAnswerVerb`), so the list of
 *    what it reads cannot be shorter than what it reads.
 *  - The owner of a figure also owns its reason (why nothing is ordered, why a value is not one): it is passed on, never found again here.
 *    What TILL does not keep is said (`kept: false`), never answered as zero or as nobody.
 *  - An input a question does not take is refused, never passed over in silence.
 *
 * §H-TENANT: every verb below scopes to the workspace; another workspace's item is `not_found`.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { ITEM_COSTS_CAPABILITY } from '../access/itemCosts.js';
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { actionBlockRefusal } from '../access/accessRules.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isCalendarDay } from '../time/day.js';
import { dayOfAct } from '../sales/documentNumbering.js';
import { getItem, listItems, itemSalesSummary, itemSiteList, chargedPriceAnswer, explainPrice } from '../sales/index.js';
import { listItemCategories } from '../sales/itemCategories.js';
import { itemUnitList, unitsOn } from '../sales/itemUnits.js';
import type { PriceStep } from '../sales/priceExplain.js';
import { itemUnitMoves } from '../sales/itemUnitMoves.js';
import type { ItemUnitMovesAnswer } from '../sales/itemUnitMoves.js';
import { getContact } from '../sales/contact.js';
import { itemStock, itemCanPromise, RESERVATION_SETTING } from '../stock/itemStock.js';
import type { BlockedPart, InspectionPart, LaterPart, OnOrderPart, PlacePart, ReservedPart } from '../stock/itemStock.js';
import { inventoryValuationPreview } from '../inventory/valuationPolicy.js';
import { locationGet, locationList } from '../inventory/location.js';
import { warehouseList } from '../inventory/warehouse.js';
import { supplierPriceList } from '../purchase/supplierPrices.js';
import { itemReorder, reorderPolicyList } from '../procurement/reorder.js';
import type { ReorderLine, ReorderPassedOver, ReorderPoint } from '../procurement/reorder.js';
import { ITEM_QUESTION_IDS, ITEM_QUESTION_INPUTS, isItemQuestion, itemAnswerReads, itemQuestion } from './itemQuestions.js';
import type { ItemAnswerVerb, ItemQuestionId, ItemQuestionInput } from './itemQuestions.js';
import { ITEM_STATED } from './itemStatements.js';
import type {
  ArrivalFacts, BinFacts, BlockedFacts, CategoryFacts, CodeFacts, ConvertFacts, CostFacts, KeptFacts, MoveFacts, PackFacts, UnitPriceFacts, UnitStockFacts, FreeFacts, ItemStatement, LeadFacts, MarginFacts, OfferFacts, OrderFacts, OrderLineFact, PlaceFact, PriceFacts, SizeFacts, SizeValue, StatedFacts, WaitFacts, WhereFacts,
} from './itemStatements.js';

type Facts = Record<string, unknown>;
type Item = {
  id: string; name: string; sku: string | null; unit: string | null; currency: string | null; categoryId: string | null; status: string; archived: boolean; trackStock: boolean;
  isSold: boolean; isPurchased: boolean; costPriceMinor: number | null;
};
type Input = Partial<Record<ItemQuestionInput, unknown>>;

/** A refusal of an owning verb travels out as it is. */
class Refused extends Error {
  constructor(readonly result: Result) {
    super('refused');
  }
}
/** What a verb answers, or nothing where it refuses. */
function oneOrNone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (e) {
    if (e instanceof Refused) return undefined;
    throw e;
  }
}
const rowsOf = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);

// --- the reader ----------------------------------------------------------------------------------------------------

/** Each verb an answer may read, as its own engine function. `reorder_list` answers for one item, by the same judgement. */
const VERBS: Readonly<Record<ItemAnswerVerb, (ctx: WorkspaceContext, input: Facts) => Result>> = {
  get_item: (ctx, input) => getItem(ctx, { itemId: String(input.itemId) }),
  item_stock: itemStock,
  item_can_promise: itemCanPromise,
  item_site_list: (ctx, input) => itemSiteList(ctx, input),
  location_list: (ctx) => locationList(ctx),
  location_get: (ctx, input) => locationGet(ctx, input),
  warehouse_list: (ctx) => warehouseList(ctx),
  reorder_list: (ctx, input) => ok(itemReorder(ctx, String(input.itemId))),
  reorder_policy_list: (ctx, input) => reorderPolicyList(ctx, { itemId: String(input.itemId) }),
  get_contact: (ctx, input) => (typeof input.contactId === 'string' ? getContact(ctx, { contactId: input.contactId }) : err('not_found', { contactId: input.contactId })),
  supplier_price_list: (ctx, input) => supplierPriceList(ctx, input),
  price_resolve: (ctx, input) => chargedPriceAnswer(ctx, input as unknown as Parameters<typeof chargedPriceAnswer>[1]),
  price_explain: (ctx, input) => explainPrice(ctx, input as unknown as Parameters<typeof explainPrice>[1]),
  inventory_valuation_preview: (ctx, input) => inventoryValuationPreview(ctx, input),
  item_sales_summary: (ctx, input) => itemSalesSummary(ctx, input),
  list_items: (ctx, input) => listItems(ctx, input),
  item_categories_list: (ctx) => listItemCategories(ctx),
  item_unit_list: (ctx, input) => itemUnitList(ctx, { itemId: String(input.itemId), ...(typeof input.at === 'string' ? { at: input.at } : {}) }),
  item_unit_moves: (ctx, input) => itemUnitMoves(ctx, input),
};

/** What an answer is made with: the verbs of its question, two settings, and whether costs may be shown. No store, no context. */
interface Desk<V extends ItemAnswerVerb> {
  read: (verb: V, input?: Facts) => Facts;
  reservationOn: boolean;
  baseCurrency: string;
  today: string;
  costsVisible: boolean;
}
function deskFor<Q extends ItemQuestionId>(ctx: WorkspaceContext, question: Q, input: Input): Desk<ItemAnswerVerb<Q>> {
  const named = itemAnswerReads(question, input);
  return {
    read: (verb, more = {}) => {
      if (!named.includes(verb)) throw new Error(`item_answer: ${question} reads ${verb} without naming it`);
      const r = VERBS[verb](ctx, more);
      if (!r.ok) throw new Refused(r);
      return r as unknown as Facts;
    },
    reservationOn: getSetting<string>(ctx, RESERVATION_SETTING) !== 'off',
    baseCurrency: baseCurrencyOf(ctx),
    today: dayOfAct(ctx)(),
    costsVisible: ctx.capabilities.assert(ITEM_COSTS_CAPABILITY).ok,
  };
}

// --- stock ---------------------------------------------------------------------------------------------------------

interface Figure {
  key: string;
  qty: number;
  parts: Facts[];
}
type Stock = { asOf: string; figure: (key: string) => Figure; draftOrders: OnOrderPart[]; bookedAhead: LaterPart[] };
function stock(desk: Desk<'item_stock'>, item: Item): Stock {
  const r = desk.read('item_stock', { itemId: item.id });
  return { asOf: String(r.asOf), figure: (key) => rowsOf<Figure>(r.figures).find((f) => f.key === key) as Figure, draftOrders: rowsOf(r.draftOrders), bookedAhead: rowsOf(r.bookedAhead) };
}

function free(desk: Desk<'item_stock'>, item: Item): FreeFacts {
  const { asOf, figure } = stock(desk, item);
  const qty = (key: string): number => figure(key).qty;
  return {
    asOf,
    onHand: qty('on_hand'), blocked: qty('blocked'), usable: qty('usable'), reserved: qty('reserved'), free: qty('free'),
    onOrder: qty('on_order'), inInspection: qty('in_inspection'),
    reservationOn: desk.reservationOn,
  };
}

type Place = PlaceFact;
/** The names of places with their warehouse. A place without a warehouse is in no list: the stock names it where goods lie, else it is read by itself. */
function places(desk: Desk<'location_list' | 'location_get' | 'warehouse_list'>, from?: Stock): (locationId: unknown) => Place {
  type Row = { id: string; name: string; warehouseId: string | null };
  const houses = new Map(rowsOf<{ id: string; name: string }>(desk.read('warehouse_list').warehouses).map((w) => [w.id, w.name]));
  const here = from === undefined ? [] : from.figure('on_hand').parts.map((p) => ({ id: String(p.locationId), name: String(p.name), warehouseId: (p.warehouseId as string | null) ?? null }));
  const all = new Map([...here, ...rowsOf<Row>(desk.read('location_list').locations)].map((l) => [l.id, l]));
  return (locationId) => {
    const l = all.get(String(locationId)) ?? oneOrNone(() => desk.read('location_get', { locationId }).location as Row);
    return { locationId, name: l?.name ?? null, warehouse: (l?.warehouseId ? houses.get(l.warehouseId) : null) ?? null };
  };
}

function whereStock(desk: Desk<ItemAnswerVerb<'where_stock'>>, item: Item): WhereFacts {
  const now = stock(desk, item);
  const place = places(desk, now);
  const f = now.figure('on_hand');
  return { asOf: now.asOf, onHand: f.qty, places: (f.parts as unknown as PlacePart[]).map((p) => ({ ...place(p.locationId), onHand: p.onHand, blocked: p.blocked, usable: p.usable })) };
}

function whatBlocked(desk: Desk<ItemAnswerVerb<'what_blocked'>>, item: Item): BlockedFacts {
  const now = stock(desk, item);
  const place = places(desk, now);
  const f = now.figure('blocked');
  return { asOf: now.asOf, blocked: f.qty, parts: (f.parts as unknown as BlockedPart[]).map((p) => ({ number: p.number, reason: p.reason, qty: p.qty, ...place(p.locationId) })) };
}

function defaultBin(desk: Desk<ItemAnswerVerb<'default_bin'>>, item: Item): BinFacts {
  const r = desk.read('item_site_list', { itemId: item.id });
  if (r.siteRecords !== 'on') return { kept: false, bins: [] };
  const place = places(desk);
  return { kept: true, bins: rowsOf<{ defaultLocationId?: string | null }>(r.sites).flatMap((s) => (typeof s.defaultLocationId === 'string' ? [place(s.defaultLocationId)] : [])) };
}

function whoWaits(desk: Desk<ItemAnswerVerb<'who_waits'>>, item: Item): WaitFacts {
  const { asOf, figure } = stock(desk, item);
  // With the reservation off nothing is reserved, which is not the same as nobody waiting.
  if (!desk.reservationOn) return { asOf, kept: false, orders: [] };
  const f = figure('reserved');
  return { asOf, kept: true, reserved: f.qty, orders: (f.parts as unknown as ReservedPart[]).map((p) => ({ salesOrderId: p.salesOrderId, number: p.number, contactName: p.contactName, qty: p.qty, day: p.day, dayFrom: p.dayFrom })) };
}

function arrivals(desk: Desk<ItemAnswerVerb<'when_goods_arrive'>>, item: Item): ArrivalFacts {
  const { asOf, figure, draftOrders, bookedAhead } = stock(desk, item);
  const [ordered, inspection] = [figure('on_order'), figure('in_inspection')];
  return {
    asOf,
    onOrder: ordered.qty,
    orders: (ordered.parts as unknown as OnOrderPart[]).map((p) => ({ poId: p.poId, number: p.number, supplierName: p.supplierName, qty: p.qty, day: p.day, late: p.day !== null && p.day < asOf })),
    inInspection: inspection.qty,
    receipts: (inspection.parts as unknown as InspectionPart[]).map((p) => ({ grId: p.grId, number: p.number, qty: p.qty, receivedAt: p.receivedAt, lotBlocked: p.lotBlocked })),
    drafts: draftOrders.map((p) => ({ poId: p.poId, number: p.number, supplierName: p.supplierName, qty: p.qty, day: p.day })),
    bookedAhead: bookedAhead.map((b) => ({ day: b.day, qty: b.qty })),
  };
}

// --- people --------------------------------------------------------------------------------------------------------

/** The live contact an id stands for: one merged into another is the other. Nobody of this workspace is `not_found`. */
function contact(desk: Desk<'get_contact'>, contactId: unknown): { id: string; name: string; merged: boolean } {
  const r = desk.read('get_contact', { contactId });
  const { id, name } = r.contact as { id: string; name: string };
  return { id, name, merged: r.mergedFrom !== undefined };
}
function supplier(desk: Desk<'get_contact'>, id: string | null): { name: string | null; merged: boolean } {
  if (id === null) return { name: null, merged: false };
  return oneOrNone(() => contact(desk, id)) ?? { name: null, merged: false };
}

function canPromise(desk: Desk<ItemAnswerVerb<'can_promise'>>, item: Item, input: Input): Facts {
  // A customer merged into another one is the other one, here as in `customer_price`.
  const forWhom = input.contactId === undefined ? {} : { contactId: contact(desk, input.contactId).id };
  const r = desk.read('item_can_promise', { itemId: item.id, ...input, ...forWhom });
  const { on, qty, asked, answer, free: freeThen, freeWithoutInspection, inspectionCountedFrom, partQty, firstDay, alreadyReserved, notCounted } = r;
  return { on, qty, asked, answer, free: freeThen, freeWithoutInspection, inspectionCountedFrom, partQty, firstDay, alreadyReserved, notCounted };
}

// --- buying --------------------------------------------------------------------------------------------------------

/**
 * The need as the reorder list judges it: every point it looked at with its on hand and what is coming (drafts included, `incomingDraftQty`),
 * the warehouses it passed over, and its own reason where nothing is to be ordered. Its on hand counts what is booked for later days: said apart
 * here (`onHandQty` is today's, `bookedAheadQty` the rest), so one word is one number. It does not look at what is promised: `freeQty` stands beside it.
 */
function mustOrder(desk: Desk<ItemAnswerVerb<'must_order'>>, item: Item): OrderFacts {
  const { lines, points, reason, onHandQty, incomingQty, incomingDraftQty, incomingInspectionQty, dismissedUntil, ownWarehouses, passedOver, safetyOnTop } = desk.read('reorder_list', { itemId: item.id }) as unknown as {
    lines: ReorderLine[]; points: ReorderPoint[]; reason: OrderFacts['reason']; onHandQty: number; incomingQty: number; incomingDraftQty: number; incomingInspectionQty: number; dismissedUntil: string | null; ownWarehouses: string[]; passedOver: ReorderPassedOver[]; safetyOnTop: boolean;
  };
  const sites = new Map(rowsOf<{ warehouseId: string; stockType: string | null; purchaseBlock: string | null }>(desk.read('item_site_list', { itemId: item.id }).sites).map((s) => [s.warehouseId, s]));
  const live = new Map(rowsOf<{ id: string; active: boolean }>(desk.read('warehouse_list').warehouses).map((w) => [w.id, w.active]));
  const now = stock(desk, item);
  const place = places(desk, now);
  // A line or a point is one of a place, of a warehouse that plans by itself, of all the others beside such a warehouse, or of the item.
  type Of = Pick<ReorderPoint, 'locationId' | 'warehouseId' | 'warehouseName'>;
  const here = now.figure('on_hand').parts as unknown as PlacePart[];
  const today = ({ locationId, warehouseId }: Of): number =>
    here
      .filter((p) => (locationId !== null ? p.locationId === locationId : warehouseId !== null ? p.warehouseId === warehouseId : p.warehouseId === null || !ownWarehouses.includes(p.warehouseId)))
      .reduce((n, p) => n + p.onHand, 0);
  const at = ({ locationId, warehouseId, warehouseName }: Of): Place | null =>
    locationId !== null ? place(locationId)
    : warehouseId !== null ? { locationId: null, name: null, warehouse: warehouseName }
    : ownWarehouses.length > 0 ? { locationId: null, name: null, warehouse: null, rest: true }
    : null;
  const lineOf = (p: Of): OrderLineFact | null => {
    const l = lines.find((x) => x.locationId === p.locationId && x.warehouseId === p.warehouseId);
    return l === undefined
      ? null
      : {
          suggestedQty: l.suggestedQty, orderQty: l.orderQty, orderPurchaseQty: l.orderPurchaseQty, purchaseUnit: l.purchaseUnit, purchaseFactor: l.purchaseFactor,
          supplierContactId: l.supplierContactId, supplierName: supplier(desk, l.supplierContactId).name,
          ...(desk.costsVisible ? { unitPriceRappen: l.unitPriceRappen, lineValueRappen: l.lineValueRappen, currency: l.currency } : {}),
        };
  };
  /** Why the reorder list may not buy into the warehouse: what the warehouse and its values for this item say, else it has no place to buy into. */
  const closedBy = (p: ReorderPassedOver): OrderFacts['points'][number]['closedBy'] => {
    if (p.buysHere) return [];
    const site = sites.get(p.warehouseId);
    const why = [
      ...(live.get(p.warehouseId) === false ? (['archived'] as const) : []), ...(site?.stockType === 'not_kept' ? (['not_kept'] as const) : []), ...(site?.purchaseBlock === 'refuse' ? (['purchase_block'] as const) : []),
    ];
    return why.length > 0 ? why : ['no_place'];
  };
  const judged = [...points.map((p) => ({ ...p, closedBy: [], judged: true })), ...passedOver.map((p) => ({ ...p, closedBy: closedBy(p), locationId: null, maxQty: null, orderMultiple: null, judged: false }))];
  const outside = (() => {
    if (judged.length === 0 || judged.some((p) => p.locationId === null && p.warehouseId === null)) return null;
    const less = (whole: number, of: (p: (typeof judged)[number]) => number): number => judged.reduce((n, p) => n - of(p), whole);
    const left = { onHandQty: less(now.figure('on_hand').qty, today), bookedAheadQty: less(onHandQty - now.figure('on_hand').qty, (p) => p.onHandQty - today(p)), incomingQty: less(incomingQty, (p) => p.incomingQty) };
    return Object.values(left).some((n) => n !== 0) ? left : null;
  })();
  return {
    due: lines.length > 0,
    reason,
    dismissedUntil,
    costsVisible: desk.costsVisible,
    onHandQty: now.figure('on_hand').qty,
    bookedAheadQty: onHandQty - now.figure('on_hand').qty,
    bookedAheadBlockedQty: onHandQty - now.figure('on_hand').qty - now.bookedAhead.reduce((n, b) => n + b.qty, 0),
    safetyOnTop,
    outside,
    blockedQty: now.figure('blocked').qty,
    reservedQty: now.figure('reserved').qty,
    reservationOn: desk.reservationOn,
    freeQty: now.figure('free').qty,
    incomingQty,
    incomingDraftQty,
    // What is here and not yet accepted counts as coming in the reorder list, and as neither ordered nor on hand in the stock figures.
    incomingInspectionQty,
    inspectionBesideQty: now.figure('in_inspection').qty - incomingInspectionQty,
    points: judged.map((p) => ({
      place: at(p), onHandQty: today(p), bookedAheadQty: p.onHandQty - today(p), incomingQty: p.incomingQty, reorderPointQty: p.reorderPointQty, safetyStockQty: p.safetyStockQty, minOrderQty: p.minOrderQty,
      maxQty: p.maxQty, orderMultiple: p.orderMultiple, closedBy: p.closedBy, enough: p.judged && lineOf(p) === null, line: lineOf(p),
    })),
  };
}

interface Offer {
  supplierContactId: string; supplierName: string | null; priceRappen: number; currency: string; purchaseUnit: string | null; purchaseFactor: number | null; unitPriceMicro: number;
  leadTimeDays: number | null; rank: number | null; validTo: string | null;
  /** The main units the price starts at, where that is more than one. */
  fromQty: number | null;
}
/** Today's offers. A supplier merged into another one keeps its old prices, but nobody orders at them any more: the other one's own count. */
function offers(desk: Desk<'supplier_price_list' | 'get_contact'>, item: Item): { at: unknown; current: Offer[]; fromQuantity: Offer[] } {
  const r = desk.read('supplier_price_list', { itemId: item.id });
  const live = (rows: unknown): Offer[] =>
    rowsOf<Omit<Offer, 'supplierName'>>(rows).flatMap((o) => {
      const { name, merged } = supplier(desk, o.supplierContactId);
      return merged ? [] : [{ ...o, supplierName: name, fromQty: o.fromQty ?? null }];
    });
  return { at: r.at, current: live(r.current), fromQuantity: live(r.fromQuantity) };
}

/** No price in it: who may not see costs still learns how long the goods take. A warehouse's own lead time stands beside the suppliers'. */
function leadTime(desk: Desk<ItemAnswerVerb<'lead_time'>>, item: Item): LeadFacts {
  const { at, current, fromQuantity } = offers(desk, item);
  const ranked = [...current, ...fromQuantity].map(({ supplierContactId, supplierName, leadTimeDays, rank, fromQty }) => ({ supplierContactId, supplierName, leadTimeDays, rank, fromQty }));
  // The order of the read falls back to the price where no rank is kept: by name instead, so the order tells no price.
  ranked.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || (a.supplierName ?? '').localeCompare(b.supplierName ?? '', 'de-CH') || a.supplierContactId.localeCompare(b.supplierContactId) || (a.fromQty ?? 0) - (b.fromQty ?? 0));
  const houses = new Map(rowsOf<{ id: string; name: string; active: boolean }>(desk.read('warehouse_list').warehouses).filter((w) => w.active).map((w) => [w.id, w.name]));
  const own = rowsOf<{ warehouseId: string; leadTimeDays: number | null }>(desk.read('item_site_list', { itemId: item.id }).sites);
  return {
    asOf: at,
    suppliers: ranked,
    warehouses: own.flatMap((s) => (s.leadTimeDays === null || !houses.has(s.warehouseId) ? [] : [{ warehouseId: s.warehouseId, warehouse: houses.get(s.warehouseId) ?? null, leadTimeDays: s.leadTimeDays }])),
  };
}

const shown = (o: Offer) => ({
  supplierContactId: o.supplierContactId, supplierName: o.supplierName, priceRappen: o.priceRappen, currency: o.currency, purchaseUnit: o.purchaseUnit, purchaseFactor: o.purchaseFactor,
  unitPriceMicro: o.unitPriceMicro, leadTimeDays: o.leadTimeDays, validTo: o.validTo,
});
/** Today's price of one unit per supplier, and beside it the prices that start at a quantity. Prices in several currencies are not put into one order. */
function cheapest(desk: Desk<ItemAnswerVerb<'cheapest_supplier'>>, item: Item): OfferFacts {
  const { at, current, fromQuantity } = offers(desk, item);
  const comparable = new Set(current.map((o) => o.currency)).size <= 1;
  const least = Math.min(...current.map((o) => o.unitPriceMicro));
  const suppliers = [...current]
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.unitPriceMicro - b.unitPriceMicro || a.supplierContactId.localeCompare(b.supplierContactId))
    .map((o) => ({ ...shown(o), cheapest: comparable && o.unitPriceMicro === least }));
  return { asOf: at, comparable, suppliers, fromQuantity: fromQuantity.map((o) => ({ ...shown(o), fromQty: o.fromQty as number })) };
}

// --- selling and cost ----------------------------------------------------------------------------------------------

/** A draft at 0.00 has no price yet (the item page says the same); a list that states 0.00 does. */
const unpriced = (item: Item, r: Facts): boolean => r.priceMinor === 0 && r.source === 'base' && item.status === 'draft';

function salesPrice(desk: Desk<ItemAnswerVerb<'sales_price'>>, item: Item): PriceFacts {
  const r = desk.read('price_resolve', { itemId: item.id });
  if (unpriced(item, r)) return { kept: false };
  return { kept: true, priceMinor: Number(r.priceMinor), currency: String(r.currency), source: String(r.source) };
}

function customerPrice(desk: Desk<ItemAnswerVerb<'customer_price'>>, item: Item, { contactId, quantityMilli, unit, on }: Input): Facts {
  if (quantityMilli !== undefined && !(Number.isSafeInteger(quantityMilli) && (quantityMilli as number) > 0)) throw new Refused(err('invalid_input', { field: 'quantityMilli', reason: 'a whole number above 0' }));
  if (on !== undefined && (typeof on !== 'string' || !isCalendarDay(on))) throw new Refused(err('invalid_input', { field: 'on', reason: 'a day, YYYY-MM-DD' }));
  const who = contact(desk, contactId);
  const r = desk.read('price_resolve', { itemId: item.id, contactId: who.id, at: on ?? null, unit: unit ?? null, quantityMilli: quantityMilli ?? null });
  const asked = { contactId: who.id, contactName: who.name, unit: unit ?? item.unit, quantityMilli: quantityMilli ?? null, on: on ?? null };
  if (unpriced(item, r)) return { kept: false, ...asked };
  return { kept: true, ...asked, priceMinor: r.priceMinor, currency: r.currency, source: r.source };
}

/**
 * The valuation of TODAY word for word, its reason included: the method in force and the bookings up to today, as the stock figures have it. The
 * cost typed at the item is in the company's currency, whatever the item is sold in (US-D00.49).
 */
function unitCost(desk: Desk<ItemAnswerVerb<'unit_cost'>>, item: Item): CostFacts {
  const typed = item.costPriceMinor === null ? null : { unitCostMinor: item.costPriceMinor, currency: desk.baseCurrency };
  if (!item.trackStock) return { valued: null, typed };
  const { asOf } = stock(desk, item);
  const v = rowsOf<Omit<NonNullable<CostFacts['valued']>, 'currency' | 'asOf'>>(desk.read('inventory_valuation_preview', { itemIds: [item.id], asOf }).items)[0];
  if (v === undefined) return { valued: null, typed };
  const { unitCostMinor, totalValueMinor, qtyOnHand, uncostedQty, reason } = v;
  return { valued: { asOf, unitCostMinor, totalValueMinor, qtyOnHand, uncostedQty, reason, currency: desk.baseCurrency }, typed };
}

function salesMargin(desk: Desk<ItemAnswerVerb<'sales_margin'>>, item: Item, input: Input): MarginFacts {
  const r = desk.read('item_sales_summary', { itemId: item.id, ...input });
  const one = rowsOf<Pick<MarginFacts, 'byCurrency'>>(r.items)[0];
  return { period: r.period as MarginFacts['period'], sold: one !== undefined, byCurrency: one?.byCurrency ?? [] };
}

const SAME_CATEGORY_MAX = 20;
function sameCategory(desk: Desk<ItemAnswerVerb<'same_category'>>, item: Item): CategoryFacts {
  if (item.categoryId === null) return { kept: false, items: [], more: 0 };
  const category = rowsOf<{ id: string; name: string }>(desk.read('item_categories_list').categories).find((c) => c.id === item.categoryId);
  const others = rowsOf<Item>(desk.read('list_items', { categoryId: item.categoryId }).items).filter((i) => i.id !== item.id);
  return { kept: true, category: category?.name ?? null, items: others.slice(0, SAME_CATEGORY_MAX).map((i) => ({ itemId: i.id, name: i.name, sku: i.sku })), more: Math.max(0, others.length - SAME_CATEGORY_MAX) };
}

/** The unit list word for word, but for the sizes that are over: they answer no question about today or later. */
function unitSizes(desk: Desk<ItemAnswerVerb<'unit_sizes'>>, item: Item): SizeFacts {
  const r = desk.read('item_unit_list', { itemId: item.id });
  if (r.enabled !== true || typeof r.stockUnit !== 'string') return { main: null, units: [] };
  type Row = SizeValue & { unit: string; changes?: (SizeValue & { validFrom: string })[] };
  const units = rowsOf<Row>(r.units).map(({ unit, num, den, changes = [] }) => ({
    unit,
    size: { num, den },
    since: changes.findLast((c) => c.validFrom <= desk.today)?.validFrom ?? null,
    planned: changes.filter((c) => c.validFrom > desk.today).map((c) => ({ from: c.validFrom, size: { num: c.num, den: c.den } })),
  }));
  return { main: r.stockUnit, units: units.sort((a, b) => a.size.num * b.size.den - b.size.num * a.size.den || a.unit.localeCompare(b.unit)) };
}

// --- the units, asked with a unit, a quantity and a day ------------------------------------------------------------

type UnitRow = SizeValue & { unit: string; gtin: string | null };
const wrong = (field: ItemQuestionInput, reason: string): never => {
  throw new Refused(err('invalid_input', { field, reason }));
};
const dayAsked = (desk: { today: string }, on: unknown): string => {
  if (on === undefined) return desk.today;
  return typeof on === 'string' && isCalendarDay(on) ? on : wrong('on', 'a day, YYYY-MM-DD');
};
/** The units of the item on a day, the smallest first, and its main unit. Refused where the company counts in one unit alone. */
function unitsOnDay(desk: Desk<'item_unit_list'>, item: Item, day: string): { main: string; units: UnitRow[] } {
  const r = desk.read('item_unit_list', { itemId: item.id, at: day });
  if (r.enabled !== true || typeof r.stockUnit !== 'string') throw new Refused(err('setting_off', { setting: 'items.units', reason: 'items.units is off: the item has one unit' }));
  const units = rowsOf<UnitRow>(r.units).map(({ unit, num, den, gtin }) => ({ unit, num, den, gtin }));
  return { main: r.stockUnit, units: units.sort((a, b) => a.num * b.den - b.num * a.den || a.unit.localeCompare(b.unit)) };
}
/** The unit asked for: one of the item's, or its main unit (null). */
function unitAsked(field: 'unit' | 'toUnit', value: unknown, { main, units }: { main: string; units: UnitRow[] }): UnitRow | null {
  if (value === main) return null;
  return units.find((u) => u.unit === value) ?? wrong(field, 'a unit of this item, or its main unit');
}
const gcd = (a: number, b: number): number => (b === 0 ? Math.abs(a) : gcd(b, a % b));
const reduced = (num: number, den: number): SizeValue => {
  const g = gcd(num, den) || 1;
  return { num: num / g, den: den / g };
};
/** A billion units: above it a product with a size could leave the whole numbers a figure is exact in. */
const MOST_MILLI = 1_000_000_000_000;
const milli = (value: unknown, else_: number): number => {
  if (value === undefined) return else_;
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= MOST_MILLI ? (value as number) : wrong('quantityMilli', 'a whole number above 0, at most 1000000000000');
};
/** A product that is still exact, or the question is refused: never a figure that is nearly right. */
const exact = (n: number): number => (Number.isSafeInteger(n) ? n : wrong('quantityMilli', 'too large for this unit'));

function unitConvert(desk: Desk<ItemAnswerVerb<'unit_convert'>>, item: Item, { unit, toUnit, quantityMilli, on }: Input): ConvertFacts {
  const day = dayAsked(desk, on);
  const known = unitsOnDay(desk, item, day);
  const [from, to] = [unit === undefined ? null : unitAsked('unit', unit, known), toUnit === undefined ? null : unitAsked('toUnit', toUnit, known)];
  const asked = milli(quantityMilli, 1000);
  const count = reduced(asked, 1000);
  const [f, t] = [from ?? { num: 1, den: 1 }, to ?? { num: 1, den: 1 }];
  const total = reduced(exact(count.num * f.num), exact(count.den * f.den));
  // Whole ones of the other unit, and what is left over in main units.
  const whole = Math.floor((total.num * t.den) / (total.den * t.num));
  const rest = reduced(exact(exact(total.num * t.den) - exact(whole * t.num * total.den)), exact(total.den * t.den));
  return { main: known.main, on: day, count: asked / 1000, unit: from?.unit ?? null, to: to?.unit ?? null, total, whole, rest };
}

function unitCodes(desk: Desk<ItemAnswerVerb<'unit_codes'>>, item: Item, { unit }: Input): CodeFacts {
  const known = unitsOnDay(desk, item, desk.today);
  const one = unit === undefined ? null : (unitAsked('unit', unit, known) ?? wrong('unit', 'a further unit of this item: the main unit has no bar code here'));
  return { units: (one === null ? known.units : [one]).map(({ unit: name, gtin }) => ({ unit: name, gtin })) };
}

function unitStock(desk: Desk<ItemAnswerVerb<'unit_stock'>>, item: Item, { unit }: Input): UnitStockFacts {
  const { asOf, figure } = stock(desk, item);
  const known = unitsOnDay(desk, item, desk.today);
  const one = unit === undefined ? null : unitAsked('unit', unit, known);
  const onHand = figure('on_hand').qty;
  // In thousandths, so the rest is a fraction of the main unit and never a rounded one.
  const thousandths = Math.round(onHand * 1000);
  const counted = (unit === undefined ? known.units : one === null ? [] : [one]).map((u) => {
    const whole = thousandths <= 0 ? 0 : Math.floor(exact(thousandths * u.den) / exact(1000 * u.num));
    return { unit: u.unit, whole, rest: reduced(exact(exact(thousandths * u.den) - exact(whole * u.num * 1000)), exact(1000 * u.den)) };
  });
  return { asOf, onHand, units: counted };
}

/** The pack of each supplier on a day, without its price: who may not see costs still learns how the goods come. */
function unitPacks(desk: Desk<ItemAnswerVerb<'unit_packs'>>, item: Item, { unit, on }: Input): PackFacts {
  const day = dayAsked(desk, on);
  const known = unitsOnDay(desk, item, day);
  // A pack is named as the supplier's price names it: it need not be a unit of the item.
  if (unit !== undefined && (typeof unit !== 'string' || unit === '')) wrong('unit', 'the name of a pack, or the main unit');
  const r = desk.read('supplier_price_list', { itemId: item.id, at: day });
  const seen = new Set<string>();
  const suppliers = [...rowsOf<{ supplierContactId: string; purchaseUnit: string | null; purchaseFactor: number | null }>(r.current), ...rowsOf<{ supplierContactId: string; purchaseUnit: string | null; purchaseFactor: number | null }>(r.fromQuantity)].flatMap((o) => {
    const { name, merged } = supplier(desk, o.supplierContactId);
    const pack = o.purchaseUnit === null || o.purchaseUnit === '' || o.purchaseFactor === null ? null : o.purchaseUnit;
    const key = JSON.stringify([o.supplierContactId, pack, pack === null ? null : o.purchaseFactor]);
    if (merged || seen.has(key) || (unit !== undefined && pack !== (unit === known.main ? null : unit))) return [];
    seen.add(key);
    return [{ supplier: name, unit: pack, factor: pack === null ? null : o.purchaseFactor }];
  });
  return { on: day, suppliers };
}

/** What a line without a customer is charged in a unit on a day; a line the price refuses there is said, never answered as 0. */
function unitPrice(desk: Desk<ItemAnswerVerb<'unit_price'>>, item: Item, { unit, quantityMilli, on }: Input): UnitPriceFacts {
  const day = dayAsked(desk, on);
  const known = unitsOnDay(desk, item, day);
  const one = unit === undefined ? null : unitAsked('unit', unit, known);
  const asked = milli(quantityMilli, 1000);
  if (asked % 1000 !== 0) wrong('quantityMilli', 'whole units: a multiple of 1000');
  const head = { kept: true as const, on: day, main: known.main, unit: one?.unit ?? null, factor: one === null ? null : { num: one.num, den: one.den }, count: asked / 1000 };
  /** A price stated per another unit, with the pack that lies between: that unit's, or the one asked for where the price is per main unit. */
  const stated = (minor: unknown, currency: unknown, per: unknown): NonNullable<Extract<UnitPriceFacts, { kept: true }>['stated']> | null => {
    const its = known.units.find((u) => u.unit === per);
    const pack = its ?? (per === null || per === known.main ? one : null);
    return pack === null || typeof minor !== 'number' ? null : { minor, currency: String(currency), unit: its?.unit ?? null, pack: pack.unit, size: { num: pack.num, den: pack.den } };
  };
  const question = { itemId: item.id, at: day, unit: one?.unit ?? null, quantityMilli: asked };
  let r: Facts;
  try {
    r = desk.read('price_resolve', question);
  } catch (e) {
    // Only the one refusal that is the answer: no whole smallest coin in this unit. Every other one travels out as it is.
    if (e instanceof Refused && !e.result.ok && e.result.error === 'unit_conversion_inexact') {
      const no = e.result as unknown as Facts;
      return { ...head, priceMinor: null, currency: null, stated: no.itemId === item.id ? stated(no.priceMinor, no.currency, no.fromUnit) : null };
    }
    throw e;
  }
  if (unpriced(item, r)) return { kept: false };
  exact(Number(r.priceMinor) * head.count);
  // The last step, where it put a price stated in another unit into the one asked for.
  const [last, before] = rowsOf<PriceStep>(desk.read('price_explain', question).steps).reverse();
  return { ...head, priceMinor: Number(r.priceMinor), currency: String(r.currency), stated: last?.kind === 'unit' && last.afterMinor === r.priceMinor && before !== undefined ? stated(last.beforeMinor, r.currency, before.perUnit) : null };
}

/** Every planned day, or the one asked for: the answers of the owner of the figures (`item_unit_moves`), handed on as they are. */
function unitMoves(desk: Desk<ItemAnswerVerb<'unit_moves'>>, item: Item, { on }: Input): MoveFacts {
  const first = desk.read('item_unit_moves', { itemId: item.id, ...(on === undefined ? {} : { day: dayAsked(desk, on) }) }) as unknown as ItemUnitMovesAnswer;
  const further = on === undefined ? first.days.filter((day) => day !== first.day) : [];
  return { answers: [first, ...further.map((day) => desk.read('item_unit_moves', { itemId: item.id, day }) as unknown as ItemUnitMovesAnswer)] };
}

const RECORDS = ['orders', 'series'];
/** The lines of open records written in a further unit: the verb is asked for them alone, by unit and kind, and its answer is handed on. */
function unitKept(desk: Desk<ItemAnswerVerb<'unit_kept'>>, item: Item, { unit, records }: Input): KeptFacts {
  if (records !== undefined && !RECORDS.includes(records as string)) wrong('records', 'orders or series');
  if (unit !== undefined && (typeof unit !== 'string' || unit === '')) wrong('unit', 'a unit of this item');
  const answer = desk.read('item_unit_moves', { itemId: item.id, written: 'all', ...(unit === undefined ? {} : { writtenUnit: unit }), ...(records === undefined ? {} : { writtenKind: records }) });
  return { answer: answer as unknown as ItemUnitMovesAnswer };
}

const ANSWERS: { readonly [Q in ItemQuestionId]: (desk: Desk<ItemAnswerVerb<Q>>, item: Item, input: Input) => Q extends keyof StatedFacts ? StatedFacts[Q] : Facts } = {
  why_free_negative: free,
  how_much_free: free,
  where_stock: whereStock,
  what_blocked: whatBlocked,
  default_bin: defaultBin,
  who_waits: whoWaits,
  when_goods_arrive: arrivals,
  can_promise: canPromise,
  must_order: mustOrder,
  lead_time: leadTime,
  cheapest_supplier: cheapest,
  sales_price: salesPrice,
  customer_price: customerPrice,
  unit_cost: unitCost,
  sales_margin: salesMargin,
  same_category: sameCategory,
  unit_sizes: unitSizes,
  unit_convert: unitConvert,
  unit_codes: unitCodes,
  unit_stock: unitStock,
  unit_packs: unitPacks,
  unit_price: unitPrice,
  unit_moves: unitMoves,
  unit_kept: unitKept,
};
/** One question, answered at its own desk. */
function answered<Q extends ItemQuestionId>(ctx: WorkspaceContext, question: Q, itemId: string, input: Input): { item: Item; answer: () => { answer: Facts; statements?: ItemStatement[] } } {
  const desk = deskFor(ctx, question, input);
  const item = desk.read('get_item' as ItemAnswerVerb<Q>, { itemId }).item as Item;
  return {
    item,
    answer: () => {
      const answer = (ANSWERS[question] as unknown as (d: Desk<ItemAnswerVerb<Q>>, i: Item, more: Input) => Facts)(desk, item, input);
      const stated = (ITEM_STATED as Partial<Record<string, (facts: never) => ItemStatement[]>>)[question];
      return stated === undefined ? { answer } : { answer, statements: stated(answer as never) };
    },
  };
}

// --- the verbs -----------------------------------------------------------------------------------------------------

/** The first door of a question that is closed for this person: a right, or a verb their role is blocked from. */
function refusedFor(ctx: WorkspaceContext, question: ItemQuestionId, input: Input): Result | null {
  for (const c of requiredCapabilitiesFor('item_answer', { question })) {
    const capable = ctx.capabilities.assert(c);
    if (!capable.ok) return capable;
  }
  for (const verb of itemAnswerReads(question, input)) {
    const blocked = actionBlockRefusal(ctx, ctx.actor, verb);
    if (blocked !== null) return blocked;
  }
  return null;
}
/** All of them: the rights this person lacks and the verbs their role is blocked from. */
export const questionClosedBy = (ctx: WorkspaceContext, question: ItemQuestionId): string[] => [
  ...requiredCapabilitiesFor('item_answer', { question }).filter((c) => !ctx.capabilities.assert(c).ok),
  ...['item_answer', ...itemAnswerReads(question, {})].filter((verb) => actionBlockRefusal(ctx, ctx.actor, verb) !== null),
];

/** Units are on and the item is counted in one: with its main unit alone it can be asked what that is, what one costs and who delivers it. */
const counted = (ctx: WorkspaceContext, item: Item): boolean => unitsOn(ctx) && typeof item.unit === 'string' && item.unit !== '';
/** Whether the question means anything for this item today. Not a right: a closed question still stands in the list. */
function fits(ctx: WorkspaceContext, item: Item, question: ItemQuestionId, freeNow: number | null): boolean {
  if (itemQuestion(question).stock === true && !item.trackStock) return false;
  switch (question) {
    case 'why_free_negative':
      return freeNow !== null && freeNow < 0;
    case 'default_bin':
      return getSetting<string>(ctx, 'items.site_records') === 'on';
    case 'who_waits':
      return getSetting<string>(ctx, RESERVATION_SETTING) !== 'off';
    case 'must_order':
    case 'lead_time':
    case 'cheapest_supplier':
      return item.isPurchased && !item.archived;
    case 'can_promise':
    case 'sales_price':
    case 'customer_price':
      return item.isSold && !item.archived;
    case 'same_category':
      return item.categoryId !== null;
    case 'unit_packs':
      return item.isPurchased && !item.archived && counted(ctx, item);
    case 'unit_price':
      return item.isSold && !item.archived && counted(ctx, item);
    case 'unit_sizes':
    case 'unit_convert':
    case 'unit_codes':
    case 'unit_stock':
    case 'unit_moves':
    case 'unit_kept':
      return counted(ctx, item);
    default:
      return true;
  }
}

const refusing = (run: () => Result): Result => {
  try {
    return run();
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
};

/** `item_questions`: what can be asked about this item, and what is closed for the person asking. */
export function itemQuestions(ctx: WorkspaceContext, input: { itemId?: unknown } = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const blocked = actionBlockRefusal(ctx, ctx.actor, 'get_item');
  if (blocked !== null) return blocked;
  const { itemId } = input;
  if (typeof itemId !== 'string' || itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  return refusing(() => {
    const why = answered(ctx, 'why_free_negative', itemId, {});
    const { item } = why;
    // Whether free is below zero is a stock figure too: who may not read it is not told by the list either.
    const freeNow = item.trackStock && refusedFor(ctx, 'why_free_negative', {}) === null ? Number(why.answer().answer.free) : null;
    const questions = ITEM_QUESTION_IDS.filter((id) => fits(ctx, item, id, freeNow)).map((id) => {
      const { needs = [], takes = [] } = itemQuestion(id);
      return { question: id, needs, takes, closedBy: questionClosedBy(ctx, id) };
    });
    return ok({ itemId: item.id, questions });
  });
}

/** `item_answer`: one question of the closed list, answered with the facts of the verbs that own them. */
export function itemAnswer(ctx: WorkspaceContext, input: { itemId?: unknown; question?: unknown } & Input = {}): Result {
  const { question, itemId } = input;
  if (!isItemQuestion(question)) {
    const capable = ctx.capabilities.assert('read_master_data');
    return capable.ok ? err('unknown_question', { question, allowed: ITEM_QUESTION_IDS }) : capable;
  }
  const def = itemQuestion(question);
  const asked: Input = {};
  let wrong: Result | null = null;
  for (const field of ITEM_QUESTION_INPUTS) {
    const value = input[field];
    if (value === undefined || value === null || value === '') {
      if (def.needs?.includes(field) === true) wrong ??= err('invalid_input', { field, reason: 'this question needs it' });
      // An empty text names nothing: answered as if it were not sent, the caller would read the answer to another question.
      else if (value === '' && def.takes?.includes(field) === true) wrong ??= err('invalid_input', { field, reason: 'leave it out, or give a value' });
    } else if (def.needs?.includes(field) === true || def.takes?.includes(field) === true) asked[field] = value;
    else wrong ??= err('invalid_input', { field, reason: 'this question does not take it' });
  }
  const closed = refusedFor(ctx, question, asked);
  if (closed !== null) return closed;
  if (wrong !== null) return wrong;
  if (typeof itemId !== 'string' || itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  return refusing(() => {
    const { item, answer } = answered(ctx, question, itemId, asked);
    if (def.stock === true && !item.trackStock) return err('item_not_stockable', { itemId: item.id });
    return ok({ itemId: item.id, itemName: item.name, unit: item.unit, question, sources: itemAnswerReads(question, asked), ...answer() });
  });
}
