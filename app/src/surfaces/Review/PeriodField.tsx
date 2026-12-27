/**
 * The Export page's two period controls (D190): `RangeField` (Von, Bis and the quick picks, for the journal and the
 * statements) and `VatPeriodField` (the fixed MWST periods, for the MWST export). The page Prüfung has its own month
 * picker (`MonthPicker.tsx`): a review runs over a lockable month or year.
 */
import { useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { MonthField } from '../../components/MonthField';
import { Segmented } from '../../components/Segmented';
import { isIsoDate, isoToday, rangeOfShape, shapeOfRange } from './model';
import type { DateRange, RangeShape, VatGranularity, VatPeriodParts } from './model';

export interface RangeFieldProps {
  range: DateRange;
  /** `MM-DD`: «Jahr» is the business year. */
  fiscalYearStart: string;
  onRange: (range: DateRange) => void;
}

/**
 * D190: the export's date range, Von and Bis (both inclusive), and the quick picks Monat / Quartal / Jahr
 * that fill both with the whole month, quarter or year around Von (today while Von is empty). A range that
 * is none of the three shows no pick as chosen. The engine is the judge of a bad range (it refuses by
 * name, and the page says so), so a half-typed date never blocks typing here.
 */
export function RangeField({ range, fiscalYearStart, onRange }: RangeFieldProps) {
  const t = useT();
  const shape = shapeOfRange(range, fiscalYearStart);
  const fill = (next: RangeShape) => {
    if (next === 'custom') return;
    onRange(rangeOfShape(next, isIsoDate(range.from) ? range.from : isoToday(), fiscalYearStart));
  };
  return (
    <div className="rv-period ex-range">
      <label className="ex-range-bound">
        <span className="ex-range-word">{t('export.range.from')}</span>
        <DateField draft value={range.from || null} max="2999-12-31" onChange={(iso) => onRange({ from: iso ?? '', to: range.to })} />
      </label>
      <label className="ex-range-bound">
        <span className="ex-range-word">{t('export.range.to')}</span>
        <DateField draft value={range.to || null} max="2999-12-31" onChange={(iso) => onRange({ from: range.from, to: iso ?? '' })} />
      </label>
      <Segmented<RangeShape>
        label={t('export.range.label')}
        options={[
          { value: 'month', label: t('export.range.month') },
          { value: 'quarter', label: t('export.range.quarter') },
          { value: 'year', label: t('export.range.year') },
        ]}
        value={shape}
        onChange={fill}
      />
    </div>
  );
}

export interface VatPeriodFieldProps {
  granularity: VatGranularity;
  parts: VatPeriodParts;
  onGranularity: (g: VatGranularity) => void;
  onParts: (parts: VatPeriodParts) => void;
}

/**
 * D190: the MWST period picker. MWST keeps its fixed periods (MWSTG Art. 35), so the MWST export shows this
 * instead of the range: Quartal (effektiv), Halbjahr (Saldo), Monat or Jahr, emitting the label
 * `export_vat` parses (`2026-Q3`, `2026-H1`, `2026-07`, `2026`).
 */
export function VatPeriodField({ granularity, parts, onGranularity, onParts }: VatPeriodFieldProps) {
  const t = useT();
  const yearInput = (
    <label className="rv-period-input">
      <span className="visually-hidden">{t('export.vatPeriod.yearLabel')}</span>
      <input
        type="number"
        className="field rv-period-value rv-period-year"
        value={parts.year}
        min={1995}
        max={2999}
        step={1}
        onChange={(e) => onParts({ ...parts, year: e.target.value })}
      />
    </label>
  );
  return (
    <div className="rv-period">
      <Segmented<VatGranularity>
        label={t('export.vatPeriod.granularity')}
        options={[
          { value: 'quarter', label: t('export.vatPeriod.quarter') },
          { value: 'half', label: t('export.vatPeriod.half') },
          { value: 'month', label: t('export.vatPeriod.month') },
          { value: 'year', label: t('export.vatPeriod.year') },
        ]}
        value={granularity}
        onChange={onGranularity}
      />
      {granularity === 'month' ? (
        <MonthField ariaLabel={t('export.vatPeriod.monthLabel')} value={parts.month} onChange={(month) => onParts({ ...parts, month })} />
      ) : (
        yearInput
      )}
      {granularity === 'quarter' && (
        <Segmented
          label={t('export.vatPeriod.quarterLabel')}
          options={['Q1', 'Q2', 'Q3', 'Q4'].map((q) => ({ value: q, label: q }))}
          value={parts.quarter}
          onChange={(quarter) => onParts({ ...parts, quarter })}
        />
      )}
      {granularity === 'half' && (
        <Segmented
          label={t('export.vatPeriod.halfLabel')}
          options={['H1', 'H2'].map((h) => ({ value: h, label: h }))}
          value={parts.half}
          onChange={(half) => onParts({ ...parts, half })}
        />
      )}
    </div>
  );
}
