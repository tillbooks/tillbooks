/** Which month (or whole year) is reviewed: one step back or on, or any month of the year from the list below the name. */
import { DoneCheckGlyph } from '../../components/icons';
import { IconButton } from '../../components/IconButton';
import { useI18n } from '../../i18n';
import { formatMonth } from '../../lib/format';
import { Pop } from './Pop';

/** The period `by` steps from `period`: months for `YYYY-MM`, years for `YYYY`. */
export function stepPeriod(period: string, by: number): string {
  if (period.length === 4) return String(Number(period) + by);
  const at = Number(period.slice(0, 4)) * 12 + Number(period.slice(5, 7)) - 1 + by;
  return `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, '0')}`;
}

export function MonthPicker({ period, onPeriod }: { period: string; onPeriod: (next: string) => void }) {
  const { t, locale } = useI18n();
  const year = period.slice(0, 4);
  const whole = period.length === 4;
  const name = whole ? t('review.period.wholeYear', { year }) : formatMonth(period, locale);
  const pick = (value: string, label: string, close: () => void) => (
    <button
      key={value}
      type="button"
      className="rv-pop-item"
      aria-current={value === period ? 'true' : undefined}
      onClick={() => {
        onPeriod(value);
        close();
      }}
    >
      <span className="rv-pop-mark" aria-hidden="true">{value === period && <DoneCheckGlyph size={16} />}</span>
      {label}
    </button>
  );
  return (
    <span className="rv-month">
      <IconButton icon="previous" small placement="bottom" name={t(whole ? 'review.period.previousYear' : 'review.period.previousMonth')} context="" onClick={() => onPeriod(stepPeriod(period, -1))} />
      <Pop
        label={t('review.period.choose')}
        align="start"
        trigger={(props) => (
          <button type="button" className="rv-month-name" {...props}>
            {name}
          </button>
        )}
      >
        {(close) => (
          <>
            {Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`).map((m) => pick(m, formatMonth(m, locale).replace(/\s*\d{4}$/, ''), close))}
            <span className="rv-pop-line" aria-hidden="true" />
            {pick(year, t('review.period.allYear'), close)}
          </>
        )}
      </Pop>
      <IconButton icon="next" small placement="bottom" name={t(whole ? 'review.period.nextYear' : 'review.period.nextMonth')} context="" onClick={() => onPeriod(stepPeriod(period, 1))} />
    </span>
  );
}
