/**
 * Lohn L3, US-Q04.33: ONE LIMIT OVER ALL EMPLOYMENTS OF A PERSON IN THE SAME COMPANY. A ceiling (ALV, UVG) and the AHV
 * Freibetrag are given once per employer, so two employments share them; the parts always sum to the whole, to the
 * Rappen, also when one employment is corrected below zero; a whole below zero is left as it is (the run settles a
 * correction of an earlier month over the year). Pure: the limits are rows of the statutory table, the amounts come from the run (L5, L6).
 */

const total = (parts: readonly number[]): number => parts.reduce((n, x) => n + x, 0);

/** Split a ceiling over the employments in order (the first takes it first): the insured part of each. */
export function capAcross(basesMinor: readonly number[], capMinor: number): number[] {
  let over = Math.max(0, total(basesMinor) - Math.max(0, capMinor));
  const parts = [...basesMinor];
  for (let i = parts.length - 1; i >= 0 && over > 0; i--) {
    const cut = Math.min(Math.max(0, parts[i]!), over);
    parts[i] = parts[i]! - cut;
    over -= cut;
  }
  return parts;
}

/** Take a Freibetrag off the employments in order: the liable part of each, the Freibetrag used once. */
export function freibetragAcross(basesMinor: readonly number[], freibetragMinor: number): number[] {
  let free = Math.min(Math.max(0, freibetragMinor), Math.max(0, total(basesMinor)));
  return basesMinor.map((base) => {
    const part = Math.min(Math.max(0, base), free);
    free -= part;
    return base - part;
  });
}
