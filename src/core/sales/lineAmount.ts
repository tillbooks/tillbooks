/**
 * WHAT A SALES LINE COMES TO: the one place that multiplies the quantity of a line by its price (spec D04 §4.10).
 *
 * Quotes, orders, invoices, credits, recurring templates, delivery slips, deals, billed hours and the Studio ask here, so a
 * line cannot come to one amount on the page and to another in the ledger. `test/sales/line-amount-walk.test.mjs` reads the
 * source and fails on a second multiplication.
 *
 * A leaf beside `unitMath.ts`, as `apportion.ts` is: the Studio imports the engine's own arithmetic.
 */
import { addExact, isMore, lessExact, NOTHING, roundedRatio, valueOf, whole, type Exact } from './unitMath.js';

/** `quantity (thousandths) × unit price` in whole Rappen, rounded once, half away from zero. */
export function lineGross(quantityMilli: number, unitPriceMinor: number): number {
  const scaled = quantityMilli * unitPriceMinor;
  return scaled < 0 ? -Math.round(-scaled / 1000) : Math.round(scaled / 1000);
}

/**
 * A DISCOUNT TYPED ON ONE LINE (D04.3a, §4.10). It comes off the line's amount, never off its unit price.
 *  - `percent`: `value` in basis points, 1 to 10'000.
 *  - `amount`: `value` Rappen for the whole line, whatever its quantity. `qty` is null on a document line; on an order line it
 *    is the quantity the amount was agreed for, so parts of the line can share it.
 *  - `amount_grows`: `value` Rappen typed for the quantity `qty`; every piece carries its share.
 */
export type DiscountKind = 'percent' | 'amount' | 'amount_grows';
export interface LineDiscount {
  kind: DiscountKind;
  value: number;
  /** Thousandths of the line's own unit. */
  qty: number | null;
}

const ratio = (num: bigint, den: bigint): number => Number(roundedRatio(num, den));

/** `amount × part / of` rounded once, half away from zero. */
const share = (amount: number, part: Exact, of: Exact): number => (of.num === 0n ? 0 : ratio(BigInt(amount) * part.num * of.den, part.den * of.num));

const percentOf = (gross: number, bp: number): number => ratio(BigInt(gross) * BigInt(bp), 10_000n);

/** What comes off a line of a document or of a draft order, in Rappen. It can be above the line's amount: `aboveLine` asks. */
export function lineDiscount(quantityMilli: number, unitPriceMinor: number, discount: LineDiscount | null): number {
  if (discount === null) return 0;
  if (discount.kind === 'percent') return percentOf(lineGross(quantityMilli, unitPriceMinor), discount.value);
  if (discount.kind === 'amount') return discount.value;
  return share(discount.value, whole(quantityMilli), whole(discount.qty ?? 0));
}

/** What the line comes to: quantity × price, less its discount. */
export function lineNet(quantityMilli: number, unitPriceMinor: number, discount: LineDiscount | null): number {
  return lineGross(quantityMilli, unitPriceMinor) - lineDiscount(quantityMilli, unitPriceMinor, discount);
}

/** Whether an amount is more than the line costs (or the line costs nothing to take it from). A percent never is. */
export function aboveLine(quantityMilli: number, unitPriceMinor: number, discount: LineDiscount | null): boolean {
  if (discount === null || discount.kind === 'percent') return false;
  return quantityMilli === 0 || lineDiscount(quantityMilli, unitPriceMinor, discount) > lineGross(quantityMilli, unitPriceMinor);
}

/** An order line as far as its amount goes, `qty` in thousandths of its own unit; exactly, where the whole is itself a part. */
export interface OrderAmount {
  qty: number | Exact;
  unitPriceMinor: number;
  discount: LineDiscount | null;
}
/** What stands billed of it: the quantity on live links less issued credits, and the parts of the net those links used. */
export interface BilledSoFar {
  qty: Exact;
  netMinor: number;
}

const all = (line: Pick<OrderAmount, 'qty'>): Exact => (typeof line.qty === 'number' ? whole(line.qty) : line.qty);

/** `f(x)` of §4.10 point 3: what the first `x` of an order line come to. Never falls, and grows by no more than the gross. */
export function agreedFor(line: Pick<OrderAmount, 'unitPriceMinor' | 'discount'>, x: Exact, over?: Exact): number {
  const gross = valueOf(x, line.unitPriceMinor);
  const d = line.discount;
  if (d === null) return gross;
  if (d.kind === 'percent') return gross - percentOf(gross, d.value);
  const agreed = over ?? whole(d.qty ?? 0);
  if (d.kind === 'amount') return gross - share(d.value, isMore(x, agreed) ? agreed : x, agreed);
  return Math.max(0, gross - share(d.value, x, agreed));
}

/** An exact whole is the quantity its own amount counts for. */
const overOf = (line: OrderAmount): Exact | undefined => (typeof line.qty === 'number' ? undefined : line.qty);

/** What is left of the order line's quantity, never below nothing. */
const leftOf = (line: OrderAmount, billed: Exact): Exact => {
  const left = lessExact(all(line), billed);
  return left.num < 0n ? NOTHING : left;
};

/** What the order line comes to with the parts that stand: `f(Q)`, held between what is billed and that plus the rest at full price. */
export function orderNet(line: OrderAmount, billed: BilledSoFar): number {
  const most = billed.netMinor + valueOf(leftOf(line, billed.qty), line.unitPriceMinor);
  return Math.max(billed.netMinor, Math.min(most, agreedFor(line, all(line), overOf(line))));
}

/** The net of a new part over `quantity`: what it adds to the sum, and the rest to the Rappen when nothing stays open after it. */
export function nextPart(line: OrderAmount, billed: BilledSoFar, quantity: Exact): number {
  const open = orderNet(line, billed) - billed.netMinor;
  const left = leftOf(line, billed.qty);
  const after = lessExact(left, quantity);
  if (after.num <= 0n) return open;
  const least = Math.max(0, open - valueOf(after, line.unitPriceMinor));
  const most = Math.min(valueOf(quantity, line.unitPriceMinor), open);
  const upTo = lessExact(all(line), after);
  return Math.min(most, Math.max(least, agreedFor(line, upTo, overOf(line)) - billed.netMinor));
}

/** The price of one unit an amount comes to, and whether it divides to the Rappen. 0.00 at a quantity of 0. */
export function pricePerUnit(amountMinor: number, quantityMilli: number): { priceMinor: number; exact: boolean } {
  if (quantityMilli === 0) return { priceMinor: 0, exact: true };
  const [num, den] = [BigInt(amountMinor) * 1000n, BigInt(quantityMilli)];
  return { priceMinor: ratio(num, den), exact: num % den === 0n };
}

/** `amount` in the proportion a net has to its gross: a cost or a value in another currency less its discount. 0 at a gross of 0. */
export function inProportion(amountMinor: number, netMinor: number, grossMinor: number): number {
  return grossMinor === 0 ? 0 : ratio(BigInt(amountMinor) * BigInt(netMinor), BigInt(grossMinor));
}

/** What a part billed at any day is worth less what stands billed: `f(billed + quantity) − S`, never below 0 nor above its gross. */
export function partAsAgreed(line: Pick<OrderAmount, 'unitPriceMinor' | 'discount'>, billed: BilledSoFar, quantity: Exact): number {
  return Math.max(0, Math.min(valueOf(quantity, line.unitPriceMinor), agreedFor(line, addExact(billed.qty, quantity)) - billed.netMinor));
}

/** The amount agreed for a part of a line's quantity, for a copy of that part: an amount for `of` pieces, shared. */
export function amountFor(discount: LineDiscount, quantityMilli: number): number {
  const of = discount.qty ?? quantityMilli;
  return of <= quantityMilli ? discount.value : share(discount.value, whole(quantityMilli), whole(of));
}

/**
 * The discount of an invoice line that bills a part of an order line: the part itself in the order's unit. In another unit
 * the price was rounded, so the line takes its own gross in the proportion the part has to the part's gross.
 */
export function partDiscount(lineGrossMinor: number, partNetMinor: number, partGrossMinor: number, sameUnit: boolean): number {
  if (sameUnit) return lineGrossMinor - partNetMinor;
  return partGrossMinor === 0 ? 0 : lineGrossMinor - inProportion(lineGrossMinor, partNetMinor, partGrossMinor);
}
