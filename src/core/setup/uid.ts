/**
 * The Swiss company number (UID): one reading of what a person types, and one check digit.
 *
 * The ninth digit is a mod-11 check digit over the first eight, weighted 5,4,3,2,7,6,5,4. A remainder of 10 means the
 * prefix can never carry one, so no such UID was ever issued. Verified against two UIDs of the public register before it
 * was relied on (see `vat/ech0217.ts`, which refuses the VAT file on the same rule).
 */
const UID_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4] as const;

/** `CHE123456788` (letters and digits only): does its last digit fit? */
export function uidCheckDigitValid(uid: string): boolean {
  const digits = uid.slice(3);
  // No UID starts with 0 (eCH-0097; the VAT file refuses one).
  if (!/^[1-9]\d{8}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 8; i += 1) sum += UID_WEIGHTS[i]! * Number(digits[i]);
  const remainder = 11 - (sum % 11);
  if (remainder === 10) return false;
  return (remainder === 11 ? 0 : remainder) === Number(digits[8]);
}

/** «che 123 456 788 mwst» as `CHE-123.456.788`; null when it is not a UID at all. */
export function readUid(typed: string): string | null {
  const m = /^CHE[\s.\u2010-\u2013-]*(\d{3})[\s.\u2010-\u2013-]*(\d{3})[\s.\u2010-\u2013-]*(\d{3})(?:\s*(?:HR\/)?(?:MWST|TVA|IVA|VAT))?$/.exec(typed.trim().toUpperCase());
  return m === null ? null : `CHE-${m[1]}.${m[2]}.${m[3]}`;
}
