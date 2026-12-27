import { formatMoney, formatPrefsNow } from '../../i18n';

/** A figure under a head that already names the currency: "1'234.50". */
export const figure = (minor: number): string => formatMoney(minor, '').trim();

/** "1'000" for a whole amount, "1'000.50" otherwise. */
export const wholeAmount = (minor: number): string => figure(minor).replace(/\.00$/, '');

/** A day without its year, in the person's date format: the month on screen already names it. */
export function dayOfMonth(isoDate: string): string {
  const [, month = '', day = ''] = isoDate.slice(0, 10).split('-');
  const format = formatPrefsNow().dateFormat;
  return format === 'iso' ? `${month}-${day}` : format === 'us' ? `${month}/${day}` : `${day}.${month}.`;
}
