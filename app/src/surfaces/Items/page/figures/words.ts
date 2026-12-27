/**
 * HOW THE ITEM'S FIGURES ARE WRITTEN, once for the field, the box and the tab: amount and unit, the cost of one, the margin on a price,
 * what the stock is worth and what of it has no cost, the margin of what was sold.
 */
import { formatMoney } from '../../../../i18n';
import type { Cost, UnitPrice, Worth } from './useFigures';
import { sharesOf, shareText, type Share } from '../preise/words';

type T = (key: string, params?: Record<string, string | number>) => string;

/** «CHF 1.50 je m»; an item without a unit has the amount alone. */
export const perUnit = (t: T, amount: string, unit: string): string => (unit === '' ? amount : t('itemPage.per', { amount, unit }));

/** Each share the person reads of a price over a cost; a dash where there is none, or where the two are in different currencies. */
export function sharesOn(price: UnitPrice | null, cost: Pick<Cost, 'minor' | 'currency'> | null, view: string | null | undefined): { share: Share; text: string }[] {
  if (cost === null) return [];
  return sharesOf(view).map((share) => ({ share, text: (price !== null && price.currency === cost.currency ? shareText(price.minor, cost.minor, share) : null) ?? '–' }));
}

/** Goods stand there and the engine valued none of them: without a cost, or by a standard cost the item does not have. Worth something nobody knows, not nothing. */
export const unvalued = (worth: Worth): boolean => worth.qty > 0 && worth.costedQty === 0;
/** The company values at standard cost, and this item has none. */
export const noStandard = (worth: Worth): boolean => worth.reason === 'missing_standard_cost' && worth.qty !== 0;
/** What the stock is worth: a dash below zero, and while no goods in it are valued. */
export const worthText = (worth: Worth, currency: string): string => (worth.qty < 0 || unvalued(worth) ? '–' : formatMoney(worth.totalMinor, currency));
/** So many in stock have no cost: never more than there are. */
export const withoutCost = (worth: Worth): number => Math.max(0, Math.min(worth.uncostedQty, worth.qty));

/** The margin of what was sold, in per cent with one decimal; null where no share says anything. */
export const soldShare = (bp: number | null): string | null => (bp === null ? null : `${bp < 0 ? '\u2212' : ''}${(Math.round(Math.abs(bp) / 10) / 10).toFixed(1)} %`);
