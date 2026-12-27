/**
 * D00 G1, D315: PRICES AND QUANTITIES ACROSS UNITS. A price belongs to its unit: CHF 12.00 a box of 12 is CHF 1.00 a
 * piece, never CHF 12.00 a piece. Whoever compares or carries a price from one unit into another asks this module.
 *
 *  - `priceInUnit` is the ONE conversion: exact when it can be, else rounded half away from zero to the Rappen, once.
 *  - `samePriceAcrossUnits` accepts exactly that converted price, and no other number near it.
 *  - `Exact` sums quantities as fractions, so 144 single pieces of one box of 144 are one box, not 0.864 of it.
 *
 * A stamp without a factor is the article's stock unit (1/1). Lines of two articles have no common unit: their numbers
 * stand as they are.
 */

/** The factor columns of a line: one unit is `unitNum / unitDen` stock units; none is the stock unit. */
export interface UnitFactors {
  unitNum: number | null;
  unitDen: number | null;
}

/** A unit as the answers name it, with its factor. */
export type NamedUnit = UnitFactors & { unit: string | null };

/** The factor columns of a stored row. */
export const factorsOf = (row: { unit_num?: number | null | undefined; unit_den?: number | null | undefined }): UnitFactors => ({ unitNum: row.unit_num ?? null, unitDen: row.unit_den ?? null });
export const namedUnit = (unit: string | null | undefined, factors: UnitFactors): NamedUnit => ({ unit: unit ?? null, unitNum: factors.unitNum, unitDen: factors.unitDen });
export const stockUnitNamed = (unit: string | null | undefined): NamedUnit => ({ unit: unit ?? null, unitNum: null, unitDen: null });

/** A line as far as its unit goes: the article and its factors. */
export interface UnitOf extends UnitFactors {
  itemId: string | null;
}

export function factorOf(u: UnitFactors): [bigint, bigint] {
  return u.unitNum !== null && u.unitDen !== null ? [BigInt(u.unitNum), BigInt(u.unitDen)] : [1n, 1n];
}

/** Whether two lines count in one unit: the same factor, or two articles (no common unit to convert into). */
export function sameFactor(a: UnitOf, b: UnitOf): boolean {
  if (a.itemId === null || a.itemId !== b.itemId) return true;
  const [an, ad] = factorOf(a);
  const [bn, bd] = factorOf(b);
  return an * bd === bn * ad;
}

/** `num / den` rounded half away from zero (`den` positive). */
export function roundedRatio(num: bigint, den: bigint): bigint {
  const negative = num < 0n;
  const abs = negative ? -num : num;
  const n = (abs * 2n + den) / (den * 2n);
  return negative ? -n : n;
}

/** The price per `to` unit of a price per `from` unit, and whether it is exact to the Rappen. */
export function priceInUnit(priceMinor: number, from: UnitFactors, to: UnitFactors): { priceMinor: number; exact: boolean } {
  const [fromNum, fromDen] = factorOf(from);
  const [toNum, toDen] = factorOf(to);
  const num = BigInt(priceMinor) * fromDen * toNum;
  const den = fromNum * toDen;
  return { priceMinor: Number(roundedRatio(num, den)), exact: num % den === 0n };
}

/** What `quantityMilli` at a price per `from` unit costs in Rappen, rounded once at the end. `quantityMilli` counts `to` units. */
export function amountInUnit(quantityMilli: number, priceMinor: number, from: UnitFactors, to: UnitFactors): number {
  const [fromNum, fromDen] = factorOf(from);
  const [toNum, toDen] = factorOf(to);
  return Number(roundedRatio(BigInt(quantityMilli) * BigInt(priceMinor) * fromDen * toNum, 1000n * fromNum * toDen));
}

/** Whether `line` costs what `source` costs, each in its own unit: equal, or exactly the converted price of the source. */
export function samePriceAcrossUnits(line: UnitOf & { priceMinor: number }, source: UnitOf & { priceMinor: number }): boolean {
  if (sameFactor(line, source)) return line.priceMinor === source.priceMinor;
  return line.priceMinor === priceInUnit(source.priceMinor, source, line).priceMinor;
}

/** A quantity in thousandths as an exact fraction. */
export interface Exact {
  num: bigint;
  den: bigint;
}

export const NOTHING: Exact = { num: 0n, den: 1n };

const gcd = (a: bigint, b: bigint): bigint => {
  let [x, y] = [a < 0n ? -a : a, b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x === 0n ? 1n : x;
};

/** The factor of another unit in one spelling; null in the article's own. Two lines with different words count in different units. */
export function factorWord(unitNum?: number | null, unitDen?: number | null): string | null {
  const [num, den] = factorOf({ unitNum: unitNum ?? null, unitDen: unitDen ?? null });
  const by = gcd(num, den);
  return num === den ? null : `${num / by}/${den / by}`;
}

export function addExact(a: Exact, b: Exact): Exact {
  const num = a.num * b.den + b.num * a.den;
  const den = a.den * b.den;
  const by = gcd(num, den);
  return { num: num / by, den: den / by };
}

export const whole = (milli: number): Exact => ({ num: BigInt(milli), den: 1n });
export const lessExact = (a: Exact, b: Exact): Exact => addExact(a, { num: -b.num, den: b.den });
export const isMore = (a: Exact, b: Exact): boolean => a.num * b.den > b.num * a.den;

/** What a quantity in thousandths costs at a price per one, in Rappen, rounded once. */
export const valueOf = (quantity: Exact, priceMinor: number): number => Number(roundedRatio(quantity.num * BigInt(priceMinor), quantity.den * 1000n));

/** Rounded down (never up) to whole thousandths; a negative one down as well. */
export function floorMilli(a: Exact): number {
  const q = a.num / a.den;
  return Number(a.num % a.den !== 0n && a.num < 0n ? q - 1n : q);
}

/** Rounded up to whole thousandths. */
export const ceilMilli = (a: Exact): number => -floorMilli({ num: -a.num, den: a.den });

/** `quantityMilli` of `line` counted in the unit of `source`, exactly. */
export function exactInUnit(line: UnitOf & { quantityMilli: number }, source: UnitOf): Exact {
  if (sameFactor(line, source)) return whole(line.quantityMilli);
  const [num, den] = factorOf(line);
  const [sourceNum, sourceDen] = factorOf(source);
  return addExact(NOTHING, { num: BigInt(line.quantityMilli) * num * sourceDen, den: den * sourceNum });
}

/** A quantity counted in the unit of `source` as thousandths of the stock unit; null when it is no whole number of them. */
export function inStockUnit(quantity: Exact, source: UnitFactors): number | null {
  const [num, den] = factorOf(source);
  const n = quantity.num * num;
  const d = quantity.den * den;
  return n % d === 0n ? Number(n / d) : null;
}

/** One price carried from a unit into another, as the answers name it. */
export interface ConvertedPrice {
  fromUnit: string | null;
  toUnit: string | null;
  beforeMinor: number;
  afterMinor: number;
  exact: boolean;
  /** What the line costs more (or less) than at the price per `fromUnit`, in Rappen: 0 when the conversion is exact. */
  differenceMinor: number;
}

/** `quantityMilli` counts `to` units. */
export function convertedPrice(quantityMilli: number, priceMinor: number, from: NamedUnit, to: NamedUnit): ConvertedPrice {
  const { priceMinor: afterMinor, exact } = priceInUnit(priceMinor, from, to);
  const own = Number(roundedRatio(BigInt(quantityMilli) * BigInt(afterMinor), 1000n));
  return { fromUnit: from.unit, toUnit: to.unit, beforeMinor: priceMinor, afterMinor, exact, differenceMinor: exact ? 0 : own - amountInUnit(quantityMilli, priceMinor, from, to) };
}

/** The warning naming every price a conversion had to round: both prices and what the line costs more or less by it. */
export function priceRounded(lines: readonly ConvertedPrice[]): { code: 'price_rounded'; lines: ConvertedPrice[]; count: number }[] {
  const rounded = lines.filter((l) => !l.exact);
  return rounded.length === 0 ? [] : [{ code: 'price_rounded', lines: rounded, count: rounded.length }];
}
