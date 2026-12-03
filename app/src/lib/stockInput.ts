/**
 * Swiss input for the stock screens (Lager Fix row lg-mv-input, 24.11.2026). One parser per kind, used
 * by "Lagerbestand", "Lagerbewegungen", "Bestandeskorrekturen" and "Inventur & Zyklus", so "1,5" and
 * "12,50" mean the same everywhere. Exact: digits are read as digits, never through a binary float.
 */

/**
 * A stock quantity in WHOLE units, the stock ledger's unit (lg-use-qty-unit, decision e15: no decimal
 * stock). Apostrophes and spaces are thousands separators; a leading minus only when `signed`. A
 * fraction ("1,5", "1.5") returns `null`, so the caller refuses it instead of booking 1.
 */
export function parseStockQty(raw: string, opts: { signed?: boolean } = {}): number | null {
  const cleaned = raw.trim().replace(/[\s']/g, '');
  const match = /^(-?)(\d+)$/.exec(cleaned);
  if (match === null) return null;
  if (match[1] === '-' && opts.signed !== true) return null;
  const n = Number(match[2]);
  if (!Number.isSafeInteger(n)) return null;
  return match[1] === '-' ? -n : n;
}

/**
 * A CHF amount ("12,50", "1'234.50", "7") into integer Rappen. `null` for an empty field and for
 * anything that is not a non-negative amount with at most two decimals.
 */
export function parseFrancsToMinor(raw: string): number | null {
  const cleaned = raw.trim().replace(/[\s']/g, '').replace(',', '.');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (match === null) return null;
  const whole = Number(match[1]);
  const rappen = Number((match[2] ?? '').padEnd(2, '0'));
  return whole * 100 + rappen;
}
