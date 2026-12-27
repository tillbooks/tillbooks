/**
 * D253: THE FAKE VALUES a masked environment copy writes, one generator per copy.
 *
 * KEYING (`copies.pseudonym_key`):
 *   - `value` (the default): a fake is derived from the NORMALISED real value under a secret random salt made
 *     for this copy (`newCopySalt`, never written into the copy). The same real value maps to the same fake in
 *     every column of every table of one copy, so joins hold (an IBAN on a bank profile, its change log and a
 *     payment item; a garnished share paying the employee's own account; a `iban:<IBAN>` counterparty key).
 *     Without the salt a fake cannot be checked against a guessed real value, and two copies share no fake.
 *   - `row`: a fake is derived from the row and the value under the same secret salt, so two equal values in two
 *     rows get two fakes while a key derived from a value of its own row shares its fake (D259; before D253 it was
 *     an unkeyed hash of the row, the same on every copy).
 *
 * SHAPES. Every fake is in the shape the engine parses, and none is a real value by construction where a free
 * range exists:
 *   - IBAN: a valid ISO 13616 CH IBAN with an IID in 20000 to 29999. No institution of the Swiss bank master
 *     holds an IID in 10000 to 29999: SIX bank master v3
 *     (https://api.six-group.com/api/epcd/bankmaster/v3/bankmaster.json, validOn 2026-11-30, 1164 entries, IIDs
 *     100 to 89216, fetched 27.11.2026). It avoids the QR-IID range 30000 to 31999 (a test IBAN is never a QR-IBAN)
 *     and PostFinance's 09000, which the D252 range 09000 to 09999 included. Re-check against the current bank
 *     master on a change.
 *   - UID: `CHE-` plus nine digits, the first 1 to 9, the ninth the mod-11 check digit of the first eight with the
 *     weights 5 4 3 2 7 6 5 4 (eCH-0097; the eCH-0217 export checks it, `ech0217.ts uidCheckDigitValid`). A UID has
 *     no test range, so a synthetic UID may be one the register issued; it names no data of that company.
 *   - AHV number (`copies.ahv_numbers`): `blank` (default) writes none; `synthetic` writes a valid AHVN13 (756, nine
 *     digits, the EAN-13 check digit `normaliseAhv` requires). There is no test range either: a synthetic number may
 *     be a real person's, which is why blank is the default.
 *   - e-mail `@example.invalid` (RFC 2606), phone `+41 00 ...` (no Swiss number starts 00 after the country code),
 *     web domain `.example.invalid`, invented street and town names, a 4-digit postal code, country CH.
 */

import { normalizeText } from '../text/normalize.js';
import { createHmac, randomBytes } from 'node:crypto';

import { normalisedName } from '../banking/bankProposals.js';

/** A domain tag of the `row` keying (mixed into its HMAC under the copy's secret salt). */
export const ROW_PSEUDONYM_SALT = 'till.landscape.pseudonym.v1';

export type PseudonymKey = 'value' | 'row';
export type AhvMode = 'blank' | 'synthetic';

/** A fresh secret salt for one copy (32 random bytes, hex). Held in memory for the copy, never stored. */
export function newCopySalt(): string {
  return randomBytes(32).toString('hex');
}

/** The test-IBAN IID range (inclusive start, size): 20000 to 29999. */
export const TEST_IBAN_IID_START = 20000;
export const TEST_IBAN_IID_SIZE = 10000;

/** ISO 7064 mod 97-10 over a numericised IBAN string, piecewise so no BigInt is needed. */
function mod97(numeric: string): number {
  let remainder = 0;
  for (let i = 0; i < numeric.length; i += 7) remainder = Number(`${remainder}${numeric.slice(i, i + 7)}`) % 97;
  return remainder;
}

function ibanNumeric(s: string): string {
  let out = '';
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    out += code >= 65 && code <= 90 ? String(code - 55) : ch;
  }
  return out;
}

/** Validate an IBAN: rearrange, numericise, mod 97 must equal 1. */
export function ibanIsValid(iban: string): boolean {
  const s = iban.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]+$/.test(s) || s.length < 5) return false;
  return mod97(ibanNumeric(s.slice(4) + s.slice(0, 4))) === 1;
}

/** A valid CH IBAN from a hex digest: IID 20000-29999, a 12-digit account. */
export function chIbanFromDigest(hex: string): string {
  const iid = String(TEST_IBAN_IID_START + (parseInt(hex.slice(0, 8), 16) % TEST_IBAN_IID_SIZE));
  const acct = String(parseInt(hex.slice(8, 20), 16)).padStart(15, '0').slice(-12);
  const bban = `${iid}${acct}`;
  const check = 98 - mod97(ibanNumeric(`${bban}CH00`));
  return `CH${String(check).padStart(2, '0')}${bban}`;
}

/** The weights of the UID check digit (eCH-0097). */
const UID_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4] as const;

/** The mod-11 check digit of eight UID digits, or null when the remainder is 10 (no such UID is issued). */
export function uidCheckDigit(eight: string): number | null {
  let sum = 0;
  for (let i = 0; i < 8; i += 1) sum += (UID_WEIGHTS[i] as number) * Number(eight[i]);
  const r = (11 - (sum % 11)) % 11;
  return r === 10 ? null : r;
}

/** A check-digit-valid UID `CHE-###.###.###` from a hex digest, first digit 1 to 9. */
export function uidFromDigest(hex: string): string {
  const n = parseInt(hex.slice(0, 10), 16);
  let eight = `${1 + (n % 9)}${String(Math.floor(n / 9) % 10_000_000).padStart(7, '0')}`;
  let check = uidCheckDigit(eight);
  // A remainder of 10 is no UID: step the last digit until one is (at most a few steps).
  while (check === null) {
    eight = `${eight.slice(0, 7)}${(Number(eight[7]) + 1) % 10}`;
    check = uidCheckDigit(eight);
  }
  const d = `${eight}${check}`;
  return `CHE-${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}`;
}

/** A valid AHVN13 `756.XXXX.XXXX.XX` (EAN-13 check digit) from a hex digest. */
export function ahvFromDigest(hex: string): string {
  const d = `756${String(parseInt(hex.slice(0, 10), 16) % 1_000_000_000).padStart(9, '0')}`;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(d[i]) * (i % 2 === 0 ? 1 : 3);
  const full = `${d}${(10 - (sum % 10)) % 10}`;
  return `${full.slice(0, 3)}.${full.slice(3, 7)}.${full.slice(7, 11)}.${full.slice(11)}`;
}

const STREET_STEMS = ['Muster', 'Beispiel', 'Probe', 'Test', 'Vorlage', 'Platzhalter', 'Entwurf', 'Modell'] as const;
const STREET_KINDS = ['strasse', 'weg', 'gasse', 'platz', 'rain', 'matt'] as const;
const TOWNS = ['Musterwil', 'Beispielberg', 'Testingen', 'Probau', 'Musterhofen', 'Vorlagendorf', 'Entwurfikon', 'Modellstetten'] as const;

/** The normalised form a value is keyed on, per family, so spelling variants of one value share a fake. */
function normalised(family: string, value: string): string {
  // D253 M4: an idempotency key is matched byte for byte by the store, so it is keyed exactly.
  if (family === 'idempotency') return value;
  const v = normalizeText(value, 'NFC').trim().replace(/\s+/g, ' ');
  switch (family) {
    case 'name':
      // D253 m2: the name family is keyed the way the bank ladder keys a counterparty (`name:<normalisedName>`), so the
      // raw name on a line and the stored key of its standard take the same fake, and the masked line finds its rule.
      return normalisedName(v) ?? v;
    case 'iban':
      return v.replace(/\s+/g, '').toUpperCase();
    case 'taxid':
      // `CHE-123.456.789`, `CHE123456789 MWST` and `CHE-123.456.789 TVA` are one company.
      return v.toUpperCase().replace(/(?<!\s)\s*(MWST|TVA|IVA)\s*$/, '').replace(/[^A-Z0-9]/g, '');
    case 'ahv':
      return v.replace(/\D/g, '');
    case 'email':
      return v.toLowerCase();
    default:
      return v;
  }
}

/** Where a cell sits, for `row` keying, and what it holds, for `value` keying. */
export interface Cell {
  readonly rowKey: string;
  readonly value: string;
}

export class Pseudonyms {
  readonly mode: PseudonymKey;
  readonly ahvMode: AhvMode;
  private readonly salt: string;

  constructor(opts: { mode: PseudonymKey; salt: string; ahvMode: AhvMode }) {
    this.mode = opts.mode;
    this.salt = opts.salt;
    this.ahvMode = opts.ahvMode;
  }

  /** The 64-hex digest a fake of `family` is drawn from. */
  digest(family: string, cell: Cell): string {
    if (this.mode === 'value') {
      return createHmac('sha256', this.salt).update(`${family}\u0000${normalised(family, cell.value)}`).digest('hex');
    }
    // Code critic r1 minor 3: per ROW and VALUE, so a key derived from a value of its own row (an `entry_key` from its
    // `entry_ref`) takes the same fake, and two different values of one row (a first and a last name) two fakes. Keyed
    // with the copy's secret salt (security review): a real value never enters an unkeyed hash, so no fake can be
    // checked against a guessed value.
    return createHmac('sha256', this.salt).update(`${ROW_PSEUDONYM_SALT}\u0000${family}\u0000${cell.rowKey}\u0000${normalised(family, cell.value)}`).digest('hex');
  }

  private int(family: string, cell: Cell, mod: number): number {
    return parseInt(this.digest(family, cell).slice(0, 8), 16) % mod;
  }

  name(cell: Cell): string {
    return `Muster ${this.digest('name', cell).slice(0, 10).toUpperCase()}`;
  }

  email(cell: Cell): string {
    return `kontakt.${this.digest('email', cell).slice(0, 10)}@example.invalid`;
  }

  /** The street NAME alone (no number). Keyed on the street value, so one real street keeps one fake. */
  street(cell: Cell): string {
    const h = this.digest('street', cell);
    return `${STREET_STEMS[parseInt(h.slice(0, 4), 16) % STREET_STEMS.length]}${STREET_KINDS[parseInt(h.slice(4, 8), 16) % STREET_KINDS.length]}`;
  }

  /** A house number; never the real one (a fake that would equal it steps to the next). */
  houseNo(cell: Cell): string {
    const n = 1 + this.int('house', cell, 199);
    return String(String(n) === cell.value.trim() ? (n % 199) + 1 : n);
  }

  /** A 4-digit postal code; never the real one. */
  zip(cell: Cell): string {
    const n = 1000 + this.int('zip', cell, 9000);
    return String(String(n) === cell.value.trim() ? 1000 + ((n - 999) % 9000) : n);
  }

  town(cell: Cell): string {
    return TOWNS[this.int('town', cell, TOWNS.length)] as string;
  }

  /** One address line, `Musterweg 12` (a street with its number in one field). */
  streetLine(cell: Cell): string {
    return `${this.street(cell)} ${this.houseNo(cell)}`;
  }

  /** A multi-line postal address typed as text: the street line, then the postal code and town. */
  addressLines(cell: Cell): string {
    return `${this.streetLine(cell)}\n${this.zip(cell)} ${this.town(cell)}`;
  }

  iban(cell: Cell): string {
    return chIbanFromDigest(this.digest('iban', cell));
  }

  uid(cell: Cell): string {
    return uidFromDigest(this.digest('taxid', cell));
  }

  /** A MWST number: the UID of the same company plus ` MWST` (`CHE-...` keys both alike). */
  mwst(cell: Cell): string {
    return `${this.uid(cell)} MWST`;
  }

  /** The AHV number under `copies.ahv_numbers`: null (blank) or a valid synthetic AHVN13. */
  ahv(cell: Cell): string | null {
    return this.ahvMode === 'blank' ? null : ahvFromDigest(this.digest('ahv', cell));
  }

  phone(cell: Cell): string {
    const d = String(this.int('phone', cell, 10_000_000)).padStart(7, '0');
    return `+41 00 ${d.slice(0, 3)} ${d.slice(3, 5)} ${d.slice(5)}`;
  }

  domain(cell: Cell): string {
    return `shop-${this.digest('domain', cell).slice(0, 8)}.example.invalid`;
  }

  /**
   * A birth date: a year one to three years off the real one (so the age stays roughly where payroll's age brackets
   * put it, but no part of the date is the real one), a month and day drawn from the digest.
   */
  birthDate(cell: Cell): string {
    const real = /^\d{4}/.test(cell.value) ? Number(cell.value.slice(0, 4)) : 1980;
    const shift = [-3, -2, -1, 1, 2, 3][this.int('birth-y', cell, 6)] as number;
    const day = this.int('birth', cell, 28) + 1;
    const month = this.int('birth-m', cell, 12) + 1;
    return `${real + shift}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  /** Free text: a token that keeps no word of the source. */
  text(cell: Cell): string {
    return `[redigiert ${this.digest('text', cell).slice(0, 16)}]`;
  }

  /** A pick from a fixed list (an enum value that is itself personal, such as a civil status). */
  pick<T>(family: string, cell: Cell, list: readonly T[]): T {
    return list[this.int(family, cell, list.length)] as T;
  }

  /**
   * D253 rebuild v2: a FIXED-LENGTH TOKEN for a replaced id, reference, code or key: `prefix` plus `hexLen` hex digits
   * of the cell's digest (64 bits by default, so a UNIQUE index sees no collision in any real book). Nothing of the
   * original survives, not even its length or separators.
   */
  token(family: string, cell: Cell, prefix: string, hexLen = 16, upper = true): string {
    const hex = this.digest(`token:${family}`, cell).slice(0, hexLen);
    return `${prefix}${upper ? hex.toUpperCase() : hex}`;
  }

  /** A replaced id: `ext_<uuid>` drawn from the digest, so it still has an engine id's shape and joins hold. */
  idToken(cell: Cell): string {
    const h = this.digest('token:id', cell);
    return `ext_${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  /**
   * D253 rebuild: a DIGEST RE-KEYED under the copy's secret salt (value keying): lowercase hex stays lowercase hex of
   * the same length, uppercase hex uppercase; anything else (a "hash" that is not one) becomes 64 hex digits. Equal
   * digests stay equal inside one copy, and no fake can be checked against a guessed input.
   */
  rekey(family: string, cell: Cell): string {
    const v = cell.value;
    const isHex = /^[0-9a-f]+$/.test(v) || /^[0-9A-F]+$/.test(v);
    const len = isHex ? v.length : 64;
    let hex = '';
    for (let i = 0; hex.length < len; i += 1) hex += createHmac('sha256', this.digest(`rekey:${family}`, cell)).update(String(i)).digest('hex');
    const fake = hex.slice(0, len);
    return isHex && /[A-F]/.test(v) ? fake.toUpperCase() : fake;
  }
}
