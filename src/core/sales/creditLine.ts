/**
 * What a line of a Gutschrift gives back: goods, or only money. It is STATED when the credit is made and never guessed
 * from figures that happen to be equal (critic r3, M1: 0.998 kg at 1.20 is 1.20 in money, which is also the price).
 *
 * A credit of a quantity copies the invoice line, so its price is from there (`price_origin` `source`). A credit of an
 * amount writes each line's share of the money as one unit (`typed`): a sum, not a quantity.
 */
export interface CreditedLine {
  quantityMilli: number;
  unitPriceMinor: number;
}

/** Does this credit line give its quantity back? `billed` is the invoice line it names. */
export function creditsQuantity(credit: CreditedLine & { priceOrigin: string | null | undefined }, billed: CreditedLine): boolean {
  if (credit.priceOrigin != null) return credit.priceOrigin === 'source';
  // Written before the column: the invoice's own price, and no more than was billed, or it can not have been a quantity.
  return credit.unitPriceMinor === billed.unitPriceMinor && credit.quantityMilli <= billed.quantityMilli;
}

/**
 * SQL: how much of the invoice line's money a credit line stands for. After a Skonto a line credited to its last piece gives
 * back less money than was billed (US-A13.10), and `skonto_minor` holds the rest. Whoever asks whether a line was given back
 * whole, or what of it still stands, reads this; what was credited in money is `line_total_minor`.
 */
export const givenBackSql = (line: string): string => `(ABS(${line}.line_total_minor) + COALESCE(${line}.skonto_minor, 0))`;
