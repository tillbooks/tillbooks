/**
 * Lohn US-Q02.11 (li-run-rounding, slice L1): the one rounding function of the in-house payroll compute.
 *
 * Source, re-fetched 20.12.2026: Swissdec, Richtlinien für Lohndatenverarbeitung, Lohnstandard-CH (ELM), Version
 * 6.0.1, Ausgabe 25.11.2026, §5.1.1 Rundung: "Jede Berechnung innerhalb der Lohnverarbeitung ist grundsätzlich nach
 * kaufmännischer Regel der 5er-Rundung vorzunehmen. Ausnahmen sind z. B. internationale Unternehmen, welche aufgrund
 * der Abrechnung in Fremdwährungen keine Rundungen anwenden dürfen. Die Rundungsregeln müssen einheitlich und
 * nachvollziehbar sein." (https://swissdec.ch/document/share/488/b481b57f-e7af-409a-abf6-c4fc46142c3a)
 *
 * Commercial rounding: to the nearest 5 Rappen, a half (2.5 Rappen) away from zero, so a deduction rounds the same
 * as the matching addition. `one_rappen` (the key's second value) rounds to the Rappen instead, in the same order.
 *
 * PURE: no store, no settings read. The caller (the in-house compute, from L4) reads `payroll.rounding` and passes
 * it. The hand-off path (`payroll_net_pay` with `lines`) never calls this, so no hand-off output changes (D278).
 * Callers pass the exact amount as a rational in Rappen (numerator and denominator, e.g. base x rate in ppm over
 * 1'000'000), so no float ever decides a Rappen.
 */

export type PayrollRounding = 'five_rappen' | 'one_rappen';

export const PAYROLL_ROUNDINGS: readonly PayrollRounding[] = ['five_rappen', 'one_rappen'];

/** Half away from zero, of the integer division `num / den` (den > 0), in whole units. */
function divRoundHalfAway(num: bigint, den: bigint): bigint {
  const neg = num < 0n;
  const a = neg ? -num : num;
  const q = a / den;
  const r = a % den;
  const up = r * 2n >= den ? q + 1n : q;
  return neg ? -up : up;
}

/**
 * Round the exact Rappen amount `numerator / denominator` once, by `mode`. Returns integer Rappen.
 * Example: 433'333 Rappen x 5.3 % = 433333 x 53 / 1000 = 22'966.649 Rappen: `five_rappen` gives 22'965, `one_rappen`
 * 22'967. A half: 2.5 Rappen gives 5 (and -2.5 gives -5).
 */
export function roundPayroll(numerator: bigint | number, denominator: bigint | number, mode: PayrollRounding): number {
  const num = BigInt(numerator);
  const den = BigInt(denominator);
  if (den <= 0n) throw new RangeError('roundPayroll: denominator must be positive');
  if (mode === 'one_rappen') return Number(divRoundHalfAway(num, den));
  if (mode !== 'five_rappen') throw new RangeError(`roundPayroll: unknown mode ${String(mode)}`);
  return Number(divRoundHalfAway(num, den * 5n) * 5n);
}

/** Round an amount already in whole Rappen (an entered amount is never rounded: callers use this only for a computed one). */
export function roundPayrollRappen(rappen: number, mode: PayrollRounding): number {
  if (!Number.isInteger(rappen)) throw new RangeError('roundPayrollRappen: integer Rappen');
  return roundPayroll(rappen, 1, mode);
}
