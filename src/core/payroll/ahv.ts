/**
 * Q04 lo-emp-ahv-check: the AHV number (AHVN13) check, a pure validator.
 *
 * The 13-digit social security number is `756.XXXX.XXXX.XC`: the country prefix 756, nine digits and an
 * EAN-13 check digit C (weights 1 and 3 alternating from the left, C = (10 - sum mod 10) mod 10). Dots
 * and spaces are formatting and are ignored.
 *
 * OWNERSHIP. Area 10 owns the refusal at the person record (sp-emp-ahv-check, `invalid_ahv` in
 * `src/core/hr/employees.ts`); no validator existed in `src/core/hr` when Q04 was built, so this one
 * lives in the payroll module and Q04 only FLAGS a number (the profile read and the hand-off export say
 * `ahvCheck`). Area 10 may import `isValidAhv13` from here rather than writing a second one.
 */

export type AhvCheck = 'valid' | 'invalid' | 'missing';

/** The digits of an AHV number with its formatting removed, or null when anything else is in it. */
function ahvDigits(raw: string): string | null {
  const compact = raw.replace(/[.\s]/g, '');
  return /^\d{13}$/.test(compact) ? compact : null;
}

/** The EAN-13 check digit of the first twelve digits. */
export function ean13CheckDigit(first12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

/** Is this a well-formed AHV number: 756, thirteen digits, a matching check digit? */
export function isValidAhv13(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const digits = ahvDigits(raw);
  if (digits === null || !digits.startsWith('756')) return false;
  return ean13CheckDigit(digits.slice(0, 12)) === Number(digits[12]);
}

/** The three-state check the profile read and the export carry. */
export function ahvCheckOf(raw: string | null | undefined): AhvCheck {
  if (raw === null || raw === undefined || raw.trim() === '') return 'missing';
  return isValidAhv13(raw) ? 'valid' : 'invalid';
}
