/**
 * D212 phase A / D216 point 15 (W4): THE ONE signed amount every list draws (the Buchungszeile, Pendenzen's compact
 * line, Bank's table rows, the Vorschlag rows), so a person's two choices reach all of them at once:
 *
 *  - `appearance.amount_sign` (D195): a plus before money in and a minus before money out, or only the minus. Read
 *    off the format stamp (`formatPrefsNow`), like `formatMoney`'s signed form.
 *  - `money.incoming_plus` (D216 W4): the plus in the success ink (`green`, D208, the default) or in the ink of the
 *    figure (`ink`). Stamped on the root by `FormatPrefsStamp` (`data-incoming-plus`), so an amount reads no
 *    preference itself and a change repaints every amount on the page without a render.
 *
 * The minus is in `--t-danger`, the sign only; the figure stays in ink, tabular. The sign is text a screen reader
 * reads. Each surface keeps its own class names (`cls`) so its stylesheet and its suites hold; the shared classes
 * (`money-sign`, `money-sign--in`, `money-sign--out`) carry the one colour rule.
 */
import { createContext, useContext } from 'react';

import { formatMoney, formatPrefsNow } from '../i18n';
import './SignedAmount.css';

/** The currency a list names once in its column's head: a figure in it leaves its own out (`TableList`). */
export const HeadCurrency = createContext<string | null>(null);

export interface SignedAmountProps {
  minor: number;
  currency: string;
  /** The currency code before the figure (dim, small). */
  showCurrency?: boolean;
  /** Money in may carry a plus (a bank movement); a posting's total carries none. */
  plus?: boolean;
  /** The surface's class prefix: `<cls>`, `<cls>__cur`, `<cls>__sign`, `<cls>__sign--in|out`. */
  cls?: string;
  /** The minus glyph the surface uses: the hyphen-minus of the lines, or the typographic minus of Bank's table. */
  minus?: '-' | '−';
  /** A space between the currency and the figure ("CHF -48.70"), as the Pendenzen and Vorschlag rows read. */
  spaced?: boolean;
  /** The currency's class when the surface names it otherwise (`bank-amount__currency`). */
  curCls?: string;
  /** The sign's class base when the surface names it otherwise (`pl-sign`, `vrow-sign`); `--in`/`--out` follow it. */
  signCls?: string;
  /** The typographic sign hidden from a reader, a plain one read instead (Bank's table). */
  srSign?: boolean;
  className?: string;
}

/** Whether money in carries a plus, by `appearance.amount_sign`. */
export function plusShown(plus: boolean): boolean {
  return plus && formatPrefsNow().amountSign === 'plus_minus';
}

export function SignedAmount({ minor, currency, showCurrency: asked = true, plus = true, cls = 'money', minus = '−', spaced = false, curCls, signCls, srSign = false, className }: SignedAmountProps) {
  const showCurrency = useContext(HeadCurrency) !== currency && asked;
  const figure = formatMoney(Math.abs(minor), currency).slice(currency.length + 1);
  const sign = minor < 0 ? minus : minor > 0 && plusShown(plus) ? '+' : '';
  const dir = minor < 0 ? 'out' : 'in';
  return (
    <span className={[cls, 't-money', className ?? ''].filter(Boolean).join(' ')}>
      {showCurrency && <span className={curCls ?? `${cls}__cur`}>{currency}</span>}
      {showCurrency && spaced ? ' ' : null}
      {sign !== '' && (
        <span className={`${signCls ?? `${cls}__sign`} ${signCls ?? `${cls}__sign`}--${dir} money-sign money-sign--${dir}`} data-sign={minor < 0 ? 'minus' : 'plus'} aria-hidden={srSign ? true : undefined}>
          {sign}
        </span>
      )}
      {srSign && sign !== '' && <span className="visually-hidden">{minor < 0 ? '-' : '+'}</span>}
      {figure}
    </span>
  );
}
