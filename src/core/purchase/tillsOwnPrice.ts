/**
 * Is this number one TILL works out itself? Asked for a price somebody states as the supplier's: `po_line_suggest` shows a
 * number that is stored nowhere, so the save asks the same fill again (`linePrice.ts`).
 *
 * His own price in his own currency is his. TILL's own are a price it converted into another currency and the item's own cost
 * price. The fill is asked for the unit and the price unit of the line and for one main unit, for the quantity of the line
 * and for one, so TILL's price a piece times twelve is found as well as its price per Karton.
 *
 * A NET, NOT AN INVARIANT: it misses a proposal of another day, of another price step, and of another pack size. The
 * invariant is that a price without a mark teaches nothing (`priceStatement.ts`).
 */

import type { WorkspaceContext } from '../context.js';
import { filledPrice, isFilledPrice } from './linePrice.js';
import { factorOf } from './orderUnit.js';
import { MILLI } from './poLineMath.js';
import { samePriceOnOrder } from './priceStatement.js';
import type { PriceOnOrder } from './priceStatement.js';

export function looksLikeTillsOwnPrice(ctx: WorkspaceContext, input: { supplierContactId: string; price: PriceOnOrder; qtyMilli: number; day: string }): boolean {
  const { supplierContactId, price, day } = input;
  const factor = factorOf(price.purchaseFactor);
  for (const main of new Set([input.qtyMilli * factor, factor * MILLI, MILLI])) {
    for (const unit of factor === 1 ? [1] : [factor, 1]) {
      for (const priceUnit of [null, price.priceUnit]) {
        const purchaseUnit = unit === 1 ? null : price.purchaseUnit;
        const f = filledPrice(ctx, { supplierContactId, itemId: price.itemId, day, currency: price.currency, qtyMilli: Math.max(1, Math.round(main / unit)), purchaseUnit, purchaseFactor: unit, priceUnit });
        if (!isFilledPrice(f) || f.unitPriceMicro === null) continue;
        if (f.hit.currency === price.currency && f.hit.source !== 'item_cost') continue;
        if (samePriceOnOrder(price, { itemId: price.itemId, currency: price.currency, unitPriceMicro: f.unitPriceMicro, priceUnit: f.priceUnit, purchaseUnit, purchaseFactor: unit })) return true;
      }
    }
  }
  return false;
}
