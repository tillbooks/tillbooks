/**
 * The item's purchase cost as the exact price it came from (ek-use-item-cost). The item card keeps `cost_price_minor`, one
 * main unit in WHOLE Rappen: the schema has no place for 0.8333. The exact cost rides beside it as the ratio it came from
 * (`cost_exact_minor` for `cost_exact_milli` thousandths of the main unit: 20.00 for 24 pieces), written only by
 * `itemCostFollow.ts` and read here. It counts only while its rounding still equals `cost_price_minor`: a price a person
 * types later always wins. An item without the pair costs what its card says. A leaf module.
 */

import { priceOf, valueAt } from './orderUnit.js';
import type { MainUnitPrice } from './orderUnit.js';
import { MILLI } from './poLineMath.js';

export interface ItemCostRow {
  cost_price_minor: number | null;
  cost_exact_minor?: number | null;
  cost_exact_milli?: number | null;
}

/** The cost of one main unit in whole Rappen, the number the item card holds. */
export function costMinorOf(price: MainUnitPrice): number {
  return valueAt(price, MILLI);
}

/** The item's cost price as an exact ratio in the main unit (0 for an item without a cost). */
export function itemCostPrice(item: ItemCostRow): MainUnitPrice {
  const card = priceOf(item.cost_price_minor ?? 0, MILLI);
  const value = item.cost_exact_minor;
  const milli = item.cost_exact_milli;
  if (typeof value !== 'number' || typeof milli !== 'number' || milli <= 0 || item.cost_price_minor === null) return card;
  const exact = priceOf(value, milli);
  return costMinorOf(exact) === item.cost_price_minor ? exact : card;
}
