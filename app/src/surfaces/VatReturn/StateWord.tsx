/** Where a period stands: one glyph and one word (the list, the head card, the picker), and the second line of a period row. */
import { useT, formatDate } from '../../i18n';
import { CalendarGlyph, StatusChangedGlyph, StatusPendingGlyph } from '../../components/icons';
import { Tooltip } from '../../components/Tooltip';
import { LockGlyph, WarnGlyph } from './glyphs';
import { daysUntil, statusOf, todayIso, type PeriodStatus, type VatPeriod } from './model';
import { money, type Unit } from './money';

export function StateWord({ status, hint }: { status: PeriodStatus; hint?: string }) {
  const t = useT();
  const word = (
    <span className="vr-state" data-status={status} tabIndex={hint === undefined ? undefined : 0}>
      {status === 'filed' ? <LockGlyph size={16} /> : status === 'ready' ? <StatusChangedGlyph size={16} /> : <StatusPendingGlyph size={16} />}
      <span className="vr-state-word">{t(`vat.return.period.${status}`)}</span>
    </span>
  );
  return hint === undefined ? word : <Tooltip content={hint}>{word}</Tooltip>;
}

/** The due date in force from today: «in 17 Tagen», «heute fällig», «überfällig seit 3 Tagen». */
export function dueRelation(t: ReturnType<typeof useT>, due: string): string {
  const days = daysUntil(due, todayIso());
  if (days === 0) return t('vat.return.due.today');
  if (days > 0) return days === 1 ? t('vat.return.due.inOne') : t('vat.return.due.in', { count: days });
  return days === -1 ? t('vat.return.due.sinceOne') : t('vat.return.due.since', { count: -days });
}

/** The second line of a period: what a filed one came to, what the others wait for. */
export function PeriodFact({ period, amount, currency }: { period: VatPeriod; amount: number | undefined; currency: Unit }) {
  const t = useT();
  const filed = statusOf(period, todayIso()) === 'filed';
  const due = period.filingDueDate ?? period.extension?.extendedUntil ?? period.statutoryDueDate;
  const overdue = period.dueState === 'overdue';
  return (
    <span className="vr-period-fact">
      {filed ? (
        <span className="vr-period-amount t-money">
          {amount === undefined ? '' : amount < 0 ? `${t('vat.return.head.credit')} ${money(-amount, currency)}` : money(amount, currency)}
        </span>
      ) : (
        due !== null && (
          <span className="vr-period-due" data-overdue={overdue || undefined}>
            {overdue ? <WarnGlyph size={14} /> : <CalendarGlyph size={14} />}
            {overdue ? dueRelation(t, due) : period.extension !== null ? t('vat.return.due.extended', { date: formatDate(due) }) : t('vat.return.due.date', { date: formatDate(due) })}
          </span>
        )
      )}
    </span>
  );
}
