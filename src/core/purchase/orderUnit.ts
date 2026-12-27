/**
 * The units of purchasing, in ONE place (D02 US-D02.48, ek-line-unit): the item's MAIN UNIT (piece, m), in which stock,
 * needs and suggestions count, and the supplier's PURCHASE UNIT (a Karton of 12 pieces, a Bund of 25 m), in which an
 * order may count and a supplier price may be stated.
 *
 *  - `purchaseUnitOf` checks a stated purchase unit and its factor (both or neither). A factor of 1 without a label
 *    says "this quantity counts in the main unit" and is accepted whatever the setting, so a line of loose pieces from
 *    a supplier who prices per carton can be stated and is never read as cartons.
 *  - `needInOrderUnit` turns a NEED in the main unit into what is ordered. Under `purchasing.need_rounding`
 *    `whole_units` (default) a supplier who prices per carton gets whole cartons, rounded up (10 pieces, carton of 12:
 *    1 carton, 12 pieces); `loose` orders the exact quantity in the main unit at the carton price divided by its factor.
 *    A line a person types counts as typed: this rule is only for a quantity that was worked out in the main unit.
 *  - `priceForLine` states such a price on a line, so the line amount is the
 *    exact value rounded once: the price unit (1, 10, 100, 1000) is the smallest one that carries it.
 *
 * No store access except the two settings. No arithmetic on floats: every value is an integer ratio.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { lineTotalRappen, MICRO_PER_RAPPEN, MILLI } from './poLineMath.js';

const UNIT_LABEL_MAX = 40;
const FACTOR_MAX = 1_000_000;

export interface PurchaseUnit {
  unit: string | null;
  factor: number | null;
}

/**
 * Validate a stated purchase unit and factor (both or neither). Answers `{unit, factor}` or a refusal. `known`: the unit
 * already stands on this order or on the agreement it draws on, so it holds although the setting was switched off since.
 */
export function purchaseUnitOf(ctx: WorkspaceContext, unit: unknown, factor: unknown, position: number, known = false): Result | PurchaseUnit {
  const noUnit = unit === undefined || unit === null || unit === '';
  const noFactor = factor === undefined || factor === null;
  if (noUnit && noFactor) return { unit: null, factor: null };
  // The main unit, said out loud: nothing is converted, so it needs no setting and no label.
  if (noUnit && factor === 1) return { unit: null, factor: 1 };
  if (!known && getSetting<boolean>(ctx, 'purchasing.purchase_units') !== true) return err('setting_off', { setting: 'purchasing.purchase_units', position });
  if (typeof unit !== 'string' || unit.trim().length === 0 || unit.length > UNIT_LABEL_MAX) return err('invalid_input', { field: 'purchaseUnit', position, max: UNIT_LABEL_MAX });
  if (typeof factor !== 'number' || !Number.isInteger(factor) || factor < 1 || factor > FACTOR_MAX) {
    return err('invalid_input', { field: 'purchaseFactor', position, min: 1, max: FACTOR_MAX });
  }
  return { unit: unit.trim(), factor };
}

export function isUnitRefusal(v: Result | PurchaseUnit): v is Result {
  return typeof (v as { ok?: unknown }).ok === 'boolean';
}

/** The main units one purchase unit is, read off a row: 1 for a row without a unit (a row in the main unit). */
export function factorOf(factor: number | null | undefined): number {
  return typeof factor === 'number' && Number.isInteger(factor) && factor > 1 ? factor : 1;
}

/** The main unit codes of an item in the words people write on a request (the Studio's own labels among them). */
const MAIN_UNIT_WORDS: Readonly<Record<string, readonly string[]>> = {
  piece: ['stück', 'stk', 'stk.', 'st', 'st.', 'pieces', 'pc', 'pcs', 'pcs.', 'pce', 'pièce', 'pièces', 'pezzo', 'pezzi'],
  hour: ['stunde', 'stunden', 'std', 'std.', 'h', 'hours'],
  day: ['tag', 'tage', 'days'],
  kg: ['kilo', 'kilogramm', 'kilogram'],
  g: ['gramm', 'gram'],
  l: ['liter', 'litre'],
  m: ['meter', 'metre', 'lfm'],
  m2: ['m²', 'quadratmeter'],
  m3: ['m³', 'kubikmeter'],
  flat: ['pauschal', 'pauschale', 'flat rate'],
};

/** Does `word` name the main unit `unit` of an item, by its code or in words (an umlaut typed as two letters counts)? */
export function isMainUnitWord(unit: string, word: string): boolean {
  const code = unit.trim().toLowerCase();
  const said = word.trim().toLowerCase();
  const words = MAIN_UNIT_WORDS[code] ?? [];
  return code === said || words.includes(said) || words.includes(said.replace('ue', 'ü'));
}

/**
 * A price as the exact ratio it is: `micro` (micro units of its currency, 1 Rappen = 10'000) buys `mainMilli` thousandths
 * of the main unit (60.00 for 12 pieces). It is divided only inside one value or one stated price, never before.
 */
export interface MainUnitPrice {
  micro: number;
  mainMilli: number;
}

/** `rappen` for `mainMilli` thousandths of the main unit. */
export function priceOf(rappen: number, mainMilli: number): MainUnitPrice {
  return { micro: rappen * MICRO_PER_RAPPEN, mainMilli };
}

function roundHalfUp(num: bigint, den: bigint): number {
  return Number((num * 2n + den) / (den * 2n));
}

/** The value of `mainMilli` of the main unit at `price`, rounded once: 10 pieces at 60.00 for 12 are 50.00. */
export function valueAt(price: MainUnitPrice, mainMilli: number): number {
  return roundHalfUp(BigInt(price.micro) * BigInt(mainMilli), BigInt(price.mainMilli) * BigInt(MICRO_PER_RAPPEN));
}

/** The price of ONE main unit in micro units of the currency (display and comparison; a value goes through `valueAt`). */
export function microPerMainUnit(price: MainUnitPrice): number {
  return roundHalfUp(BigInt(price.micro) * BigInt(MILLI), BigInt(price.mainMilli));
}

/** Do two prices say the same per main unit? Exact: 60.00 for 12 equals 5.00 for 1, 10.00 for 12 never equals 0.83. */
export function samePrice(a: MainUnitPrice, b: MainUnitPrice): boolean {
  return BigInt(a.micro) * BigInt(b.mainMilli) === BigInt(b.micro) * BigInt(a.mainMilli);
}

/** `price` per `priceUnit` order units of `factor` main units each, in micro units. */
export function perOrderUnit(price: MainUnitPrice, factor: number, priceUnit = 1): number {
  return roundHalfUp(BigInt(price.micro) * BigInt(MILLI) * BigInt(factor) * BigInt(priceUnit), BigInt(price.mainMilli));
}

/** The price units a purchase order line may state (`purchaseOrders.ts#PO_PRICE_UNITS`), smallest first. */
export const PRICE_UNITS = [1, 10, 100, 1000] as const;

/**
 * `price` as the price of a line that counts in units of `factor` main units: the micro price and the smallest price
 * unit whose line amount for `qtyMilli` is the exact value rounded once. A carton price on a carton line is itself.
 */
export function priceForLine(price: MainUnitPrice, factor: number, qtyMilli: number): { unitPriceMicro: number; priceUnit: number } {
  const exact = valueAt(price, qtyMilli * factor);
  let last = { unitPriceMicro: 0, priceUnit: 1 };
  for (const priceUnit of PRICE_UNITS) {
    const unitPriceMicro = perOrderUnit(price, factor, priceUnit);
    last = { unitPriceMicro, priceUnit };
    if (lineTotalRappen(qtyMilli, unitPriceMicro, priceUnit) === exact) return last;
  }
  return last;
}

/** A quantity with its purchase unit on a paper for the supplier: `1 Karton (12)`; a line in the main unit prints its number. */
export function qtyWithUnit(qty: number, unit: string | null | undefined, factor: number | null | undefined): string {
  return typeof unit === 'string' && unit !== '' && factorOf(factor) > 1 ? `${qty} ${unit} (${factorOf(factor)})` : String(qty);
}

export type NeedRounding = 'whole_units' | 'loose';

/** What a need in the main unit becomes on an order. */
export interface NeedOnOrder {
  /** The need, in thousandths of the main unit. */
  needMilli: number;
  /** What is ordered, in thousandths of the main unit (never less than the need). */
  orderMilli: number;
  /** The purchase unit it is ordered in, its factor and how many of it; null when ordered in the main unit. */
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  purchaseQty: number | null;
  /** The members of the order line (`po_upsert`): its quantity and, where the supplier prices per unit, its unit. */
  line: { qtyMilli: number; purchaseUnit?: string; purchaseFactor?: number };
}

/** The two quantities an answer says: what was needed and what is ordered, in main units and in the purchase unit. */
export function orderedOf(n: NeedOnOrder | undefined): { needQty: number; orderQty: number; purchaseQty: number | null; purchaseUnit: string | null; purchaseFactor: number | null } | Record<string, never> {
  if (n === undefined) return {};
  return { needQty: n.needMilli / MILLI, orderQty: n.orderMilli / MILLI, purchaseQty: n.purchaseQty, purchaseUnit: n.purchaseUnit, purchaseFactor: n.purchaseFactor };
}

/**
 * Turn a need in the main unit into an order quantity for a supplier who sells in `unit` (its label and factor, or none).
 * `wholeMain`: the item counts in whole main units (it is stock-tracked), so a loose fraction is rounded up too.
 */
export function needInOrderUnit(ctx: WorkspaceContext, input: { needMilli: number; unit: PurchaseUnit; wholeMain?: boolean }): NeedOnOrder {
  const factor = factorOf(input.unit.factor);
  const packs =
    factor > 1 &&
    input.unit.unit !== null &&
    getSetting<boolean>(ctx, 'purchasing.purchase_units') === true &&
    getSetting<NeedRounding>(ctx, 'purchasing.need_rounding') !== 'loose';
  if (packs) {
    const purchaseQty = Math.ceil(input.needMilli / (factor * MILLI));
    return {
      needMilli: input.needMilli,
      orderMilli: purchaseQty * factor * MILLI,
      purchaseUnit: input.unit.unit,
      purchaseFactor: factor,
      purchaseQty,
      line: { qtyMilli: purchaseQty * MILLI, purchaseUnit: input.unit.unit as string, purchaseFactor: factor },
    };
  }
  const orderMilli = input.wholeMain === true ? Math.ceil(input.needMilli / MILLI) * MILLI : input.needMilli;
  return {
    needMilli: input.needMilli,
    orderMilli,
    purchaseUnit: null,
    purchaseFactor: null,
    purchaseQty: null,
    line: { qtyMilli: orderMilli },
  };
}
