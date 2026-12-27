/**
 * What a Bankkonto may be called and in which currency it may be held (ERP-ERRORS-2312, errors 5 and 8). Both reached the
 * register through an agent only: an account in «XYZ», and one whose name is a row of spaces.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';
import { TEXT_CURRENCIES } from './statementFacts.js';

/** Held at Swiss banks and missing from both sources below: the WIR codes and the metal accounts of ISO 4217 list one. */
const BANK_ONLY: ReadonlySet<string> = new Set(['CHE', 'CHW', 'XAG', 'XAU', 'XPD', 'XPT']);

/**
 * A currency that exists. The platform's own list (ICU: ISO 4217 with the currencies withdrawn lately, so an old book's
 * account still comes in), and beside it the list this repository holds, for a code the installed ICU does not know yet.
 */
let known: ReadonlySet<string> | undefined;
function exists(currency: string): boolean {
  known ??= new Set([...Intl.supportedValuesOf('currency'), ...TEXT_CURRENCIES, ...BANK_ONLY]);
  return known.has(currency);
}

export function refuseCurrency(currency: unknown): Err | null {
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency' });
  return exists(currency) ? null : err('invalid_input', { field: 'currency', reason: 'unknown_currency', currency });
}

/** Letters and signs by their class that print nothing: the ignorable ones (Hangul fillers), the blank braille cell, the null note head. */
const PRINTS_NOTHING = /[\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]/gu;

/** A name shows at least one letter, digit or sign: spaces of any kind and invisible characters alone are none. */
export function refuseBlankName(name: string): Err | null {
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(name.replace(PRINTS_NOTHING, '')) ? null : err('invalid_input', { field: 'name', reason: 'blank' });
}
