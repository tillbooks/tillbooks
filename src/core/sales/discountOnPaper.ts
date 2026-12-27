/**
 * HOW A DISCOUNT OF A LINE STANDS ON A PAPER (D04.3a, spec D04 §4.10 point 9): the sheet of an invoice, a quote and a credit,
 * an order confirmation, a delivery note with prices and the customer portal ask here, so they all follow
 * `documents.show_discount` the same way. A line without a discount comes out as it is. Pure, like the sheet that asks here.
 *
 *  - `column`: what comes off stands between price and amount, the amount is the net.
 *  - `row`: the line shows its amount before the discount, a row below it what comes off.
 *  - `price_only`: the unit price is the reduced one, about where it does not divide, and nothing says discount.
 */
import { lineGross, pricePerUnit } from './lineAmount.js';
import type { DiscountColumns } from './lineDiscount.js';
import type { SheetWords } from './sheet/words.js';

export type ShowDiscount = 'column' | 'row' | 'price_only';

/** What a paper says of a discount: a percent as its percent, an amount as what comes off this line. */
export interface PaperDiscount {
  percentBp: number | null;
  discountMinor: number;
}

/** The discount of a line whose amount is known, or undefined: none, or an amount whose share here is 0.00. */
export function paperDiscountOf(row: DiscountColumns, quantityMilli: number, unitPriceMinor: number, netMinor: number): PaperDiscount | undefined {
  if (row.discount_kind === null || row.discount_kind === undefined) return undefined;
  const discountMinor = lineGross(quantityMilli, unitPriceMinor) - netMinor;
  if (row.discount_kind === 'percent') return { percentBp: row.discount_value ?? 0, discountMinor };
  return discountMinor === 0 ? undefined : { percentBp: null, discountMinor };
}

export interface LineOnPaper {
  unitPriceMinor: number;
  /** The unit price is rounded: price times quantity does not give the amount. */
  about: boolean;
  /** The amount beside the line. Under `row` before its discount. */
  amountMinor: number;
  column: PaperDiscount | null;
  row: PaperDiscount | null;
}

export function lineOnPaper(show: ShowDiscount, line: { quantityMilli: number; unitPriceMinor: number; netMinor: number }, discount: PaperDiscount | undefined): LineOnPaper {
  const plain: LineOnPaper = { unitPriceMinor: line.unitPriceMinor, about: false, amountMinor: line.netMinor, column: null, row: null };
  if (discount === undefined) return plain;
  if (show === 'column') return { ...plain, column: discount };
  if (show === 'row') return { ...plain, amountMinor: line.netMinor + discount.discountMinor, row: discount };
  const { priceMinor, exact } = pricePerUnit(line.netMinor, line.quantityMilli);
  return { ...plain, unitPriceMinor: priceMinor, about: !exact };
}

/**
 * The prices of one line on the plain papers of an order (confirmation, proforma, delivery note), in the cells unit price,
 * [discount,] amount, and the row below it where the setting gives it one. `cells` says whether the paper has the column.
 */
export function plainPriceCells(show: ShowDiscount, cells: boolean, line: Parameters<typeof lineOnPaper>[1], discount: PaperDiscount | undefined, w: Pick<SheetWords, 'discount' | 'about'>, print: (minor: number) => string, percent: (bp: number) => string): { prices: string[]; below: [label: string, amount: string] | null } {
  const p = lineOnPaper(show, line, discount);
  const off = p.column === null ? '' : p.column.percentBp === null ? print(-p.column.discountMinor) : `-${percent(p.column.percentBp)}`;
  return {
    prices: [`${p.about ? `${w.about} ` : ''}${print(p.unitPriceMinor)}`, ...(cells ? [off] : []), print(p.amountMinor)],
    below: p.row === null ? null : [discountLabel(p.row, w, percent), print(-p.row.discountMinor)],
  };
}

/** «Rabatt 10 %», or «Rabatt» for an amount: the label of the row below a line. */
export const discountLabel = (d: PaperDiscount, w: Pick<SheetWords, 'discount'>, percent: (bp: number) => string): string => (d.percentBp === null ? w.discount : `${w.discount} ${percent(d.percentBp)}`);
