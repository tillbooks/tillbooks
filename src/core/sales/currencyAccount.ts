/**
 * D250: WHICH ACCOUNT A PAYMENT PART NAMES WHEN THE COMPANY PROFILE'S IBAN CANNOT CARRY THE INVOICE'S CURRENCY.
 *
 * The defect it closes: a Swiss company whose profile holds a QR-IBAN (the common case for CHF) could not issue a
 * EUR invoice from 14.11.2026 under the default `invoices.issue_without_payment_part = refuse`, even when the
 * book holds a EUR account with a plain CH IBAN. SIX IG QR-bill v2.4 (valid from 14 November 2026) allows a EUR
 * bill only as IBAN with a SCOR reference or IBAN with no reference; the QR-IBAN and the QRR reference are CHF
 * only. The issue writer read the profile IBAN alone, so the EUR account was never considered unless a person
 * typed `EUR=<id>` into `invoices.bank_account_by_currency` by hand.
 *
 * The rule (`invoices.currency_account_fallback`, default `use`): when the mapping names no account for the
 * currency AND the profile IBAN is a QR-IBAN that cannot carry this bill (a non-CHF bill from the cutover), the
 * payment part names the ONE active bank account held in the invoice's currency that can carry it. Nothing else
 * moves: a CHF bill, a bill the profile IBAN carries and a missing or broken profile IBAN (the preflight's
 * `needs_qr_iban`) are judged exactly as before. Two or more such accounts are not guessed between: the issue
 * meets the profile IBAN's own refusal, whose remedy names the mapping. `off` keeps the behaviour before D250
 * (the profile IBAN only).
 *
 * Dependency-free apart from the pure IBAN predicates, so the Studio's issue readiness imports this same file and
 * can never predict a different account than the engine names (the same pattern as `./qrRules.ts`).
 */

import { isQrIban, isValidIban, normalizeIban } from '../setup/iban.js';

/**
 * From this day a QR-IBAN (and its QRR reference) carries CHF only. SIX IG QR-bill v2.4, cover page "valid from
 * 14 November 2026"; ch. 2.10 (QR-IBAN) and ch. 4.3.2 (QR reference). Mirrored in `./invoice.ts` and the
 * Studio's `currency.ts`; the drift guards hold the copies equal.
 */
export const QR_IBAN_CHF_ONLY_FROM = '2026-11-14';

/** The currencies a Swiss payment part can carry (IG v2.4, `Ccy`: CHF and EUR only). */
export const PAYMENT_PART_CURRENCIES: readonly string[] = ['CHF', 'EUR'];

export const CURRENCY_ACCOUNT_FALLBACK_KEY = 'invoices.currency_account_fallback';

/** `use` (default): the one account in the invoice's currency when the profile IBAN cannot carry it. `off`: never. */
export type CurrencyAccountFallback = 'use' | 'off';

/** Why an IBAN cannot carry a payment part in a currency on a date, or null when it can. */
export type IbanCarryProblem = 'no_iban' | 'invalid_iban' | 'not_ch_li_iban' | 'unsupported_currency' | 'qr_iban_chf_only';

/**
 * Can this IBAN be the creditor account of a payment part in `currency` dated `onDate`? `flaggedQrIban` is the
 * bank account's own `is_qr_iban` flag (a row may say so even where the IID test would not).
 */
export function ibanCarryProblem(iban: string | null | undefined, currency: string, onDate: string, flaggedQrIban = false): IbanCarryProblem | null {
  if (!PAYMENT_PART_CURRENCIES.includes(currency)) return 'unsupported_currency';
  if (iban === null || iban === undefined || iban.trim() === '') return 'no_iban';
  if (!isValidIban(iban)) return 'invalid_iban';
  const n = normalizeIban(iban);
  if (!n.startsWith('CH') && !n.startsWith('LI')) return 'not_ch_li_iban';
  if ((flaggedQrIban || isQrIban(n)) && currency !== 'CHF' && onDate >= QR_IBAN_CHF_ONLY_FROM) return 'qr_iban_chf_only';
  return null;
}

/** One of the book's bank accounts, as the rule judges it (the `bank_account` row, or `get_bank_account`). */
export interface CurrencyAccountCandidate {
  id: string;
  iban: string;
  currency: string;
  archived: boolean;
  isQrIban?: boolean;
}

/**
 * Parse the setting's value as `getSetting` returns it (its default `use` when unset). Fails closed: anything but
 * `use`, a missing argument included, is `off`, so a caller that forgets to pass the setting changes nothing.
 */
export function currencyAccountFallbackOf(value: unknown): CurrencyAccountFallback {
  return value === 'use' ? 'use' : 'off';
}

/**
 * The account the payment part names instead of the profile IBAN, or null when the profile IBAN stays (it is not a
 * QR-IBAN on a non-CHF bill from the cutover, the setting is `off`, or there is not exactly one account in the
 * invoice's currency that can carry it).
 */
export function currencyAccountFor(input: {
  profileIban: string | null;
  currency: string;
  issueDate: string;
  accounts: readonly CurrencyAccountCandidate[];
  fallback: unknown;
}): { bankAccountId: string; iban: string } | null {
  if (currencyAccountFallbackOf(input.fallback) === 'off') return null;
  if (!PAYMENT_PART_CURRENCIES.includes(input.currency)) return null;
  // Only the v2.4 cutover case: the profile holds a QR-IBAN and the bill is not in CHF. No IBAN, an invalid one or
  // one outside CH/LI is a setup gap the preflight names (`needs_qr_iban`), never answered by another account, so
  // no CHF bill and no other gap changes outcome under this key.
  if (ibanCarryProblem(input.profileIban, input.currency, input.issueDate) !== 'qr_iban_chf_only') return null;
  const carriers = input.accounts.filter(
    (a) => !a.archived && a.currency === input.currency && ibanCarryProblem(a.iban, input.currency, input.issueDate, a.isQrIban === true) === null,
  );
  if (carriers.length !== 1) return null;
  const only = carriers[0] as CurrencyAccountCandidate;
  return { bankAccountId: only.id, iban: normalizeIban(only.iban) };
}
