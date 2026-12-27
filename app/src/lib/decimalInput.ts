/**
 * D236 Einkauf (row ek-line-comma): the shared de-CH decimal input. "12,50", "12.50", "1'234.50" and "1 234,5" all
 * read as the same number, digit by digit (never through a binary float), so a price typed with a comma is never
 * cut to 12 the way `Number.parseFloat("12,50")` cuts it. Any Studio surface may reuse it (requisitions, landed cost,
 * supplier prices).
 *
 * Apostrophes, spaces and thin spaces are thousands separators; the one decimal mark is a comma or a point. Returns
 * `null` for an empty field and for anything that is not a non-negative number with at most `decimals` places.
 */

/** A non-negative decimal as an integer scaled by 10^decimals ("12,5" with 2 -> 1250). */
export function parseScaledDecimal(raw: string, decimals: number): number | null {
  const cleaned = raw.trim().replace(/[\s'’ ]/g, '');
  if (cleaned === '') return null;
  const match = /^(\d+)(?:[.,](\d*))?$/.exec(cleaned);
  if (match === null) return null;
  const frac = match[2] ?? '';
  if (frac.length > decimals) return null;
  const whole = Number(match[1]);
  const scaled = whole * 10 ** decimals + Number(frac.padEnd(decimals, '0') || '0');
  return Number.isSafeInteger(scaled) ? scaled : null;
}

/** An amount in a currency into integer minor units (Rappen): at most two decimals. */
export function parseAmountMinor(raw: string): number | null {
  return parseScaledDecimal(raw, 2);
}

/** A unit price into micro units (1 franc = 1'000'000): up to six decimals, the PO's price grain (e15). */
export function parseUnitPriceMicro(raw: string): number | null {
  return parseScaledDecimal(raw, 6);
}

/** A quantity into thousandths ("2,5" -> 2500): up to three decimals; zero is not a quantity. */
export function parseQtyMilli(raw: string): number | null {
  const milli = parseScaledDecimal(raw, 3);
  return milli === null || milli === 0 ? null : milli;
}

/** A micro price for an input field ("0.0465", "12.50"): two decimals at least, the rest only when they carry. */
export function formatUnitPriceMicro(micro: number): string {
  const whole = Math.floor(micro / 1_000_000);
  const frac = String(micro % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return `${whole}.${frac.padEnd(2, '0')}`;
}

/** The price of an order line as it is stated: `12.50`, `6.33 / 100`, `60.00 / Karton`. The exact price, never its Rappen. */
export function unitPriceText(l: { unitPriceRappen: number; unitPriceMicro?: number | null; priceUnit?: number; purchaseUnit?: string | null }): string {
  const per = [(l.priceUnit ?? 1) > 1 ? l.priceUnit : null, l.purchaseUnit].filter(Boolean).join(' ');
  return `${formatUnitPriceMicro(l.unitPriceMicro ?? l.unitPriceRappen * 10_000)}${per === '' ? '' : ` / ${per}`}`;
}

/** Thousandths for an input field (2500 -> "2.5", 3000 -> "3"). */
export function formatQtyMilli(milli: number): string {
  const whole = Math.floor(milli / 1000);
  const frac = String(milli % 1000).padStart(3, '0').replace(/0+$/, '');
  return frac === '' ? String(whole) : `${whole}.${frac}`;
}
