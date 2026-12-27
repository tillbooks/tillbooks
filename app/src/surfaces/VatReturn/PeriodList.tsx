/**
 * The period list on the left (`vat.return_layout: periods_left`, the page approved on 12.12.2026): the year with its two
 * arrows, then one row per period: its name, where it stands (glyph and word), and one line below: the amount of a filed
 * period, the due date of any other (the warn glyph and since when once it is overdue). The row is the whole button.
 */
import { useT, formatDate } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { PeriodFact, StateWord } from './StateWord';
import { periodTitle, statusOf, todayIso, type VatPeriod } from './model';
import { type Unit } from './money';

export interface PeriodListProps {
  periods: VatPeriod[];
  year: string;
  selected: string | null;
  /** Net amount per period label (payable minus credit); absent until known. */
  amounts: ReadonlyMap<string, number>;
  currency: Unit;
  onSelect: (label: string) => void;
  onYear: (year: string) => void;
  /** The read is back and has no period: the list says so instead of standing blank. */
  none: boolean;
}

/** The year on screen between its two arrows. A year after the current one has no period to look at. */
export function YearSwitch({ year, onYear }: { year: string; onYear: (year: string) => void }) {
  const t = useT();
  const older = String(Number(year) - 1);
  const newer = String(Number(year) + 1);
  return (
    <div className="vr-year">
      <IconButton icon="previous" small name={t('vat.return.year', { year: older })} context={t('vat.return.periodList')} onClick={() => onYear(older)} />
      <span className="vr-year-no">{year}</span>
      <IconButton icon="next" small name={t('vat.return.year', { year: newer })} context={t('vat.return.periodList')} disabled={year >= todayIso().slice(0, 4)} onClick={() => onYear(newer)} />
    </div>
  );
}

export function PeriodList({ periods, year, selected, amounts, currency, onSelect, onYear, none }: PeriodListProps) {
  const t = useT();
  const today = todayIso();
  return (
    <nav className="vr-periods" aria-label={t('vat.return.periodList')}>
      <YearSwitch year={year} onYear={onYear} />
      {none && <p className="vr-periods-none">{t('vat.return.periods.none')}</p>}
      <ul>
        {periods.map((p) => {
          const current = p.label === selected;
          return (
            <li key={p.label}>
              <button
                type="button"
                className={current ? 'vr-period vr-period--current' : 'vr-period'}
                aria-current={current ? 'true' : undefined}
                data-period={p.label}
                data-due-state={p.dueState ?? 'none'}
                title={`${formatDate(p.periodStart)} ${t('vat.return.rangeTo')} ${formatDate(p.periodEnd)}`}
                onClick={() => onSelect(p.label)}
              >
                <span className="vr-period-name">{periodTitle(p.label)}</span>
                <StateWord status={statusOf(p, today)} />
                <PeriodFact period={p} amount={amounts.get(p.label)} currency={currency} />
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
