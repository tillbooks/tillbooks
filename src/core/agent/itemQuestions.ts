/**
 * D00 US-D00.80 (P7, the agent panel): THE CLOSED LIST of questions TILL answers about one item by itself, without a model.
 * A LEAF, because the access rules read it: which verbs own the figures of an answer, and so which rights it needs.
 *
 * THE RIGHTS ARE DERIVED, NEVER TYPED. A question needs what every verb it reads needs, and the right to costs where the answer
 * says what goods cost. So an answer can never show more than the same person could read at the figure's own verb, and a verb
 * whose right changes takes its questions with it.
 *
 * `reads` IS COMPLETE BY CONSTRUCTION (critic, 23.12.2026: a list kept by hand was not). The answers in `./itemAnswer.ts` hold no
 * store; they get a reader that takes the verbs named here and no other, which the compiler holds and the engine checks again.
 */

/** What a question may be asked with, besides the item. */
export type ItemQuestionInput = 'quantityMilli' | 'unit' | 'toUnit' | 'on' | 'contactId' | 'period' | 'records';
/** Every field a question may be asked with, in the order they are checked. */
export const ITEM_QUESTION_INPUTS: readonly ItemQuestionInput[] = ['quantityMilli', 'unit', 'toUnit', 'on', 'contactId', 'period', 'records'];

export interface ItemQuestion {
  /** The verbs that own the figures: every one of them, the item's own and the names of places and people included. */
  readonly reads: readonly string[];
  /** Read only when the question is asked with this field. */
  readonly readsWith?: Partial<Record<ItemQuestionInput, readonly string[]>>;
  /** The answer says what goods cost, so the whole question closes without that right. */
  readonly costs?: true;
  /** The answer names customers or their orders: without `read_sales` it would be a figure without its reason. */
  readonly customers?: true;
  /** Only an item whose stock is kept can be asked this. */
  readonly stock?: true;
  readonly needs?: readonly ItemQuestionInput[];
  readonly takes?: readonly ItemQuestionInput[];
}

const PLACE = ['location_list', 'location_get', 'warehouse_list'] as const;

export const ITEM_QUESTIONS = {
  why_free_negative: { reads: ['get_item', 'item_stock'], stock: true },
  how_much_free: { reads: ['get_item', 'item_stock'], stock: true },
  where_stock: { reads: ['get_item', 'item_stock', ...PLACE], stock: true },
  what_blocked: { reads: ['get_item', 'item_stock', ...PLACE], stock: true },
  default_bin: { reads: ['get_item', 'item_site_list', ...PLACE], stock: true },
  who_waits: { reads: ['get_item', 'item_stock'], customers: true, stock: true },
  when_goods_arrive: { reads: ['get_item', 'item_stock'], stock: true },
  can_promise: { reads: ['get_item', 'item_can_promise'], readsWith: { contactId: ['get_contact'] }, stock: true, needs: ['quantityMilli'], takes: ['unit', 'on', 'contactId'] },
  must_order: { reads: ['get_item', 'reorder_list', 'reorder_policy_list', 'item_site_list', 'item_stock', 'get_contact', ...PLACE], stock: true },
  lead_time: { reads: ['get_item', 'supplier_price_list', 'get_contact', 'item_site_list', 'warehouse_list'] },
  cheapest_supplier: { reads: ['get_item', 'supplier_price_list', 'get_contact'], costs: true },
  sales_price: { reads: ['get_item', 'price_resolve'] },
  customer_price: { reads: ['get_item', 'price_resolve', 'get_contact'], needs: ['contactId'], takes: ['quantityMilli', 'unit', 'on'] },
  unit_cost: { reads: ['get_item', 'inventory_valuation_preview', 'item_stock'], costs: true },
  sales_margin: { reads: ['get_item', 'item_sales_summary'], costs: true, takes: ['period'] },
  same_category: { reads: ['get_item', 'list_items', 'item_categories_list'] },
  unit_sizes: { reads: ['get_item', 'item_unit_list'] },
  // The units of an item, asked with a unit, a quantity and a day (the owner's pick of 24.12.2026, the agent of the units page).
  unit_convert: { reads: ['get_item', 'item_unit_list'], takes: ['quantityMilli', 'unit', 'toUnit', 'on'] },
  unit_codes: { reads: ['get_item', 'item_unit_list'], takes: ['unit'] },
  unit_stock: { reads: ['get_item', 'item_stock', 'item_unit_list'], stock: true, takes: ['unit'] },
  unit_packs: { reads: ['get_item', 'supplier_price_list', 'get_contact', 'item_unit_list'], takes: ['unit', 'on'] },
  unit_price: { reads: ['get_item', 'price_resolve', 'price_explain', 'item_unit_list'], takes: ['unit', 'quantityMilli', 'on'] },
  unit_moves: { reads: ['get_item', 'item_unit_moves'], takes: ['on'] },
  // No `customers`: the verb withholds the lines of sales itself from who may not read them, and says so.
  unit_kept: { reads: ['get_item', 'item_unit_moves'], takes: ['unit', 'records'] },
} as const satisfies Readonly<Record<string, ItemQuestion>>;

export type ItemQuestionId = keyof typeof ITEM_QUESTIONS;
export const ITEM_QUESTION_IDS = Object.keys(ITEM_QUESTIONS) as ItemQuestionId[];

export const isItemQuestion = (x: unknown): x is ItemQuestionId => typeof x === 'string' && Object.hasOwn(ITEM_QUESTIONS, x);
export const itemQuestion = (id: ItemQuestionId): ItemQuestion => ITEM_QUESTIONS[id];

type Def<Q extends ItemQuestionId> = (typeof ITEM_QUESTIONS)[Q];
/** The verbs the answer to a question may read. */
export type ItemAnswerVerb<Q extends ItemQuestionId = ItemQuestionId> = Q extends ItemQuestionId
  ? Def<Q>['reads'][number] | (Def<Q> extends { readsWith: infer W } ? (W[keyof W] extends readonly (infer V)[] ? V : never) : never)
  : never;

/** What is read for a question asked with these fields; without them, everything it could read. */
export function itemAnswerReads(id: ItemQuestionId, askedWith?: Partial<Record<ItemQuestionInput, unknown>>): string[] {
  const { reads, readsWith = {} } = itemQuestion(id);
  const more = Object.entries(readsWith).filter(([field]) => askedWith === undefined || askedWith[field as ItemQuestionInput] !== undefined);
  return [...reads, ...more.flatMap(([, verbs]) => verbs)];
}
