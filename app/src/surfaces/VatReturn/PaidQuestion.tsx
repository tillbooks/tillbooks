/**
 * «Bezahlt?» in the head card (the owner's pick C of 23.12.2026, «Frage in der Karte»): on a filed period nobody marked, the
 * question stands under the head. «Ja» answers for this period; the second answer says the same for every older filed period without a
 * word, and its hover names them, so nobody answers for a period they were not shown. TILL proposes no booking and knows no «Nein»:
 * without an answer the period simply stays on «MWST fällig».
 */
import { useT, formatDate } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { Tooltip } from '../../components/Tooltip';
import { areQuarters, periodRange, periodTitle, type PaidStatement, type VatPaymentView } from './model';
import { money, type Unit } from './money';

export type PaidAnswer = 'paid' | 'paid_and_older';

export function PaidQuestion({ label, older, busy, onAnswer }: { label: string; older: readonly string[]; busy: boolean; onAnswer: (answer: PaidAnswer) => void }) {
  const t = useT();
  const range = periodRange(older);
  const answer = (which: PaidAnswer, words: string) => (
    <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => onAnswer(which)}>
      {words}
    </button>
  );
  return (
    <div className="vr-paid-ask" role="group" aria-label={t('vat.return.paidAsk.group', { period: periodTitle(label) })}>
      <span className="vr-paid-ask-words">{t('vat.return.paidAsk.plain')}</span>
      <span className="vr-paid-ask-acts">
        {answer('paid', t('vat.return.paidAsk.yes'))}
        {older.length > 0 && (
          <Tooltip content={range === null ? older.map(periodTitle).join(', ') : t('vat.return.paidAsk.range', range)}>
            {answer('paid_and_older', older.length === 1
              ? t('vat.return.paidAsk.olderOne', { period: periodTitle(older[0] as string) })
              : t(areQuarters(older) ? 'vat.return.paidAsk.olderQuarters' : 'vat.return.paidAsk.older', { count: older.length }))}
          </Tooltip>
        )}
      </span>
    </div>
  );
}

/**
 * «als bezahlt markiert» beside the date: what somebody said, never TILL's own finding. The hover has who, when and the sum of that day. After
 * another rhythm the marks of other periods speak for this one: the hover names them, and when they fill a part of it only, what is left.
 */
export function PaidMark({ payment, currency }: { payment: VatPaymentView; currency: Unit }) {
  const t = useT();
  const { statement, saidFor, restMinor } = payment;
  const line = (s: PaidStatement, other: boolean): string => {
    const params = { period: periodTitle(s.period), date: formatDate(bookDayOf(s.at)), who: s.who.kind === 'member' && s.who.name !== null ? s.who.name : t(`vat.return.journey.actor.${s.who.kind}`) };
    const key = other ? 'vat.return.paidMark.other' : 'vat.return.paidMark.on';
    return s.netMinor === null ? t(key, params) : t(`${key}With`, { ...params, amount: money(s.netMinor, currency) });
  };
  if (statement === null && saidFor.length === 0) return null;
  const lines = statement !== null ? [line(statement, false)] : [
    ...saidFor.map((s) => line(s, true)),
    ...(typeof restMinor === 'number' ? [t('vat.return.paidMark.rest', { amount: money(restMinor, currency) })] : []),
    t('vat.return.paidMark.unchecked'),
  ];
  return (
    <Tooltip content={lines.join(' ')}>
      <span className="vr-paid-mark" tabIndex={0}>{t(payment.marked ? 'vat.return.paidMark.word' : 'vat.return.paidMark.partly')}</span>
    </Tooltip>
  );
}
