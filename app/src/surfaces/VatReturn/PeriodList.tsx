/**
 * The period list on the left (`vat.return_layout: periods_left`, the owner's pick of 12.12.2026).
 *
 * One row per period of the year: its name, its due date (r-due-date) with the warn icon when overdue and a mark
 * when extended, and the amount (r-list-amount: payable, or a credit with its minus) once the return answered.
 * A running period shows no amount; a filed one carries the lock. The row is the whole button. Sticky in CSS.
 */
import { useT, formatDate, formatMoney } from '../../i18n';
import { LockGlyph, WarnGlyph } from './glyphs';
import { periodTitle, type VatPeriod } from './model';

export interface PeriodListProps {
  periods: VatPeriod[];
  selected: string | null;
  /** Net amount per period label (payable minus credit); absent until known. */
  amounts: ReadonlyMap<string, number>;
  currency: string;
  onSelect: (label: string) => void;
}

export function PeriodList({ periods, selected, amounts, currency, onSelect }: PeriodListProps) {
  const t = useT();
  return (
    <nav className="vr-periods" aria-label={t('vat.return.periodList')}>
      <ul>
        {periods.map((p) => {
          const amount = amounts.get(p.label);
          const current = p.label === selected;
          return (
            <li key={p.label}>
              <button
                type="button"
                className={current ? 'vr-period vr-period--current' : 'vr-period'}
                aria-current={current ? 'true' : undefined}
                data-period={p.label}
                data-due-state={p.dueState ?? 'none'}
                onClick={() => onSelect(p.label)}
              >
                <span className="vr-period-name">
                  {periodTitle(p.label)}
                  {p.filed && <LockGlyph className="vr-period-glyph" />}
                </span>
                <span className="vr-period-due">
                  {p.dueState === 'overdue' && <WarnGlyph className="vr-period-glyph" />}
                  {p.statutoryDueDate !== null && !p.filed ? formatDate(p.statutoryDueDate) : ''}
                  {p.extension !== null && !p.filed && <span className="visually-hidden">{t('vat.return.due.extendedShort')}</span>}
                </span>
                <span className="vr-period-amount t-money">{amount === undefined ? '' : formatMoney(amount, currency)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
