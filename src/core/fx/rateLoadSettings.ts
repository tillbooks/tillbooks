/** US-A22.9: the three settings of loading rates and what a value may be. A leaf, so the settings writer can judge a value. */

import { isCurrencyCode } from './rateMath.js';

export const RATES_LOAD_SETTING = 'fx.rates_load';
export const RATES_LOAD_TIME_SETTING = 'fx.rates_load_time';
export const RATES_LOAD_CURRENCIES_SETTING = 'fx.rates_load_currencies';

/** The codes a list names, upper case; a comma, a semicolon or a space separates them. */
export const currencyListOf = (raw: string): string[] => raw.split(/[\s,;]+/).filter((c) => c !== '').map((c) => c.toUpperCase());

/** What is wrong with a value of `fx.rates_load_currencies`, or null: empty, or three-letter codes. */
export function ratesLoadCurrenciesProblem(raw: string): { unreadable: string } | null {
  const bad = currencyListOf(raw).find((c) => !isCurrencyCode(c));
  return bad === undefined ? null : { unreadable: bad };
}

/** A time of day, as 07:00. */
export function isRatesLoadTime(raw: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(raw);
}
