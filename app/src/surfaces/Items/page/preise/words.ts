import { formatMoney } from '../../../../i18n';
import { marginFacts } from '../../model';

/** An amount without its currency, for a place that names it once. */
export const money = (minor: number, currency: string): string => `${minor < 0 ? '\u2212' : ''}${formatMoney(Math.abs(minor), currency).slice(currency.length + 1)}`;
export type Share = 'margin' | 'markup';
/** Margin on the price, markup on the cost or both, as the person reads it (`items.margin_view`). */
export const sharesOf = (view: string | null | undefined): Share[] => (view === 'both' ? ['margin', 'markup'] : view === 'markup' ? ['markup'] : ['margin']);
/** 48.3 %; null without a price or a cost. */
export function shareText(priceMinor: number, costMinor: number, share: Share): string | null {
  const facts = marginFacts(priceMinor, costMinor);
  const text = (share === 'markup' ? facts?.markupPct : facts?.marginPct) ?? null;
  return text === null ? null : text.replace('-', '\u2212').replace(/%$/, ' %');
}
/** The customer's name; who may not see the customers reads that, and not that the customer is unknown. */
export const nameOf = (t: (key: string) => string, data: { names: ReadonlyMap<string, string>; noNames: boolean }, contactId: string): string => data.names.get(contactId) ?? t(data.noNames ? 'itemPreise.hidden' : 'itemPreise.unknown');
