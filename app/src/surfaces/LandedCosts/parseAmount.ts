/**
 * D236 ek-line-comma: a de-CH amount as the person types it, to integer minor units. "12,50" and "12.50"
 * are both 12.50; the Swiss apostrophe (and a space or a right single quote) groups thousands, so
 * "1'234,50" is 1234.50. `Number.parseFloat` used to read "12,50" as 12.
 *
 * TODO(D236): replace with the shared de-CH decimal parser once agent PO's `app/src/lib` helper lands
 * (the Studio's one money input); this local copy exists only so this surface stops misreading commas now.
 *
 * Exact: the digits are split on the decimal mark and joined as integers, so no float decides a Rappen.
 * Anything that is not a plain positive-or-zero amount with at most `decimals` places returns null.
 */
export function parseAmountCh(text: string, decimals = 2): number | null {
  const cleaned = text.trim().replace(/['’\s]/g, '');
  if (cleaned === '') return null;
  const m = /^(\d+)(?:[.,](\d*))?$/.exec(cleaned);
  if (m === null) return null;
  const whole = m[1] as string;
  const frac = m[2] ?? '';
  if (frac.length > decimals) return null;
  const scale = 10 ** decimals;
  const value = Number(whole) * scale + (frac === '' ? 0 : Number(frac.padEnd(decimals, '0')));
  return Number.isSafeInteger(value) ? value : null;
}

/** A decimal rate or share as typed ("0,9412" or "0.9412"), normalised to a dot string, or null. */
export function normaliseDecimalCh(text: string): string | null {
  const cleaned = text.trim().replace(/['’\s]/g, '');
  if (!/^\d+(?:[.,]\d+)?$/.test(cleaned)) return null;
  return cleaned.replace(',', '.');
}
