/**
 * The price of a request line nobody stated one for (I00 "A cost nobody stated"). It is looked up in one order: the offer
 * of the supplier that gives the line its unit, with its currency; else the item's cost; else it is NOT KNOWN, which is
 * never 0.00. The draft, the submit and the conversion ask here, so a price that comes later is found by the next one.
 *
 * The currency follows the price while nothing holds the request to one: a line with a cost of its own, or a part of it
 * that is ordered already, does. Beside those an offer in another currency is converted at the day's rate; without a rate
 * the line stays without a price. Reads only; §H-TENANT inside the readers.
 */

import type { WorkspaceContext } from '../context.js';
import { resolveFxRate } from '../fx/rates.js';
import { convertedPrice } from '../purchase/linePrice.js';
import type { CurrencyRatio } from '../purchase/linePrice.js';
import { valueAt } from '../purchase/orderUnit.js';
import type { MainUnitPrice } from '../purchase/orderUnit.js';
import { MICRO_PER_RAPPEN, MILLI } from '../purchase/poLineMath.js';
import { offerForNeed } from '../purchase/supplierPrices.js';
import { bookToday } from '../time/day.js';
import { mainUnitsPer } from './requisitionOrder.js';
import type { RequestedLine } from './requisitionOrder.js';

type Line = RequestedLine & { qty_milli: number };

/** What the supplier asks for the whole line, or what the item costs, in the currency it is stated in. */
function offeredPrice(ctx: WorkspaceContext, supplier: string | null, line: Line): { price: MainUnitPrice; currency: string; factor: number; cost: boolean } | null {
  if (line.item_id === null) return null;
  const factor = mainUnitsPer(ctx, line, supplier);
  if (factor === null) return null;
  const hit = offerForNeed(ctx, { supplierContactId: supplier, itemId: line.item_id, needMilli: line.qty_milli * factor, wholeMain: true })?.hit;
  return hit === undefined || hit.price === null ? null : { price: hit.price, currency: hit.currency, factor, cost: hit.source === 'item_cost' };
}

/** `price` as whole Rappen for its own unit, converted like the price of an order line (`linePrice.ts`). */
function stored(price: MainUnitPrice, ratio: CurrencyRatio): { price_rappen: number; price_main_milli: number } {
  const p = convertedPrice(price, ratio, price.mainMilli / MILLI);
  return { price_rappen: p.unitPriceMicro / MICRO_PER_RAPPEN, price_main_milli: price.mainMilli * p.priceUnit };
}

/** The lines with the prices found for those that have none, and the currency they are in. `supplierOf` undefined: not now. */
export function priceMissing<L extends Line>(
  ctx: WorkspaceContext,
  request: { currency: string; ordered: boolean },
  lines: readonly L[],
  supplierOf: (line: L) => string | null | undefined,
  day: string = bookToday(ctx),
): { currency: string; lines: L[] } {
  const found = lines.map((l) => {
    const supplier = l.price_unknown === 1 ? supplierOf(l) : undefined;
    return supplier === undefined ? null : offeredPrice(ctx, supplier, l);
  });
  const currencies = new Set(found.flatMap((f) => (f === null ? [] : [f.currency])));
  const held = request.ordered || lines.some((l) => l.price_unknown !== 1 && l.estimated_unit_cost_rappen > 0);
  const currency = !held && currencies.size === 1 ? ([...currencies][0] as string) : request.currency;
  const rate = (of: string): bigint | null => {
    const fx = resolveFxRate(ctx, { currency: of, date: day });
    return fx.ok ? fx.resolved.rateScaled : null;
  };
  return {
    currency,
    lines: lines.map((l, i) => {
      const f = found[i];
      if (f === null || f === undefined) return l;
      const [num, den] = f.currency === currency ? [1n, 1n] : [rate(f.currency), rate(currency)];
      if (num === null || den === null) return l;
      const price = stored(f.price, { num, den });
      const cost = valueAt({ micro: price.price_rappen * MICRO_PER_RAPPEN, mainMilli: price.price_main_milli }, f.factor * MILLI);
      return { ...l, ...price, uom_factor: l.uom === null || f.factor === 1 ? l.uom_factor : f.factor, estimated_unit_cost_rappen: cost, price_unknown: null, price_of_till: f.cost || f.currency !== currency ? 1 : null };
    }),
  };
}
