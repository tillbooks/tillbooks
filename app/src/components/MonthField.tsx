/**
 * STOP 3 (class c, 25.11.2026), shared since 23.12.2026: a month (`YYYY-MM`) as the shared `Select` of months, never a native
 * `<input type="month">` (which shows the browser's locale and its own calendar glyph). The list runs from ten years
 * back to two years ahead, newest first, each month in the person's language ("November 2026").
 */
import { useMemo } from 'react';

import { useI18n } from '../i18n';
import { Select } from './Select';
import { bookThisYear } from '../lib/bookDay';

export interface MonthFieldProps {
  /** The month as `YYYY-MM`, or '' for none. */
  value: string;
  onChange: (month: string) => void;
  id?: string;
  ariaLabel?: string;
  /** Shown while no month is chosen. */
  placeholder?: string;
  disabled?: boolean;
  className?: string;
}

/** The months from `fromYear`-01 to `toYear`-12, newest first, as `YYYY-MM`. */
export function monthRange(fromYear: number, toYear: number): string[] {
  const out: string[] = [];
  for (let y = toYear; y >= fromYear; y -= 1) {
    for (let m = 12; m >= 1; m -= 1) out.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  return out;
}

export function MonthField({ value, onChange, id, ariaLabel, placeholder, disabled, className }: MonthFieldProps) {
  const { locale } = useI18n();
  // The book's year is read at render (the zone seam re-cut), never frozen inside the memo.
  const year = bookThisYear();
  const options = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'de-CH', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    const months = monthRange(year - 10, year + 2);
    // A stored month outside the window still shows as itself.
    if (value !== '' && !months.includes(value)) months.unshift(value);
    return months.map((m) => ({ value: m, label: fmt.format(new Date(`${m}-01T00:00:00Z`)) }));
  }, [locale, value, year]);
  return (
    <Select
      value={value}
      onChange={onChange}
      options={options}
      {...(id !== undefined ? { id } : {})}
      {...(ariaLabel !== undefined ? { ariaLabel } : {})}
      {...(placeholder !== undefined ? { placeholder } : {})}
      {...(disabled !== undefined ? { disabled } : {})}
      {...(className !== undefined ? { className } : {})}
      fitLongest
    />
  );
}
