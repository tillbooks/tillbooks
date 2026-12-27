/**
 * The Journal's period: which days the list speaks of. A choice of the eye, never of the books: it lives in the page
 * and starts with `journal.period_start`.
 */
import type { Locale } from '../../i18n';
import { formatDate } from '../../i18n';
import { formatMonth } from '../../lib/format';

export interface Period {
  readonly from: string;
  readonly to: string;
}
export type PeriodStart = 'month' | 'quarter' | 'year';

const pad = (n: number): string => String(n).padStart(2, '0');
const lastDay = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();
const months = (year: number, first: number, last: number): Period => ({ from: `${year}-${pad(first)}-01`, to: `${year}-${pad(last)}-${pad(lastDay(year, last))}` });

/** The month, quarter or year a day lies in. */
export function periodOf(kind: PeriodStart, day: string): Period {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  if (kind === 'year') return months(year, 1, 12);
  if (kind === 'quarter') {
    const first = Math.floor((month - 1) / 3) * 3 + 1;
    return months(year, first, first + 2);
  }
  return months(year, month, month);
}

/** What the menu offers: this month and the two before, this quarter, this year. */
export function periodChoices(today: string): Period[] {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const back = (n: number): Period => {
    const at = year * 12 + (month - 1) - n;
    return months(Math.floor(at / 12), (at % 12) + 1, (at % 12) + 1);
  };
  return [back(0), back(1), back(2), periodOf('quarter', today), periodOf('year', today)];
}

export const samePeriod = (a: Period, b: Period): boolean => a.from === b.from && a.to === b.to;
export const inPeriod = (p: Period, day: string): boolean => day >= p.from && day <= p.to;

/** "Dezember 2026", "4. Quartal 2026", "2026", or the two days. `quarter` words the quarter. */
export function periodLabel(p: Period, locale: Locale, words: { quarter: (n: number, year: string) => string; range: (from: string, to: string) => string }): string {
  if (samePeriod(p, periodOf('month', p.from))) return formatMonth(p.from, locale);
  if (samePeriod(p, periodOf('quarter', p.from))) return words.quarter(Math.ceil(Number(p.from.slice(5, 7)) / 3), p.from.slice(0, 4));
  if (samePeriod(p, periodOf('year', p.from))) return p.from.slice(0, 4);
  return words.range(formatDate(p.from), formatDate(p.to));
}
