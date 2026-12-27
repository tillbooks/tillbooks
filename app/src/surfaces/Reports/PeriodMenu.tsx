/**
 * The period of the report on the page: a year with its quarters and months, or two dates. A period ahead of today
 * cannot be chosen, one still running ends today, and a quarter whose months are locked carries the lock.
 */
import { useState, type ReactNode } from 'react';

import { useI18n, useT, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { CalendarGlyph, ChevronDownGlyph } from '../../components/icons';
import { monthRange, quarterRange, untilToday, yearRange, fiscalYearStartFor, type DateRange, type PeriodSpan } from '../../../../src/core/reports/statementPeriod.js';
import { LockGlyph } from '../VatReturn/glyphs';
import { CardButton } from './parts';
import { isLocked, namePeriod, yearName, type NamedPeriod } from './model';

export interface PeriodMenuProps {
  range: DateRange;
  fiscalYearStart: string;
  today: string;
  locked: ReadonlySet<string>;
  phone: boolean;
  /** What the person or the open report means by dates that are a month, a quarter and a year at once (January). */
  meant: PeriodSpan | undefined;
  /** `span` names what was pressed; two free dates name nothing. */
  onPick: (range: DateRange, span?: PeriodSpan) => void;
  /** An own report: what it keeps, over the calendar, which is only a view. */
  kept?: ReactNode;
  /** The rule and the comparison it keeps, the words of the row that opens them. */
  keptLine?: string | undefined;
  /** That rule in words, for the button's hover. */
  keptWords?: string | undefined;
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

/** The month's name in the reader's language, whole or in three letters. */
export function monthName(month: number, locale: string, short = false): string {
  const name = new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, month - 1, 1)));
  return short ? name.slice(0, 3) : name;
}

type T = (key: string, params?: Record<string, string | number>) => string;

/** The period in words: «2026», «3. Quartal 2026», «November 2026», «05.01.2026 – 09.02.2026». */
export function periodWords(named: NamedPeriod, range: DateRange, fiscalYearStart: string, locale: string, t: T, short = false): string {
  if (named.kind === 'year') return yearName(named.year, fiscalYearStart);
  if (named.kind === 'quarter') {
    return t(short ? 'reports.period.quarterShort' : 'reports.period.quarter', { n: named.quarter, year: yearName(named.year, fiscalYearStart) });
  }
  if (named.kind === 'month') return `${monthName(named.month, locale, short)} ${String(named.year)}`;
  return `${formatDate(range.from)} – ${formatDate(range.to)}`;
}

export function PeriodMenu({ range, fiscalYearStart, today, locked, phone, meant, onPick, kept, keptLine, keptWords }: PeriodMenuProps) {
  const t = useT();
  const { locale } = useI18n();
  const words = periodWords(namePeriod(range, fiscalYearStart, today, meant), range, fiscalYearStart, locale, t, phone);
  return (
    <CardButton
      name={`${t('reports.period.label')}: ${words}`}
      label={words}
      glyph={phone ? undefined : <CalendarGlyph size={16} />}
      tip={[keptWords, isLocked(range, locked) ? t('reports.period.locked') : undefined].filter((word) => word !== undefined).join(', ') || null}
      className="rp-period-pop"
    >
      {(close) => (
        <PeriodCard
          range={range}
          fiscalYearStart={fiscalYearStart}
          today={today}
          locked={locked}
          meant={meant}
          onPick={(next, span) => {
            onPick(next, span);
            close();
          }}
          onDates={(next) => onPick(next)}
          kept={kept}
          keptLine={keptLine}
        />
      )}
    </CardButton>
  );
}

function PeriodCard({ range, fiscalYearStart, today, locked, meant, onPick, onDates, kept, keptLine }: Omit<PeriodMenuProps, 'phone'> & { onDates: (range: DateRange) => void }) {
  const t = useT();
  const { locale } = useI18n();
  const thisYear = Number(fiscalYearStartFor(today, fiscalYearStart).slice(0, 4));
  const [year, setYear] = useState(() => Math.min(thisYear, Number(fiscalYearStartFor(range.to, fiscalYearStart).slice(0, 4))));
  const named = namePeriod(range, fiscalYearStart, today, meant);
  const inverted = range.from > range.to;
  // One of the two at a time, so no date stands here twice. Folded away it keeps what it remembers.
  const [showsKept, setShowsKept] = useState(false);
  const own = kept !== undefined && kept !== null;

  const choice = (full: DateRange, span: PeriodSpan, label: string, name: string, on: boolean) => {
    const ahead = full.from > today;
    const closed = span !== 'year' && !ahead && isLocked(full, locked);
    return (
      <button
        key={name}
        type="button"
        className="rp-cal-item"
        aria-label={closed ? `${name}, ${t('reports.period.locked')}` : name}
        aria-pressed={on}
        title={closed ? t('reports.period.locked') : undefined}
        {...(span === 'year' && named.kind === 'custom' ? { 'data-autofocus': true } : {})}
        disabled={ahead}
        onClick={() => onPick(untilToday(full, today), span)}
      >
        {label}
        {closed && on && <LockGlyph size={14} />}
      </button>
    );
  };

  return (
    <div className="rp-form">
      {own && (
        <>
          <button type="button" className="rp-kept-row" aria-expanded={showsKept} onClick={() => setShowsKept(!showsKept)}>
            <span className="rp-kept-head">{t('reports.kept.label')}</span>{' '}
            {!showsKept && <span className="rp-kept-line">{keptLine}</span>}
            <ChevronDownGlyph size={16} />
          </button>
          <div hidden={!showsKept}>{kept}</div>
          {!showsKept && <span className="rp-kept-head">{t('reports.kept.view')}</span>}
        </>
      )}
      <div className="rp-cal" hidden={showsKept}>
        <div className="rp-cal-year">
          <IconButton icon="previous" small name={t('reports.period.yearBack')} context={yearName(year - 1, fiscalYearStart)} onClick={() => setYear(year - 1)} />
          {choice(yearRange(year, fiscalYearStart), 'year', yearName(year, fiscalYearStart), yearName(year, fiscalYearStart), named.kind === 'year' && named.year === year)}
          <IconButton icon="next" small name={t('reports.period.yearNext')} context={yearName(year + 1, fiscalYearStart)} disabled={year >= thisYear} onClick={() => setYear(year + 1)} />
        </div>
        {[1, 2, 3, 4].map((quarter) =>
          choice(
            quarterRange(year, quarter, fiscalYearStart),
            'quarter',
            t('reports.period.quarterButton', { n: quarter }),
            t('reports.period.quarter', { n: quarter, year: yearName(year, fiscalYearStart) }),
            named.kind === 'quarter' && named.year === year && named.quarter === quarter,
          ),
        )}
        {MONTHS.map((offset) => {
          // The months of the FISCAL year on show, in its own order.
          const first = Number(yearRange(year, fiscalYearStart).from.slice(5, 7));
          const index = first - 1 + offset - 1;
          const month = (index % 12) + 1;
          const of = year + Math.floor(index / 12);
          return choice(monthRange(of, month), 'month', monthName(month, locale, true), `${monthName(month, locale)} ${String(of)}`, named.kind === 'month' && named.year === of && named.month === month);
        })}
      </div>
      <div className="rp-dates" hidden={showsKept}>
        <label>
          <span>{t('reports.period.from')}</span>
          <DateField value={range.from} max={range.to} ariaLabel={t('reports.period.from')} invalid={inverted} onChange={(iso) => iso !== null && onDates({ from: iso, to: range.to })} />
        </label>
        <label>
          <span>{t('reports.period.to')}</span>
          <DateField value={range.to} min={range.from} ariaLabel={t('reports.period.to')} invalid={inverted} onChange={(iso) => iso !== null && onDates({ from: range.from, to: iso })} />
        </label>
      </div>
      {inverted && !showsKept && <p className="rp-field-error">{t('reports.error.invalidPeriod')}</p>}
    </div>
  );
}
