/**
 * D00 US-D00.80 (P7, figures only since 24.12.2026): THE ROWS OF AN ANSWER, as a closed list. A statement is one row: a figure of the verb that owns
 * it, typed, or a part of one. The Studio gives each key a label and a value, an agent reads `when`. No row is a verdict and none is a sentence.
 *
 * TWO RULES (`docs/planning/lane-rulings/item-page/p7-absence-paper.md`; sentences failed their critic on them again and again):
 *  - WHOLE. Every figure and every part the owner's verb gives for the question has its row, a 0 included. Nothing is chosen here, and what is
 *    judged apart (a warehouse that may not buy) is named with it.
 *  - THE OWNER'S WORD. A key stands for one figure of one owner, and its label is the one the page shows for that figure.
 *
 * An answer without any row is `nothing_found`, which speaks of the search and not of the book. A value the valuation gives a reason against is
 * `value_unknown`, never a figure of 0.
 *
 * A LEAF: pure functions over the facts of `./itemAnswer.ts`, no store. `test/agent/item-statements.test.mjs` works each row out again from the
 * verbs that own it, over many invented books.
 */
import { movesInRows } from '../sales/itemUnitMovesRows.js';
import type { ChargedValue, PayerValue, RangeValue } from '../sales/itemUnitMovesRows.js';
import type { ItemUnitMovesAnswer } from '../sales/itemUnitMoves.js';


// --- the facts -----------------------------------------------------------------------------------------------------

export interface PlaceFact {
  locationId: unknown;
  name: string | null;
  warehouse: string | null;
  /** Every place but the warehouses that plan the item by themselves (US-D00.45). */
  rest?: true;
}
export type BlockReason = 'held' | 'expired' | 'scrapped' | 'archived' | 'day_unreadable';
export type ReorderReason = 'archived' | 'per_order' | 'no_point' | 'enough';

export interface FreeFacts {
  asOf: string; onHand: number; blocked: number; usable: number; reserved: number; free: number; onOrder: number; inInspection: number; reservationOn: boolean;
}
export interface WhereFacts {
  asOf: string; onHand: number; places: (PlaceFact & { onHand: number; blocked: number; usable: number })[];
}
export interface BlockedFacts {
  asOf: string; blocked: number; parts: (PlaceFact & { number: string; reason: BlockReason; qty: number })[];
}
export interface BinFacts {
  kept: boolean; bins: PlaceFact[];
}
export interface WaitFacts {
  asOf: string; kept: boolean; reserved?: number;
  orders: { salesOrderId: string; number: string; contactName: string | null; qty: number; day: string; dayFrom: 'line_promised' | 'line' | 'order_expected' | 'order_supply' | 'order_date' }[];
}
export interface ArrivalFacts {
  asOf: string; onOrder: number; inInspection: number;
  orders: { poId: string; number: string; supplierName: string | null; qty: number; day: string | null; late: boolean }[];
  receipts: { grId: string; number: string; qty: number; receivedAt: string; lotBlocked: boolean }[];
  /** Orders that are not sent yet: in no figure. */
  drafts: { poId: string; number: string; supplierName: string | null; qty: number; day: string | null }[];
  /** Booked with a day after today, in or out. */
  bookedAhead: { day: string; qty: number }[];
}
export interface OrderFacts {
  due: boolean; reason: ReorderReason | null; dismissedUntil: string | null; costsVisible: boolean;
  /** The item over all places: today's stock down to what is free (`item_stock`), what the reorder list counts as coming, and how much of that is a draft or in inspection. */
  onHandQty: number; bookedAheadQty: number; blockedQty: number; reservedQty: number; reservationOn: boolean; freeQty: number; incomingQty: number; incomingDraftQty: number; incomingInspectionQty: number;
  /** In inspection, but in no order that is still open for it: more came than was ordered, or the order was closed or called off. */
  inspectionBesideQty: number;
  /** Of what is booked for later: lots nobody may use, which the stock figures leave out and the reorder list counts. */
  bookedAheadBlockedQty: number;
  /** Whether a safety stock counts on top of the reorder point, or is in it. */
  safetyOnTop: boolean;
  /** What lies outside every point; null where nothing does, or a point speaks of all others. */
  outside: { onHandQty: number; bookedAheadQty: number; incomingQty: number } | null;
  /** Everything the reorder list judged, or passed over: a place, a warehouse, all others, or the item (`place: null`). */
  points: {
    place: PlaceFact | null; onHandQty: number; bookedAheadQty: number; incomingQty: number; reorderPointQty: number; safetyStockQty: number | null; minOrderQty: number | null; maxQty: number | null; orderMultiple: number | null;
    /** Why nothing may be bought into the warehouse; empty where it may. */
    closedBy: ('purchase_block' | 'not_kept' | 'archived' | 'no_place')[];
    /** The list judged it and found enough: the need is 0. Not said of a warehouse it passes over. */
    enough: boolean;
    line: OrderLineFact | null;
  }[];
}
export interface OrderLineFact {
  suggestedQty: number; orderQty: number; orderPurchaseQty: number | null; purchaseUnit: string | null; purchaseFactor: number | null;
  supplierContactId: string | null; supplierName: string | null; unitPriceRappen?: number | null; lineValueRappen?: number | null; currency?: string | null;
}
export interface LeadFacts {
  asOf: unknown;
  /** The price of one unit, and those that start at a quantity (`fromQty`). */
  suppliers: { supplierContactId: string; supplierName: string | null; leadTimeDays: number | null; rank: number | null; fromQty: number | null }[];
  /** A warehouse's own lead time goes before the supplier's on an order into it. */
  warehouses: { warehouseId: string; warehouse: string | null; leadTimeDays: number }[];
}
export interface OfferFacts {
  asOf: unknown; comparable: boolean;
  /** The price of one main unit per supplier. */
  suppliers: (OfferFact & { cheapest: boolean })[];
  /** The prices that start at more than one main unit. */
  fromQuantity: (OfferFact & { fromQty: number })[];
}
export interface OfferFact {
  supplierContactId: string; supplierName: string | null; priceRappen: number; currency: string; purchaseUnit: string | null; purchaseFactor: number | null; unitPriceMicro: number; leadTimeDays: number | null; validTo: string | null;
}
export type PriceFacts = { kept: false } | { kept: true; priceMinor: number; currency: string; source: string };
export interface CostFacts {
  /** Valued at `asOf`, today; null for an item that keeps no stock. */
  valued: { asOf: string; unitCostMinor: number | null; totalValueMinor: number; qtyOnHand: number; uncostedQty: number; reason: string | null; currency: string } | null;
  typed: { unitCostMinor: number; currency: string } | null;
}
export interface MarginFacts {
  period: { from: string | null; to: string }; sold: boolean;
  byCurrency: { currency: string; netMinor: number; costedNetMinor: number; costMinor: number | null; marginMinor: number | null; marginBp: number | null; uncostedLines: number }[];
}
/** The further units of the item, the smallest first: what each holds today, since when where a day began it, and every size still to come. */
export interface SizeFacts {
  /** The main unit; null where the item has none, or the company counts in one unit alone. */
  main: string | null;
  units: { unit: string; size: SizeValue; since: string | null; planned: { from: string; size: SizeValue }[] }[];
}
/** So much of the main unit, as a fraction: a third is 1/3, never 0.333. */
export interface SizeValue { num: number; den: number }
/** So many of one unit, counted in another one (null: the main unit) on a day: whole ones, and what is left in main units. */
export interface ConvertFacts {
  main: string; on: string; count: number; unit: string | null; to: string | null;
  /** All of it in main units. */
  total: SizeValue;
  whole: number; rest: SizeValue;
}
export interface CodeFacts { units: { unit: string; gtin: string | null }[] }
export interface UnitStockFacts { asOf: string; onHand: number; units: { unit: string; whole: number; rest: SizeValue }[] }
export interface PackFacts { on: string; suppliers: { supplier: string | null; unit: string | null; factor: number | null }[] }
export type UnitPriceFacts = { kept: false } | {
  kept: true; on: string; main: string; unit: string | null; factor: SizeValue | null; count: number; currency: string | null;
  /** Null: a line in this unit is refused on that day, for one because the price is no whole Rappen in it. */
  priceMinor: number | null;
  /** The price it is worked out from, where that is stated in another unit, and the pack between the two; null: stated in the unit asked. */
  stated: { minor: number; currency: string; unit: string | null; pack: string; size: SizeValue } | null;
};
/** The answers of `item_unit_moves`, one per day asked, as the verb gave them: `movesInRows` is their one reading. */
export interface MoveFacts { answers: readonly ItemUnitMovesAnswer[] }
/** The answer of `item_unit_moves` asked for every written line. */
export interface KeptFacts { answer: ItemUnitMovesAnswer }
export interface CategoryFacts {
  kept: boolean; category?: string | null; items: { itemId: string; name: string; sku: string | null }[]; more: number;
}

// --- the list ------------------------------------------------------------------------------------------------------

/** The kinds of the values. A quantity is whole main units of the item; `signed` keeps its plus; `share` is in hundredths of a percent. */
export interface ValueOf {
  qty: number;
  signed: number;
  number: number;
  days: number;
  share: number;
  day: string;
  /** The empty text stands for a name the book does not hold. */
  text: string;
  why: BlockReason;
  /** A place, a whole warehouse (no name), or with `rest` every place not in one of the warehouses named beside it. */
  place: { name: string | null; warehouse: string | null; rest?: true };
  money: { minor: number; currency: string };
  /** Per `unit`, or per main unit where it is null; `factor` is how many main units it holds. */
  price: { minor: number; currency: string; unit: string | null; factor: number | null };
  period: { from: string | null; to: string };
  /** A unit by its code or its name. */
  unit: string;
  size: SizeValue;
  id: string;
  /** Whose price it is: the item's own for everybody (`item`), its price for returned goods (`credit`), or a price list by its name (`list` for the item, `group` for its price group, named in `group`); `segments`: for customers in these segments together. */
  payer: PayerValue;
  /** The quantities a figure holds for, in `unit` (null: the main unit), which is the unit a line is written in and for a figure that was worked out another one than the row's: from `from` on (0: from the first), and below `below` where it ends. */
  range: RangeValue;
  /** One side of a price, as its verb says it: the money in its own currency, or `minor` null and the code of the refusal in `refused`; whose price it is (null: the refusal does not say) and the name of its list; `step`: a line takes only multiples of so many of its unit; `kit`: a set priced by its parts; `stated`: the price as it is written and its unit. */
  charged: ChargedValue;
  /** Yes or no. */
  flag: boolean;
  /** A word of a closed list of its verb (the kind of a record, the type of a document, a rhythm); the empty text where the record has none. */
  code: string;
  /** The day of a record, or null where it has none. */
  dayOrNone: string | null;
  /** The day a change begins on, or null where the answer has no day. */
  startDay: string | null;
  /** The unit a figure was worked out from; the empty text where it is charged as it stands. */
  workedOut: string;
  /** A unit by its code or name, or null for the main unit of the item. */
  unitOrMain: string | null;
}
type Kind = keyof ValueOf;
interface Def {
  /** What the row is, for whoever has no label for it. */
  readonly when: string;
  readonly values: Readonly<Record<string, Kind>>;
  /** It is no figure: the rows up to the next heading belong to it. */
  readonly heading?: true;
}

export const ITEM_STATEMENTS = {
  nothing_found: { when: 'the verbs of the question gave no figure; it does not mean that there is none', values: {} },
  // item_stock: its figures, each under its own key, and their parts.
  on_hand: { when: 'stock today, all places', values: { qty: 'qty' } },
  blocked: { when: 'of the stock today: blocked', values: { qty: 'qty' } },
  usable: { when: 'stock less blocked', values: { qty: 'qty' } },
  reserved: { when: 'held by customer orders', values: { qty: 'qty' } },
  reservation_off: { when: 'customer orders reserve nothing here (stock.reservation is off)', values: {} },
  free: { when: 'usable less reserved; below zero more is promised than is there', values: { qty: 'qty' } },
  on_order: { when: 'on sent orders to suppliers, not in yet', values: { qty: 'qty' } },
  in_inspection: { when: 'arrived and waiting for inspection, in no other figure', values: { qty: 'qty' } },
  place_stock: { when: 'stock today at the place', values: { place: 'place', qty: 'qty' } },
  place_blocked: { when: 'of the stock at the place: blocked', values: { place: 'place', qty: 'qty' } },
  blocked_part: { when: 'blocked at the place for this reason', values: { place: 'place', why: 'why', qty: 'qty' } },
  blocked_lot: { when: 'of this lot or serial blocked at the place for this reason', values: { number: 'text', place: 'place', why: 'why', qty: 'qty' } },
  waits_until: { when: 'held by this customer order, due that day', values: { number: 'text', name: 'text', qty: 'qty', day: 'day' } },
  waits_ordered: { when: 'held by this customer order, which names no day it is due; the day is the one it was made', values: { number: 'text', name: 'text', qty: 'qty', day: 'day' } },
  arrives_by: { when: 'still to come on this order, expected that day', values: { supplier: 'text', number: 'text', qty: 'qty', day: 'day', poId: 'id' } },
  arrives_late: { when: 'still to come on this order, expected on a day that is past', values: { supplier: 'text', number: 'text', qty: 'qty', day: 'day', poId: 'id' } },
  arrives_undated: { when: 'still to come on this order, which names no day', values: { supplier: 'text', number: 'text', qty: 'qty', poId: 'id' } },
  inspected: { when: 'of this receipt waiting for inspection, arrived that day', values: { number: 'text', qty: 'qty', day: 'day', grId: 'id' } },
  inspected_blocked: { when: 'of this receipt waiting for inspection, arrived that day, in a lot nobody may use', values: { number: 'text', qty: 'qty', day: 'day', grId: 'id' } },
  draft_by: { when: 'on a draft order that is not sent: in no figure', values: { supplier: 'text', number: 'text', qty: 'qty', day: 'day', poId: 'id' } },
  draft_undated: { when: 'on a draft order that is not sent and names no day: in no figure', values: { supplier: 'text', number: 'text', qty: 'qty', poId: 'id' } },
  booked_on: { when: 'booked in or out with a day after today, without lots nobody may use: in no figure of today', values: { qty: 'signed', day: 'day' } },
  // item_site_list
  default_bin: { when: 'the default place of the warehouse for this item', values: { place: 'place' } },
  site_records_off: { when: 'no values per warehouse are kept (items.site_records is off)', values: {} },
  // reorder_list
  at_place: { when: 'the rows below are of this place, warehouse or all other places', values: { place: 'place' }, heading: true },
  at_all: { when: 'the rows below are of the item over all places', values: {}, heading: true },
  need: { when: 'what the place is short of, where the order asks for another quantity', values: { qty: 'qty' } },
  proposed: { when: 'the reorder list proposes to order this much, 0 where it judged and found enough', values: { qty: 'qty' } },
  proposed_packs: { when: 'the reorder list proposes to order this much, which is that many of the purchase unit', values: { qty: 'qty', count: 'number', unit: 'text' } },
  proposed_from: { when: 'the supplier the proposal names', values: { supplier: 'text' } },
  proposed_value: { when: 'the value of the proposal at the supplier’s price', values: { value: 'money' } },
  booked_later: { when: 'booked for later days, net; the reorder list counts it with the stock', values: { qty: 'signed' } },
  booked_later_blocked: { when: 'of that: lots nobody may use, which count in no other figure', values: { qty: 'signed' } },
  coming: { when: 'on order as the reorder list counts it: drafts and goods in inspection too', values: { qty: 'qty' } },
  coming_draft: { when: 'of that: only a draft', values: { qty: 'qty' } },
  coming_inspection: { when: 'of that: here, and waiting for its inspection', values: { qty: 'qty' } },
  inspection_beside: { when: 'here and waiting for its inspection, but not in what is coming: more than was ordered, or its order is closed', values: { qty: 'qty' } },
  reorder_point: { when: 'the reorder point', values: { qty: 'qty' } },
  safety_on_top: { when: 'the safety stock of the warehouse; the need is counted up to the reorder point and this together', values: { qty: 'qty' } },
  safety_inside: { when: 'the safety stock of the warehouse; the reorder point holds it, and the higher of the two counts', values: { qty: 'qty' } },
  min_order: { when: 'the least the warehouse orders', values: { qty: 'qty' } },
  max_stock: { when: 'the maximum stock', values: { qty: 'qty' } },
  order_multiple: { when: 'orders are a multiple of this', values: { qty: 'qty' } },
  no_buying: { when: 'a purchase block refuses to buy into this warehouse, so nothing is proposed for it', values: {} },
  not_kept: { when: 'the item is not kept in this warehouse, so nothing is proposed for it', values: {} },
  warehouse_archived: { when: 'the warehouse is archived, so nothing is proposed for it', values: {} },
  no_place: { when: 'the warehouse has no active place, so nothing is proposed for it', values: {} },
  passed_over: { when: 'the proposal is hidden until that day', values: { day: 'day' } },
  per_order: { when: 'the item is bought per customer order, never by its reorder point', values: {} },
  archived: { when: 'the item is archived', values: {} },
  // supplier_price_list
  lead: { when: 'the lead time of the supplier', values: { supplier: 'text', days: 'days' } },
  lead_from: { when: 'the lead time of the supplier for a price that starts at this many main units', values: { supplier: 'text', qty: 'qty', days: 'days' } },
  lead_open: { when: 'the supplier has a price today that names no lead time', values: { supplier: 'text' } },
  lead_open_from: { when: 'the supplier has a price today that starts at this many main units and names no lead time', values: { supplier: 'text', qty: 'qty' } },
  lead_warehouse: { when: 'the lead time the warehouse itself keeps; it goes before the supplier’s on an order into it', values: { place: 'place', days: 'days' } },
  offer: { when: 'the price of the supplier today', values: { supplier: 'text', price: 'price' } },
  offer_from: { when: 'the price of the supplier today from this many main units on', values: { supplier: 'text', qty: 'qty', price: 'price' } },
  // price_resolve
  list_price: { when: 'the price without a customer', values: { price: 'price' } },
  // inventory_valuation_preview and the item
  unit_cost: { when: 'the cost of one unit by the valuation of today, rounded to the smallest coin', values: { price: 'price' } },
  unit_cost_below: { when: 'the cost of one unit is known and rounds to zero of the smallest coin', values: { price: 'price' } },
  stock_value: { when: 'the value of the stock today', values: { value: 'money' } },
  value_uncosted: { when: 'of the stock without a cost: not in the value', values: { qty: 'qty' } },
  value_in_doubt: { when: 'more left a place than lay there with a cost, so the value may be wrong', values: { value: 'money' } },
  value_unknown: { when: 'the valuation gives a reason against a value of the stock', values: {} },
  typed_cost: { when: 'the cost typed at the item', values: { price: 'price' } },
  // item_sales_summary, per currency of the invoices
  turnover: { when: 'net turnover of the issued lines of the period in this currency', values: { net: 'money', period: 'period' } },
  turnover_costed: { when: 'of that: the lines with a known cost, which the margin is made of', values: { net: 'money', period: 'period' } },
  margin: { when: 'the margin on the lines with a known cost, as a share of their turnover and in money', values: { share: 'share', margin: 'money', period: 'period' } },
  margin_money: { when: 'the margin on the lines with a known cost; their turnover is not above zero, so there is no share', values: { margin: 'money', period: 'period' } },
  uncosted_lines: { when: 'issued lines of this currency without a known cost: in no margin', values: { count: 'number', currency: 'text', period: 'period' } },
  // list_items
  category_item: { when: 'an active item of the same category', values: { number: 'text', name: 'text', itemId: 'id' } },
  category_more: { when: 'more active items of the same category, not named here', values: { count: 'number' } },
  // item_unit_list
  main_unit: { when: 'the main unit, which every size below is counted in', values: { unit: 'unit' } },
  holds: { when: 'what one of this unit holds today, in the main unit', values: { unit: 'unit', size: 'size' } },
  holds_since: { when: 'what one of this unit holds today, in the main unit, and the day this size began', values: { unit: 'unit', size: 'size', day: 'day' } },
  holds_from: { when: 'what one of this unit will hold from that day on', values: { unit: 'unit', size: 'size', day: 'day' } },
  in_main: { when: 'so many of this unit on that day, in the main unit', values: { count: 'number', unit: 'unit', size: 'size', day: 'day' } },
  counted_in: { when: 'so many of the first unit on that day, counted in the other unit: whole ones, and what is left in the main unit', values: { count: 'number', unit: 'unit', whole: 'number', to: 'unit', rest: 'size', day: 'day' } },
  bar_code: { when: 'the bar code of this unit', values: { unit: 'unit', code: 'text' } },
  bar_code_none: { when: 'this unit has no bar code', values: { unit: 'unit' } },
  // item_stock with item_unit_list
  on_hand_in: { when: 'the stock on hand counted in this unit: whole ones, and what is left in the main unit', values: { unit: 'unit', whole: 'number', rest: 'size' } },
  // supplier_price_list with item_unit_list
  supplier_pack: { when: 'the pack this supplier delivers on that day, and how many main units it holds', values: { supplier: 'text', unit: 'unit', size: 'size', day: 'day' } },
  supplier_single: { when: 'this supplier delivers in the main unit on that day, without a pack', values: { supplier: 'text', day: 'day' } },
  // price_resolve asked with a unit and a day
  price_on: { when: 'the price without a customer for one of this unit on that day', values: { price: 'price', day: 'day' } },
  price_of: { when: 'the price without a customer for so many of this unit on that day', values: { count: 'number', unit: 'unit', total: 'money', day: 'day' } },
  price_stated: { when: 'the price this one is worked out from, as it is stated: per another unit; and how many main units the pack between the two holds that day', values: { price: 'price', unit: 'unit', size: 'size' } },
  price_refused: { when: 'a line in this unit is refused on that day: its price does not come out exactly in it', values: { unit: 'unit', day: 'day' } },
  // item_unit_moves: one row per record of its answer, read by `src/core/sales/itemUnitMovesRows.ts` and nowhere else. `day`: the day
  // the answer is for, null where every written line was asked.
  size_changes: { when: 'a unit that holds another size from the day on', values: { unit: 'unit', from: 'size', to: 'size', day: 'startDay' } },
  price_moves: { when: 'a price that says something else from the day on, for this payer and these quantities, per `unit`: the side of the evening before and the side of the day; `workedOutFrom` not empty: no line is charged this, it is the price per that unit said per the main unit', values: { payer: 'payer', range: 'range', unit: 'unitOrMain', workedOutFrom: 'workedOut', from: 'charged', to: 'charged', day: 'startDay' } },
  pack_on_day: { when: 'the pack of a supplier named like a unit that changes: what it holds, since when, and whether it holds what the unit holds from the day on (`follows`)', values: { supplier: 'text', unit: 'unit', size: 'size', since: 'day', follows: 'flag', day: 'startDay' } },
  written_line: { when: 'a line of an open record written in a further unit, with the size it stores: `record` is sales_order, recurring_schedule (a Serie, with its `rhythm`), document (with its `type`), sales_agreement or requisition; `name` its customer, of a requisition its supplier; with a day: its size is another one than the unit holds from that day on', values: { record: 'code', type: 'code', rhythm: 'code', number: 'text', name: 'text', date: 'dayOrNone', count: 'number', unit: 'unit', size: 'size', day: 'startDay' } },
  set_moves: { when: 'a set that costs the sum of its parts, and the price of this item is stated in a unit that changes: the price of the set moves with it', values: { name: 'text', itemId: 'id', day: 'startDay' } },
  payers_more: { when: 'for so many further payers nobody worked out what changes on that day: the price rows are not all', values: { count: 'number', day: 'startDay' } },
  written_more: { when: 'there are `count` such lines and only `named` of them are rows here', values: { count: 'number', named: 'number', day: 'startDay' } },
  written_withheld: { when: 'lines of orders, Serien, offers and agreements are not among the rows: the person may not read sales', values: { day: 'startDay' } },
} as const satisfies Readonly<Record<string, Def>>;

export type ItemStatementKey = keyof typeof ITEM_STATEMENTS;
type ValuesOf<K extends ItemStatementKey> = { -readonly [V in keyof (typeof ITEM_STATEMENTS)[K]['values']]: ValueOf[(typeof ITEM_STATEMENTS)[K]['values'][V] & Kind] };
export type ItemStatement = { [K in ItemStatementKey]: { say: K; values: ValuesOf<K> } }[ItemStatementKey];

type Rest<K extends ItemStatementKey> = keyof ValuesOf<K> extends never ? [] : [values: ValuesOf<K>];
const say = <K extends ItemStatementKey>(key: K, ...[values]: Rest<K>): ItemStatement => ({ say: key, values: values ?? {} }) as ItemStatement;
const named = (name: string | null): string => name ?? '';
const where = ({ name, warehouse, rest }: PlaceFact): ValueOf['place'] => ({ name, warehouse, ...(rest === true ? { rest } : {}) });
const orNothing = (found: ItemStatement[]): ItemStatement[] => (found.length === 0 ? [say('nothing_found')] : found);

// --- one function per question -------------------------------------------------------------------------------------

function free(f: FreeFacts): ItemStatement[] {
  return [
    say('on_hand', { qty: f.onHand }),
    say('blocked', { qty: f.blocked }),
    say('usable', { qty: f.usable }),
    f.reservationOn ? say('reserved', { qty: f.reserved }) : say('reservation_off'),
    say('free', { qty: f.free }),
  ];
}

const whereStock = (f: WhereFacts): ItemStatement[] => [
  say('on_hand', { qty: f.onHand }),
  ...f.places.flatMap((p) => [say('place_stock', { place: where(p), qty: p.onHand }), ...(p.blocked === 0 ? [] : [say('place_blocked', { place: where(p), qty: p.blocked })])]),
];

const whatBlocked = (f: BlockedFacts): ItemStatement[] => [
  say('blocked', { qty: f.blocked }),
  ...f.parts.map((p) => (p.number === '' ? say('blocked_part', { place: where(p), why: p.reason, qty: p.qty }) : say('blocked_lot', { number: p.number, place: where(p), why: p.reason, qty: p.qty }))),
];

const defaultBin = (f: BinFacts): ItemStatement[] => (!f.kept ? [say('site_records_off')] : f.bins.map((b) => say('default_bin', { place: where(b) })));

const whoWaits = (f: WaitFacts): ItemStatement[] =>
  !f.kept
    ? [say('reservation_off')]
    : [
        say('reserved', { qty: f.reserved ?? 0 }),
        ...f.orders.map((o) => say(o.dayFrom === 'order_date' ? 'waits_ordered' : 'waits_until', { number: o.number, name: named(o.contactName), qty: o.qty, day: o.day })),
      ];

function arrivals(f: ArrivalFacts): ItemStatement[] {
  const what = (o: ArrivalFacts['drafts'][number]) => ({ supplier: named(o.supplierName), number: o.number, qty: o.qty, poId: o.poId });
  return [
    say('on_order', { qty: f.onOrder }),
    ...f.orders.map((o) => (o.day === null ? say('arrives_undated', what(o)) : say(o.late ? 'arrives_late' : 'arrives_by', { ...what(o), day: o.day }))),
    say('in_inspection', { qty: f.inInspection }),
    ...f.receipts.map((r) => say(r.lotBlocked ? 'inspected_blocked' : 'inspected', { number: r.number, qty: r.qty, day: r.receivedAt, grId: r.grId })),
    ...f.drafts.map((o) => (o.day === null ? say('draft_undated', what(o)) : say('draft_by', { ...what(o), day: o.day }))),
    ...f.bookedAhead.map((b) => say('booked_on', { qty: b.qty, day: b.day })),
  ];
}

function proposal(l: OrderLineFact): ItemStatement[] {
  return [
    // Two places of one item share its packs: what one of them asks for is then not what it is short of.
    ...(l.suggestedQty === l.orderQty ? [] : [say('need', { qty: l.suggestedQty })]),
    l.purchaseUnit !== null && l.purchaseUnit !== '' && l.orderPurchaseQty !== null ? say('proposed_packs', { qty: l.orderQty, count: l.orderPurchaseQty, unit: l.purchaseUnit }) : say('proposed', { qty: l.orderQty }),
    ...(l.supplierContactId === null ? [] : [say('proposed_from', { supplier: named(l.supplierName) })]),
    ...(typeof l.lineValueRappen === 'number' && typeof l.currency === 'string' ? [say('proposed_value', { value: { minor: l.lineValueRappen, currency: l.currency } })] : []),
  ];
}
const optional = (key: 'safety_on_top' | 'safety_inside' | 'min_order' | 'max_stock' | 'order_multiple', qty: number | null): ItemStatement[] => (qty === null ? [] : [say(key, { qty })]);
/** A 0 is said once a part of it is not 0. */
const later = (qty: number, blocked = 0): ItemStatement[] => (qty === 0 && blocked === 0 ? [] : [say('booked_later', { qty })]);
const CLOSED = { purchase_block: 'no_buying', not_kept: 'not_kept', archived: 'warehouse_archived', no_place: 'no_place' } as const;
function mustOrder(f: OrderFacts): ItemStatement[] {
  const pointOf = (p: OrderFacts['points'][number]): ItemStatement[] => [
    say('reorder_point', { qty: p.reorderPointQty }),
    ...optional(f.safetyOnTop ? 'safety_on_top' : 'safety_inside', p.safetyStockQty),
    ...optional('min_order', p.minOrderQty),
    ...optional('max_stock', p.maxQty),
    ...optional('order_multiple', p.orderMultiple),
  ];
  const need = (p: OrderFacts['points'][number]): ItemStatement[] => (p.line !== null ? proposal(p.line) : p.enough ? [say('proposed', { qty: 0 })] : []);
  const [one] = f.points;
  // One point of the item itself: its rows and those of the whole item are the same, and stand once.
  const alone = f.points.length === 1 && one !== undefined && one.place === null;
  return [
    ...(alone ? need(one) : []),
    ...(alone
      ? []
      : f.points.flatMap((p) => [
          say('at_place', { place: where(p.place ?? { locationId: null, name: null, warehouse: null, rest: true }) }),
          ...need(p),
          say('on_hand', { qty: p.onHandQty }),
          ...later(p.bookedAheadQty),
          say('coming', { qty: p.incomingQty }),
          ...pointOf(p),
          ...p.closedBy.map((why) => say(CLOSED[why])),
        ])),
    ...(f.outside === null ? [] : [say('at_place', { place: { name: null, warehouse: null, rest: true } }), say('on_hand', { qty: f.outside.onHandQty }), ...later(f.outside.bookedAheadQty), say('coming', { qty: f.outside.incomingQty })]),
    ...(alone || f.points.length === 0 ? [] : [say('at_all')]),
    ...(f.reason === 'archived' ? [say('archived')] : f.reason === 'per_order' ? [say('per_order')] : []),
    ...(f.dismissedUntil === null ? [] : [say('passed_over', { day: f.dismissedUntil })]),
    // Down to what is free, as in the answer to «how much is free»: a sum whose parts all stand in it.
    say('on_hand', { qty: f.onHandQty }),
    ...(f.blockedQty === 0 ? [] : [say('blocked', { qty: f.blockedQty })]),
    f.reservationOn ? say('reserved', { qty: f.reservedQty }) : say('reservation_off'),
    say('free', { qty: f.freeQty }),
    ...later(f.bookedAheadQty, f.bookedAheadBlockedQty),
    ...(f.bookedAheadBlockedQty === 0 ? [] : [say('booked_later_blocked', { qty: f.bookedAheadBlockedQty })]),
    say('coming', { qty: f.incomingQty }),
    ...(f.incomingDraftQty === 0 ? [] : [say('coming_draft', { qty: f.incomingDraftQty })]),
    ...(f.incomingInspectionQty === 0 ? [] : [say('coming_inspection', { qty: f.incomingInspectionQty })]),
    ...(f.inspectionBesideQty === 0 ? [] : [say('inspection_beside', { qty: f.inspectionBesideQty })]),
    ...(alone ? pointOf(one) : []),
  ];
}

const leadTime = (f: LeadFacts): ItemStatement[] => [
  ...f.warehouses.map((w) => say('lead_warehouse', { place: { name: null, warehouse: w.warehouse }, days: w.leadTimeDays })),
  ...f.suppliers.map(({ supplierName, leadTimeDays: days, fromQty: qty }) => {
    const supplier = named(supplierName);
    if (days === null) return qty === null ? say('lead_open', { supplier }) : say('lead_open_from', { supplier, qty });
    return qty === null ? say('lead', { supplier, days }) : say('lead_from', { supplier, qty, days });
  }),
];

function offers(f: OfferFacts): ItemStatement[] {
  const offer = (s: OfferFact): { supplier: string; price: ValueOf['price'] } => ({
    supplier: named(s.supplierName),
    price: { minor: s.priceRappen, currency: s.currency, unit: s.purchaseUnit === '' ? null : s.purchaseUnit, factor: s.purchaseFactor },
  });
  return [...f.suppliers.map((s) => say('offer', offer(s))), ...f.fromQuantity.map((s) => say('offer_from', { ...offer(s), qty: s.fromQty }))];
}

const main = (minor: number, currency: string): ValueOf['price'] => ({ minor, currency, unit: null, factor: null });
const salesPrice = (f: PriceFacts): ItemStatement[] => (f.kept ? [say('list_price', { price: main(f.priceMinor, f.currency) })] : []);

/** Only a unit cost makes the total a value: whatever the reason, without it the 0 is none. No stock is worth nothing. */
function valueOf(v: NonNullable<CostFacts['valued']>): ItemStatement[] {
  const value = { minor: v.totalValueMinor, currency: v.currency };
  const known = v.qtyOnHand === 0 || (v.qtyOnHand > 0 && v.unitCostMinor !== null);
  if (known && v.reason === 'insufficient_layers') return [say('value_in_doubt', { value })];
  return known && (v.reason === null || v.qtyOnHand === 0) ? [say('stock_value', { value })] : [say('value_unknown')];
}
function unitCost(f: CostFacts): ItemStatement[] {
  const v = f.valued;
  return [
    ...(v === null
      ? []
      : [
          say('on_hand', { qty: v.qtyOnHand }),
          // A whole coin is the finest the valuation gives, so its 0 can be a part of one: said as «below», which holds for both.
          ...(v.unitCostMinor === null ? [] : [v.unitCostMinor !== 0 ? say('unit_cost', { price: main(v.unitCostMinor, v.currency) }) : say('unit_cost_below', { price: main(1, v.currency) })]),
          ...valueOf(v),
          ...(v.uncostedQty === 0 ? [] : [say('value_uncosted', { qty: v.uncostedQty })]),
        ]),
    ...(f.typed === null ? [] : [say('typed_cost', { price: main(f.typed.unitCostMinor, f.typed.currency) })]),
  ];
}

function salesMargin(f: MarginFacts): ItemStatement[] {
  const period = { from: f.period.from, to: f.period.to };
  return f.byCurrency.flatMap((m): ItemStatement[] => {
    const { currency } = m;
    return [
      say('turnover', { net: { minor: m.netMinor, currency }, period }),
      ...(m.uncostedLines === 0 ? [] : [say('uncosted_lines', { count: m.uncostedLines, currency, period }), say('turnover_costed', { net: { minor: m.costedNetMinor, currency }, period })]),
      ...(m.marginMinor === null ? [] : [m.marginBp === null ? say('margin_money', { margin: { minor: m.marginMinor, currency }, period }) : say('margin', { share: m.marginBp, margin: { minor: m.marginMinor, currency }, period })]),
    ];
  });
}

const sameCategory = (f: CategoryFacts): ItemStatement[] => [
  ...f.items.map((i) => say('category_item', { number: named(i.sku), name: i.name, itemId: i.itemId })),
  ...(f.more === 0 ? [] : [say('category_more', { count: f.more })]),
];

const unitSizes = (f: SizeFacts): ItemStatement[] =>
  f.main === null
    ? []
    : [
        say('main_unit', { unit: f.main }),
        ...f.units.flatMap(({ unit, size, since, planned }) => [
          since === null ? say('holds', { unit, size }) : say('holds_since', { unit, size, day: since }),
          ...planned.map((p) => say('holds_from', { unit, size: p.size, day: p.from })),
        ]),
      ];

const convert = (f: ConvertFacts): ItemStatement[] => [
  f.to === null
    ? say('in_main', { count: f.count, unit: f.unit ?? f.main, size: f.total, day: f.on })
    : say('counted_in', { count: f.count, unit: f.unit ?? f.main, whole: f.whole, to: f.to, rest: f.rest, day: f.on }),
];
const codes = (f: CodeFacts): ItemStatement[] => f.units.map(({ unit, gtin }) => (gtin === null || gtin === '' ? say('bar_code_none', { unit }) : say('bar_code', { unit, code: gtin })));
const unitStock = (f: UnitStockFacts): ItemStatement[] => [say('on_hand', { qty: f.onHand }), ...f.units.map((u) => say('on_hand_in', u))];
const packs = (f: PackFacts): ItemStatement[] =>
  f.suppliers.map((s) => (s.unit === null || s.factor === null ? say('supplier_single', { supplier: named(s.supplier), day: f.on }) : say('supplier_pack', { supplier: named(s.supplier), unit: s.unit, size: { num: s.factor, den: 1 }, day: f.on })));
const priced = (minor: number, currency: string, unit: string | null): ValueOf['price'] => ({ minor, currency, unit, factor: null });
function unitPrice(f: UnitPriceFacts): ItemStatement[] {
  if (!f.kept) return [];
  const from = f.stated === null ? [] : [say('price_stated', { price: priced(f.stated.minor, f.stated.currency, f.stated.unit), unit: f.stated.pack, size: f.stated.size })];
  if (f.priceMinor === null || f.currency === null) return [say('price_refused', { unit: f.unit ?? f.main, day: f.on }), ...from];
  return [
    say('price_on', { price: priced(f.priceMinor, f.currency, f.unit), day: f.on }),
    ...(f.count === 1 ? [] : [say('price_of', { count: f.count, unit: f.unit ?? f.main, total: { minor: f.priceMinor * f.count, currency: f.currency }, day: f.on })]),
    ...from,
  ];
}
// The verb's own records, each as one row: nothing is chosen or left out here.
const moves = (f: MoveFacts): ItemStatement[] => f.answers.flatMap((a): ItemStatement[] => movesInRows(a));
const kept = (f: KeptFacts): ItemStatement[] => movesInRows(f.answer);

/** The facts of each question that is put into words. `can_promise` and `customer_price` carry the verdict of their own verb. */
export interface StatedFacts {
  why_free_negative: FreeFacts;
  how_much_free: FreeFacts;
  where_stock: WhereFacts;
  what_blocked: BlockedFacts;
  default_bin: BinFacts;
  who_waits: WaitFacts;
  when_goods_arrive: ArrivalFacts;
  must_order: OrderFacts;
  lead_time: LeadFacts;
  cheapest_supplier: OfferFacts;
  sales_price: PriceFacts;
  unit_cost: CostFacts;
  sales_margin: MarginFacts;
  same_category: CategoryFacts;
  unit_sizes: SizeFacts;
  unit_convert: ConvertFacts;
  unit_codes: CodeFacts;
  unit_stock: UnitStockFacts;
  unit_packs: PackFacts;
  unit_price: UnitPriceFacts;
  unit_moves: MoveFacts;
  unit_kept: KeptFacts;
}
type Stated = { readonly [Q in keyof StatedFacts]: (facts: StatedFacts[Q]) => ItemStatement[] };
const FOUND: Stated = {
  why_free_negative: free,
  how_much_free: free,
  where_stock: whereStock,
  what_blocked: whatBlocked,
  default_bin: defaultBin,
  who_waits: whoWaits,
  when_goods_arrive: arrivals,
  must_order: mustOrder,
  lead_time: leadTime,
  cheapest_supplier: offers,
  sales_price: salesPrice,
  unit_cost: unitCost,
  sales_margin: salesMargin,
  same_category: sameCategory,
  unit_sizes: unitSizes,
  unit_convert: convert,
  unit_codes: codes,
  unit_stock: unitStock,
  unit_packs: packs,
  unit_price: unitPrice,
  unit_moves: moves,
  unit_kept: kept,
};

export const ITEM_STATED = Object.fromEntries(Object.entries(FOUND).map(([question, stated]) => [question, (facts: never) => orNothing(stated(facts))])) as unknown as Stated;
