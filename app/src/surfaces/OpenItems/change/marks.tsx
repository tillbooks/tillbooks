/**
 * The column «Stand» of the customer list (the owner's pick «In der Tabelle», 25.12.2026): what stands about a customer
 * before their row is opened, in the page's order: may they order, over the limit, money of theirs that waits, who pays.
 * Fed by `list_open_items { standing: true }`. Amber is what waits for a person; the rest is dim. Its funnel holds the
 * state and the limit, never an amount or a name.
 */
import { formatDate, useT } from '../../../i18n';
import { ClockGlyph, WarnTriangleGlyph } from '../../../components/icons';
import { LockGlyph } from '../../../components/icons/marks';
import type { StandingMark } from '../model';
import { amountText } from '../paySelection';
import { creditText } from '../shared';
import type { CustomerRow } from '../views';

type T = ReturnType<typeof useT>;

/** «gesperrt», «keine Aufträge bis …», «beendet», or null for a customer who may order. */
const stateWord = (t: T, m: StandingMark | undefined): string | null =>
  m === undefined || m.state === 'active'
    ? null
    : m.state === 'blocked'
      ? t('openItems.change.marks.blocked')
      : m.state === 'paused' && m.pausedTo !== null
        ? t('openItems.change.marks.pausedUntil', { date: formatDate(m.pausedTo) })
        : t('openItems.change.marks.ended');

/** What the funnel of the column offers of one customer. */
export const markValues = (t: T, m: StandingMark | undefined): string[] => {
  const word = stateWord(t, m);
  return [...(word === null ? [] : [word]), ...(m?.overLimit === true ? [t('openItems.change.marks.overLimit')] : [])];
};

export function Marks({ customer, mark, base }: { customer: CustomerRow; mark: StandingMark | undefined; base: string }) {
  const t = useT();
  const word = stateWord(t, mark);
  const waits = customer.unassigned.filter((c) => c.amountMinor > 0).map((c) => `${c.currency === base ? '' : `${c.currency} `}${amountText(c.amountMinor)}`).join(' + ');
  // A customer who only has credit: all of it is named, a credit note and money paid out as well.
  const credit = customer.step === 'credit' ? creditText(t, customer, base) : waits === '' ? null : t('openItems.change.marks.credit', { amount: waits });
  if (word === null && mark?.overLimit !== true && credit === null && (mark?.paidBy ?? null) === null) return null;
  return (
    <span className="oi-marks">
      {word !== null && <span className="oi-mark">{mark!.state === 'blocked' ? <LockGlyph size={14} /> : <ClockGlyph size={14} />}{word}</span>}
      {mark?.overLimit === true && <span className="oi-mark oi-mark--warn"><WarnTriangleGlyph size={14} />{t('openItems.change.marks.overLimit')}</span>}
      {credit !== null && <span className="oi-mark t-num">{credit}</span>}
      {mark !== undefined && mark.paidBy !== null && <span className="oi-mark">{t('openItems.change.marks.paidBy', { name: mark.paidBy })}</span>}
    </span>
  );
}
