/**
 * US-A14.25, the owner's pick «The bar» (23.12.2026): a customer would get back more than they have with you.
 *
 * One box for all three places it is said (the open credit note, the payment form, the last press), so the figure is the
 * same in each. EVERY FIGURE IS THE ENGINE'S (`refund_over_credit`): nothing is added up here. The doors are places the
 * missing money may be; TILL does not know, so they open the record and change nothing.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { documentHref, paymentHref } from '../lib/addresses';
import { formatDate, formatMoney, useT } from '../i18n';
import { BankGlyph, ChevronRightGlyph, WarnTriangleGlyph } from './icons';
import './RefundOver.css';

export interface RefundOverInvoice {
  documentId: string;
  number: string | null;
  dueDate: string | null;
  openMinor: number;
  /** The credit note is on this very invoice: what is open on it is among the figures («Noch offen»), a reminder fee is not. */
  credited: boolean;
}

export interface RefundOverLikely {
  kind: 'open_bank_line' | 'other_customer';
  bankTxnId?: string;
  paymentId?: string;
  date: string;
  name: string | null;
  amountMinor: number;
}

export interface RefundOverCredit {
  code: 'refund_over_credit';
  customerId: string;
  currency: string;
  refundMinor: number;
  creditMinor: number;
  overMinor: number;
  heldMinor: number;
  missingMinor: number;
  /** Null when this person may not read sales: the engine then says only how much is too much. */
  figures: { billedMinor: number; creditedMinor: number; receivedMinor: number; deductedMinor: number; refundedMinor: number; stillOpenMinor: number } | null;
  dueInvoices: RefundOverInvoice[];
  laterInvoices: RefundOverInvoice[];
  likely: RefundOverLikely[];
}

/** The refund warnings among an answer's `warnings`. */
export function refundOversOf(warnings: unknown): RefundOverCredit[] {
  if (!Array.isArray(warnings)) return [];
  return warnings
    .filter((w): w is Partial<RefundOverCredit> => typeof w === 'object' && w !== null && (w as { code?: unknown }).code === 'refund_over_credit')
    .map((w) => ({ heldMinor: 0, missingMinor: 0, figures: null, dueInvoices: [], laterInvoices: [], likely: [], ...w }) as unknown as RefundOverCredit);
}

/** The same in the answer of an act that books, or in the import inside it (`pull_settlement`). */
export function refundOversIn(answer: object): RefundOverCredit[] {
  const a = answer as { refundOverCredit?: unknown; import?: { refundOverCredit?: unknown } | null };
  return [...refundOversOf(a.refundOverCredit), ...refundOversOf(a.import?.refundOverCredit)];
}

/** One box per refund an act booked beyond the credit: two refunds of one customer are two boxes. */
export function RefundOvers({ overs, wide }: { overs: readonly RefundOverCredit[]; wide: boolean }) {
  return overs.map((over, i) => <RefundOver key={i} over={over} wide={wide} live />);
}

/** How much of a refund the credit covers, in percent of the bar. A width, never a figure. */
const share = (over: RefundOverCredit): string => `${over.refundMinor > 0 ? Math.min(100, (over.creditMinor / over.refundMinor) * 100) : 0}%`;

export function RefundOver({ over, wide = false, live = false, children }: { over: RefundOverCredit; wide?: boolean; live?: boolean; children?: ReactNode }) {
  const t = useT();
  const money = (minor: number) => <span className="t-money">{formatMoney(minor, over.currency)}</span>;
  const f = over.figures;
  const due = over.dueInvoices.filter((i) => !i.credited).reduce((n, i) => n + i.openMinor, 0);
  const rows: [string, number, boolean][] = f === null ? [] : [
    ['billed', f.billedMinor, true],
    ['credited', -f.creditedMinor, true],
    ['received', f.receivedMinor, true],
    ['deducted', f.deductedMinor, false],
    ['refunded', f.refundedMinor, true],
    ['stillOpen', f.stillOpenMinor, false],
    ['due', due, false],
    ['refund', over.refundMinor, true],
  ];
  return (
    <section className={`refund-over${wide ? ' refund-over--wide' : ''}`} role={live ? 'alert' : undefined} aria-label={t('payment.refundOver.over', { amount: formatMoney(over.overMinor, over.currency) })}>
      <div className="refund-over__main">
        <p className="refund-over__head">
          <WarnTriangleGlyph size={20} />
          <strong>{t('payment.refundOver.over', { amount: formatMoney(over.overMinor, over.currency) })}</strong>
        </p>
        <div
          className="refund-over__bar"
          role="img"
          aria-label={t('payment.refundOver.bar', { credit: formatMoney(over.creditMinor, over.currency), refund: formatMoney(over.refundMinor, over.currency) })}
        >
          <span className="refund-over__have" style={{ width: share(over) }} />
          <span className="refund-over__too" />
        </div>
        <div className="refund-over__under">
          <span>
            {t('payment.refundOver.credit')} {money(over.creditMinor)}
          </span>
          <span className="refund-over__under-too">
            {t('payment.refundOver.tooMuch')} {money(over.overMinor)}
          </span>
        </div>
        {rows.length > 0 && (
          <dl className="refund-over__figures">
            {rows
              .filter(([, minor, always]) => always || minor !== 0)
              .map(([key, minor]) => (
                <div key={key}>
                  <dt>{t(`payment.refundOver.${key}`)}</dt>
                  <dd>{money(minor)}</dd>
                </div>
              ))}
          </dl>
        )}
      </div>
      <div className="refund-over__side">
        {over.likely.map((l) => (
          <Door
            key={l.bankTxnId ?? l.paymentId}
            to={l.kind === 'open_bank_line' ? `/bank?line=${encodeURIComponent(l.bankTxnId ?? '')}` : paymentHref(l.paymentId ?? '')}
            bank={l.kind === 'open_bank_line'}
            title={t(l.kind === 'open_bank_line' ? 'payment.refundOver.bankLine' : 'payment.refundOver.otherCustomer')}
            detail={[formatDate(l.date), l.name ?? ''].filter(Boolean).join(', ')}
            amount={money(l.amountMinor)}
          />
        ))}
        {over.dueInvoices.map((i) => (
          <Door
            key={i.documentId}
            to={documentHref(i.documentId)}
            title={t('payment.refundOver.dueInvoice', { number: i.number ?? '' })}
            detail={i.dueDate === null ? '' : formatDate(i.dueDate)}
            amount={money(i.openMinor)}
          />
        ))}
        {over.laterInvoices.map((i) => (
          <Door
            key={i.documentId}
            to={documentHref(i.documentId)}
            title={t('payment.refundOver.laterInvoice', { number: i.number ?? '' })}
            detail={i.dueDate === null ? '' : t('payment.refundOver.dueOn', { date: formatDate(i.dueDate) })}
            amount={money(i.openMinor)}
          />
        ))}
        {over.missingMinor > 0 && over.likely.length === 0 && <Door to="/payments" title={t('payment.refundOver.nothingFound')} detail="" amount={money(over.missingMinor)} />}
        {children}
      </div>
    </section>
  );
}

function Door({ to, title, detail, amount, bank = false }: { to: string; title: string; detail: string; amount: ReactNode; bank?: boolean }) {
  return (
    <Link className="refund-over__door" to={to}>
      {bank && <BankGlyph size={16} />}
      <span className="refund-over__door-text">
        <span>{title}</span>
        {detail !== '' && <span className="refund-over__door-detail">{detail}</span>}
      </span>
      {amount}
      <ChevronRightGlyph size={14} />
    </Link>
  );
}

/** The row's own mark: how much of an open credit note is covered. It opens the box under the row. */
export function RefundOverMark({ over, open, onToggle }: { over: RefundOverCredit; open: boolean; onToggle: () => void }) {
  const t = useT();
  // «Nicht erhalten» only where that is the whole reason; anything else is simply too much.
  const never = over.dueInvoices.length === 0 && over.overMinor === over.missingMinor;
  return (
    <button
      type="button"
      className="refund-over-mark"
      aria-expanded={open}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <span className="refund-over-mark__bar" aria-hidden="true">
        <span style={{ width: share(over) }} />
      </span>
      <span className="refund-over-mark__text">
        <WarnTriangleGlyph size={14} />
        {t(never ? 'payment.refundOver.missing' : 'payment.refundOver.over', { amount: formatMoney(over.overMinor, over.currency) })}
      </span>
    </button>
  );
}
