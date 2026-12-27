/**
 * The price of an order line nobody typed one for, in ONE place (D02 section 7e): what `po_upsert` writes and what
 * `po_line_suggest` shows in the field before it are the same answer.
 *
 * A PRICE TILL CONVERTS IS A PRICE A PERSON READS. A price in another currency than the order is converted at the day's
 * rate and rounded to the smallest unit of the order's currency; the line amount is that price times the quantity (4 at
 * EUR 527.43 are 2'109.72, never 4 times a hidden 527.42616). A price below 1.00 would lose too much to that rounding, so
 * it is stated per 10, 100 or 1000 (`price_unit`): CHF 0.06 a screw is EUR 6.33 per 100, not EUR 0.06 each.
 *
 * A price in the order's own currency is not converted and keeps what it says. No store access except through the price
 * readers and the rate table (§H-TENANT there).
 */

import type { WorkspaceContext } from '../context.js';
import { resolveFxRate } from '../fx/rates.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { factorOf, perOrderUnit, priceForLine, PRICE_UNITS } from './orderUnit.js';
import type { MainUnitPrice } from './orderUnit.js';
import { MICRO_PER_RAPPEN, MILLI } from './poLineMath.js';
import { priceOnLine } from './supplierPrices.js';
import type { ResolvedSupplierPrice } from './supplierPrices.js';

/** One unit of a currency in another one, as the exact ratio of their two rates. */
export interface CurrencyRatio {
  num: bigint;
  den: bigint;
}

/** `from` in `to`, through the base currency, both on `day`. `toRate`: the rate the order already has. Else the refusal. */
export function ratioBetween(ctx: WorkspaceContext, from: string, to: string, day: string, toRate?: bigint): Result | CurrencyRatio {
  const src = resolveFxRate(ctx, { currency: from, date: day });
  if (!src.ok) return src;
  if (toRate !== undefined) return { num: src.resolved.rateScaled, den: toRate };
  const dst = resolveFxRate(ctx, { currency: to, date: day });
  return dst.ok ? { num: src.resolved.rateScaled, den: dst.resolved.rateScaled } : dst;
}

export function isRatio(v: Result | CurrencyRatio): v is CurrencyRatio {
  return typeof (v as { num?: unknown }).num === 'bigint';
}

/** Below this many Rappen a rounded price is stated per more pieces: from 1.00 on the rounding is at most half a percent. */
const LEAST_RAPPEN = 100n;

/**
 * `price` in another currency, for an order unit of `factor` main units: whole Rappen, per the smallest price unit that is
 * exact or keeps three digits. `from`: the price unit it has already, never made smaller.
 */
export function convertedPrice(price: MainUnitPrice, ratio: CurrencyRatio, factor: number, from = 1): { unitPriceMicro: number; priceUnit: number } {
  const den = BigInt(price.mainMilli) * BigInt(MICRO_PER_RAPPEN) * ratio.den;
  let last = { unitPriceMicro: 0, priceUnit: from };
  for (const priceUnit of PRICE_UNITS.filter((u) => u >= from)) {
    const num = BigInt(price.micro) * ratio.num * BigInt(MILLI) * BigInt(factor) * BigInt(priceUnit);
    const rappen = (num * 2n + den) / (den * 2n);
    last = { unitPriceMicro: Number(rappen) * MICRO_PER_RAPPEN, priceUnit };
    if (num % den === 0n || rappen >= LEAST_RAPPEN) break;
  }
  return last;
}

export interface FilledPrice {
  /** Null: nobody has a price for it. */
  unitPriceMicro: number | null;
  priceUnit: number;
  hit: ResolvedSupplierPrice;
  purchaseUnit: string | null;
  purchaseFactor: number | null;
}

export function isFilledPrice(v: Result | FilledPrice): v is FilledPrice {
  return (v as { hit?: unknown }).hit !== undefined;
}

/**
 * The supplier's price of an item, else its cost, for a line of an order in `currency` (null: in the price's own currency).
 * A line that names no unit (`factor` null) takes the one of its price, with purchase units on; else the price is stated
 * for the line's own unit. Refuses `invalid_reference`, `currency_mismatch` (`purchasing.price_currency = refuse`) and the
 * missing rate (`needs_fx_rate`).
 */
export function filledPrice(
  ctx: WorkspaceContext,
  input: { supplierContactId: string; itemId: string; day: string; currency: string | null; rateScaled?: bigint; qtyMilli: number; purchaseUnit: string | null; purchaseFactor: number | null; priceUnit?: number | null },
): Result | FilledPrice {
  const priced = priceOnLine(ctx, { supplierContactId: input.supplierContactId, itemId: input.itemId, at: input.day, qtyMilli: input.qtyMilli, factor: input.purchaseFactor });
  if (priced === null) return err('invalid_reference', { itemId: input.itemId });
  const { hit } = priced;
  const unit = priced.purchaseFactor === null ? { purchaseUnit: input.purchaseUnit, purchaseFactor: input.purchaseFactor } : { purchaseUnit: priced.purchaseUnit, purchaseFactor: priced.purchaseFactor };
  const stated = input.priceUnit ?? null;
  if (hit.price === null) return { unitPriceMicro: null, priceUnit: stated ?? 1, hit, ...unit };
  const factor = factorOf(unit.purchaseFactor);
  if (input.currency !== null && hit.currency !== input.currency) {
    if (getSetting<string>(ctx, 'purchasing.price_currency') === 'refuse') {
      return err('currency_mismatch', { itemId: input.itemId, priceCurrency: hit.currency, orderCurrency: input.currency });
    }
    const ratio = ratioBetween(ctx, hit.currency, input.currency, input.day, input.rateScaled);
    if (!isRatio(ratio)) return ratio;
    return { ...convertedPrice(hit.price, ratio, factor, stated ?? 1), hit, ...unit };
  }
  if (stated !== null) return { unitPriceMicro: perOrderUnit(hit.price, factor, stated), priceUnit: stated, hit, ...unit };
  return { ...priceForLine(hit.price, factor, input.qtyMilli), hit, ...unit };
}

/** A price stated in another currency than the order (a copied line), per `priceUnit`: converted like any other. */
export function carriedPrice(
  ctx: WorkspaceContext,
  input: { unitPriceMicro: number; priceUnit: number; from: string; to: string; day: string; rateScaled: bigint },
): Result {
  const ratio = ratioBetween(ctx, input.from, input.to, input.day, input.rateScaled);
  if (!isRatio(ratio)) return ratio;
  return ok({ ...convertedPrice({ micro: input.unitPriceMicro, mainMilli: input.priceUnit * MILLI }, ratio, 1, input.priceUnit) });
}
