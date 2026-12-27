/**
 * The periods on the left (D272): the fiscal year first, then its months, newest on top. A row says the name and one
 * fact: what is open, that it still runs, or how it is locked. The whole row is the button.
 */

import type { ReactNode } from 'react';

import { IconButton } from '../../components/IconButton';
import { LockGlyph } from '../../components/states/glyphs';
import { useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { useLockWords } from '../../lib/useLockWords';
import type { OverviewView, PeriodRow } from './model';

export interface PeriodListProps {
  overview: OverviewView;
  selected: string | null;
  onSelect: (period: string) => void;
  onYear: (year: string) => void;
}

export function PeriodList({ overview, selected, onSelect, onYear }: PeriodListProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const words = useLockWords();
  const { year, years, months, summary } = overview;
  const newer = String(Number(year) + 1);
  const older = String(Number(year) - 1);
  // A fiscal year that spans two calendar years names its months with their year, or two of them would read alike.
  const spans = new Set(months.map((m) => m.period.slice(0, 4))).size > 1;
  const name = (period: string) => (spans ? cal.calendar(period) : cal.calendar(period).replace(/ \d{4}$/, ''));

  const fact = (row: PeriodRow) => {
    if (row.lock !== null) {
      return (
        <>
          <LockGlyph size={16} />
          {t(`closing.lock.${words}.${row.lock.kind}`)}
        </>
      );
    }
    if (row.phase === 'open') return <span className="clo-ink">{t('closing.list.open', { count: row.openSteps ?? 0 })}</span>;
    if (row.phase === 'ready') return <span className="clo-ink">{t('closing.list.ready')}</span>;
    if (row.phase === 'running') return t('closing.list.running');
    return '';
  };

  const button = (period: string, label: string, right: ReactNode) => (
    <button type="button" className="clo-period" aria-current={selected === period ? 'true' : undefined} data-period={period} onClick={() => onSelect(period)}>
      <span className="clo-period__name">{label}</span>
      <span className="clo-period__fact">{right}</span>
    </button>
  );

  return (
    <nav className="clo-periods" aria-label={t('closing.list.name')}>
      <div className="clo-year">
        <span>{year}</span>
        <span className="clo-year__steps">
          {years.includes(older) && <IconButton icon="previous" name={older} context={t('closing.list.name')} small onClick={() => onYear(older)} />}
          {years.includes(newer) && <IconButton icon="next" name={newer} context={t('closing.list.name')} small onClick={() => onYear(newer)} />}
        </span>
      </div>
      <ul>
        <li>{button(year, t('closing.list.year', { year }), summary.lock !== null ? fact(summary) : t('closing.list.months', { closed: summary.closedMonths, total: summary.monthCount }))}</li>
        {months.map((m) => (
          <li key={m.period}>{button(m.period, name(m.period), fact(m))}</li>
        ))}
      </ul>
    </nav>
  );
}

