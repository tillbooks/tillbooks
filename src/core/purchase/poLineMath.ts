/**
 * D236 Einkauf (rows ek-ch-unit-precision, ek-line-price-unit, ek-line-decimal; decision e15): the money arithmetic
 * of one purchase-order line, in ONE place.
 *
 *  - A unit price is not an amount until it is multiplied (N22). It is stored in MICRO units of the order currency
 *    (`unit_price_micro`, 1 CHF = 1'000'000 micro, so 1 Rappen = 10'000 micro), with up to six price decimals.
 *  - A price may be quoted per `price_unit` pieces (1, 100, 1000: the Preiseinheit of screws and labels).
 *  - A quantity is stored in thousandths (`qty_milli`, as requisitions already store it), so 2.5 m is 2500.
 *  - The line amount is rounded ONCE, half away from zero, to Rappen: qty_milli x unit_price_micro /
 *    (1000 x 10'000 x price_unit). Its CHF base is converted on the LINE TOTALS through `allocateBase`, so the base
 *    lines sum exactly to the converted order total (P2, §H-FX), never on a rounded unit.
 *
 * 10'000 pieces at EUR 0.0465 are EUR 465.00, not EUR 500.00 (the ek-ch-unit-precision defect).
 *
 * Pure: no store access. RCV and MATCH value a received or billed quantity of a line through `lineValueForQty`,
 * pro rata of the stored line total, instead of `qty x unit_price_base_rappen` (the rounded unit).
 */

import { allocateBase } from '../fx/rateMath.js';
import type { PoLineRow } from './poShared.js';

export const MICRO_PER_RAPPEN = 10_000;
export const MILLI = 1000;

/** Round a bigint fraction half away from zero. */
function divHalfAway(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (n * 2n + d) / (d * 2n);
  return negative ? -q : q;
}

/** The line amount in Rappen of the order currency, rounded once. */
export function lineTotalRappen(qtyMilli: number, unitPriceMicro: number, priceUnit = 1): number {
  const unit = BigInt(Math.max(1, Math.trunc(priceUnit)));
  return Number(divHalfAway(BigInt(qtyMilli) * BigInt(unitPriceMicro), BigInt(MILLI) * BigInt(MICRO_PER_RAPPEN) * unit));
}

/** The nearest whole Rappen of a micro unit price (the legacy `unit_price_rappen` column, display only). */
export function microToRappen(unitPriceMicro: number): number {
  return Number(divHalfAway(BigInt(unitPriceMicro), BigInt(MICRO_PER_RAPPEN)));
}

/** The CHF base of each line, allocated over the line totals so the lines sum to the converted order total. */
export function lineBases(lineTotals: readonly number[], rateScaled: bigint): number[] {
  if (lineTotals.every((t) => t >= 0)) return allocateBase(lineTotals, rateScaled);
  // A negative line (a credit) is converted on its own; the order total is still their sum.
  return lineTotals.map((t) => (t < 0 ? -allocateBase([-t], rateScaled)[0]! : allocateBase([t], rateScaled)[0]!));
}

/**
 * The value of `qtyMilli` of a line whose whole ordered quantity `lineQtyMilli` is worth `lineTotal` (Rappen, base
 * or order currency), pro rata, rounded once. For a receipt or a match of part of a line.
 */
export function lineValueForQty(lineTotal: number, lineQtyMilli: number, qtyMilli: number): number {
  if (lineQtyMilli <= 0) return 0;
  return Number(divHalfAway(BigInt(lineTotal) * BigInt(qtyMilli), BigInt(lineQtyMilli)));
}

/**
 * Parse a stated quantity: an integer or a decimal number with at most three places (2.5, 0.75), or an explicit
 * `qtyMilli`. Returns the thousandths, or null when it is not a positive quantity in that grain.
 */
export function qtyMilliOf(qty: unknown, qtyMilli: unknown): number | null {
  if (qtyMilli !== undefined && qtyMilli !== null) {
    return typeof qtyMilli === 'number' && Number.isInteger(qtyMilli) && qtyMilli > 0 ? qtyMilli : null;
  }
  if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) return null;
  const milli = Math.round(qty * MILLI);
  if (Math.abs(milli - qty * MILLI) > 1e-6) return null;
  return milli > 0 ? milli : null;
}

/** The whole-unit `qty` column for a quantity in thousandths (legacy readers; exact for whole quantities). */
export function wholeQtyOf(qtyMilli: number): number {
  return Math.ceil(qtyMilli / MILLI);
}

/**
 * The value of `qty` whole units of a stored line, pro rata of its line total, rounded once (`base`: the CHF base at the
 * order's rate; `doc`: the order currency). THE one reader of a line's money for a received, billed or open quantity:
 * never `qty x unit_price_base_rappen`, which is the whole-Rappen unit and loses a sub-Rappen price (0.1235 x 10'000).
 */
export function poLineValue(l: PoLineRow, qty: number, kind: 'base' | 'doc'): number {
  const m = lineMoneyOf(l);
  return lineValueForQty(kind === 'base' ? m.lineTotalBaseRappen : m.lineTotalRappen, m.qtyMilli, qty * MILLI);
}

/**
 * The same value as a SQL expression over a `po_line` alias, for the reports that sum in SQL. `ROUND` is half away from
 * zero in SQLite, the rounding of `lineValueForQty`; a pre-D236 row (no line totals) reads `qty x unit price` as before.
 */
export function poLineValueSql(alias: string, qtyExpr: string, kind: 'base' | 'doc'): string {
  const total = kind === 'base' ? `COALESCE(${alias}.line_total_base_rappen, ${alias}.qty * ${alias}.unit_price_base_rappen)` : `COALESCE(${alias}.line_total_rappen, ${alias}.qty * ${alias}.unit_price_rappen)`;
  const qm = `COALESCE(${alias}.qty_milli, ${alias}.qty * ${MILLI})`;
  return `(CASE WHEN ${qm} <= 0 THEN 0 ELSE CAST(ROUND((1.0 * ${total} * (${qtyExpr}) * ${MILLI}) / ${qm}) AS INTEGER) END)`;
}

/** The CHF value of an I02 receipt line (`value_rappen`, else qty x unit cost for an older row). */
export function receiptLineValue(l: { qty: number; unit_cost_rappen: number; value_rappen?: number | null }): number {
  return l.value_rappen ?? l.qty * l.unit_cost_rappen;
}

/** The value of `take` of a receipt line's quantity, pro rata of its value, rounded once (a partial bill or return). */
export function receiptLineValueFor(l: { qty: number; unit_cost_rappen: number; value_rappen?: number | null }, take: number): number {
  if (l.value_rappen === null || l.value_rappen === undefined) return take * l.unit_cost_rappen;
  return take === l.qty ? l.value_rappen : lineValueForQty(l.value_rappen, l.qty, take);
}

/**
 * The value of the next `take` units of a receipt line of which `before` are billed already: the value up to them less the
 * value up to `before`, so the parts of a line add up to it whatever number of bills takes them.
 */
export function receiptPartValue(l: { qty: number; unit_cost_rappen: number; value_rappen?: number | null }, before: number, take: number): number {
  return receiptLineValueFor(l, before + take) - receiptLineValueFor(l, before);
}

/**
 * Nobody has a price for this order line (`price_source = 'unknown'`): its stored amounts are 0 and mean "not known". A line
 * written before the source was kept (NULL) reads as it did, and a typed 0.00 is a price (a free sample).
 */
export function priceIsUnknown(l: object): boolean {
  return (l as { price_source?: string | null }).price_source === 'unknown';
}

/** The money of one stored line, reading a pre-D236 row (no micro column yet) exactly as it was. */
export function lineMoneyOf(l: PoLineRow): { qtyMilli: number; unitPriceMicro: number; priceUnit: number; lineTotalRappen: number; lineTotalBaseRappen: number } {
  const x = l as PoLineRow & Partial<{ qty_milli: number | null; unit_price_micro: number | null; price_unit: number | null; line_total_rappen: number | null; line_total_base_rappen: number | null }>;
  return {
    qtyMilli: x.qty_milli ?? l.qty * MILLI,
    unitPriceMicro: x.unit_price_micro ?? l.unit_price_rappen * MICRO_PER_RAPPEN,
    priceUnit: x.price_unit ?? 1,
    lineTotalRappen: x.line_total_rappen ?? l.qty * l.unit_price_rappen,
    lineTotalBaseRappen: x.line_total_base_rappen ?? l.qty * l.unit_price_base_rappen,
  };
}

/**
 * The one tolerance rule of both verbs (ek-match-tolerance): round-once(|expected| * bp / 10000), floored at
 * the absolute minimum. Integer arithmetic at a single rounding point (P2).
 */
export function toleranceMinorFor(expectedMinor: number, toleranceBp: number, floorMinor: number): number {
  const pct = Math.round((Math.abs(expectedMinor) * toleranceBp) / 10000);
  return Math.max(pct, floorMinor);
}
