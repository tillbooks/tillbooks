/**
 * When a change may be said in percent, once for every figure (the Studio reads this file too).
 *
 * Against a base near zero a percentage says nothing: 187'355 after 3'284 is «+5603.6 %». So there is none when the
 * base is zero, when it has the other sign, or when it is less than a tenth of the value beside it. The caller shows
 * the earlier amount instead.
 */

/** The base must be at least this part of today's amount: a tenth. */
export const LEAST_BASE_PART = 10;

/** Whether `value` against `base` can be said in percent. Whole numbers in, no division. */
export function comparesInPercent(value: number, base: number): boolean {
  if (base === 0) return false;
  if (value !== 0 && value < 0 !== base < 0) return false;
  return Math.abs(base) * LEAST_BASE_PART >= Math.abs(value);
}
