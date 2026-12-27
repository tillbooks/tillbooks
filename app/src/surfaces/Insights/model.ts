/**
 * D303, the Insights page's shapes and the few pure helpers it needs: the chart spec the engine stores, the grid's
 * named widths, and a value's words in its unit. Every figure is the engine's (`insights_chart_data`,
 * `insights_drill`); nothing here computes one.
 */
import { formatDate, formatMoney } from '../../i18n';
import { monthShort, type InsightLocale } from '../../components/charts/insightScale';
import type { InsightChartType, InsightData, InsightText, InsightValueRef } from '../../components/charts/InsightChart';

export type { InsightValueRef };

export interface ChartSpec {
  id: string;
  title: string;
  measure: string;
  groupBy: string;
  split: string;
  period: string;
  from?: string;
  to?: string;
  compare: string;
  cumulative: boolean;
  type: InsightChartType;
  palette: string;
  w: number;
  h: number;
  top?: number;
  target?: number;
  warn?: number;
  origin: string;
  mark?: 'new' | 'changed';
}

export interface ChartData extends InsightData {
  chartId: string;
  measure: string;
  currency: string;
  from: string;
  to: string;
  asOf: string | null;
}

export type DrillRow =
  | { kind: 'line'; entryId: string; lineId: string; date: string; ref: string | null; description: string | null; accountNumber: string; accountName: string; amountMinor: number }
  | { kind: 'account'; accountNumber: string; accountName: string; amountMinor: number }
  | { kind: 'result'; amountMinor: number }
  | { kind: 'carry'; accountNumber?: string; accountName?: string; date: string; amountMinor: number }
  | { kind: 'open_item'; number: string | null; customerName: string | null; dueDate: string | null; daysOverdue: number; amountMinor: number }
  | { kind: 'figure'; code: 'tax_due' | 'input_tax' | 'input_tax_correction'; amountMinor: number }
  | { kind: 'flow'; date: string; flowKind: string; label: string | null; ref: string | null; amountMinor: number };

export interface DrillPart {
  role: 'value' | 'numerator' | 'denominator';
  label: InsightText;
  totalMinor: number;
  rowCount: number;
  truncated: boolean;
  rows: DrillRow[];
  source?: { tool: string; input: Record<string, unknown> };
}

export interface DrillOne {
  key: string;
  value: number | null;
  unit: 'money' | 'bp';
  currency: string;
  parts: DrillPart[];
}

export interface DrillAll {
  key: null;
  unit: 'money' | 'bp';
  currency: string;
  values: { key: string; label: InsightText; value: number; parts: DrillPart[] }[];
}

export type Marks = { new: number; changed: number };

/** The four named widths of the grid (S, M, L, Voll) and the rows a card may take. */
export const WIDTHS = [3, 6, 9, 12] as const;
export const ROWS = [1, 2, 3] as const;

export function sizeName(w: number): 's' | 'm' | 'l' | 'full' {
  return w <= 3 ? 's' : w <= 6 ? 'm' : w <= 9 ? 'l' : 'full';
}

/** The nearest named width to a dragged one. */
export function snapWidth(w: number): number {
  return WIDTHS.reduce((best, x) => (Math.abs(x - w) < Math.abs(best - w) ? x : best), WIDTHS[0] as number);
}

export function stepWidth(w: number, by: 1 | -1): number {
  const i = WIDTHS.findIndex((x) => x >= w);
  const at = i < 0 ? WIDTHS.length - 1 : i;
  return WIDTHS[Math.max(0, Math.min(WIDTHS.length - 1, at + by))] as number;
}

/** A value as words: money in the book's currency, a ratio in percent with one decimal. */
export function formatValue(value: number, unit: 'money' | 'bp', currency: string): string {
  if (unit === 'bp') return `${(value / 100).toFixed(1)} %`;
  return formatMoney(value, currency);
}

/** The chart's fields an update may send (every field but the id and the agent's mark). */
export function changesOf(chart: ChartSpec): Record<string, unknown> {
  const { id: _id, mark: _mark, origin: _origin, ...rest } = chart;
  return rest;
}

const WHOLE_MONTH = (from: string, to: string): boolean => from.endsWith('-01') && new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0)).getUTCDate() === Number(to.slice(8, 10));

/**
 * The time a chart stands for, under its title: the day of a balance (`22.12.2026`), a year (`2026`), months
 * (`Jan–Sep 2026`) or days. A year that is still running is its year: the axis marks where it stops.
 */
export function periodText(chart: Pick<ChartSpec, 'groupBy' | 'period'>, data: Pick<ChartData, 'from' | 'to' | 'asOf'>, locale: InsightLocale): string {
  const { from, to, asOf } = data;
  const overTime = ['month', 'quarter', 'year', 'week'].includes(chart.groupBy);
  if (asOf !== null && !overTime) return formatDate(asOf);
  const running = ['ytd', 'last_12_months'].includes(chart.period);
  if (chart.groupBy === 'week' || !from.endsWith('-01') || (!running && !WHOLE_MONTH(from, to))) return `${formatDate(from)}–${formatDate(to)}`;
  const [y0, y1] = [from.slice(0, 4), to.slice(0, 4)];
  const [m0, m1] = [monthShort(from, locale), monthShort(to, locale)];
  if (y0 !== y1) return `${m0} ${y0}–${m1} ${y1}`;
  if (from.slice(5, 7) === '01' && (chart.period === 'ytd' || to.slice(5, 7) === '12')) return y0;
  return m0 === m1 ? `${m0} ${y0}` : `${m0}–${m1} ${y0}`;
}

/**
 * The titles TILL drafts itself (the starter board, the role's proposals, the three questions), which the engine
 * writes in German, by their message key: a person who reads English gets them in English. A title a person or an
 * agent wrote is never touched.
 */
const DRAFTED: Readonly<Record<string, string>> = {
  'Umsatz pro Monat': 'revenueMonth',
  'Ergebnis kumuliert': 'resultRunning',
  Eigenkapitalquote: 'equityRatio',
  Bankbestand: 'bank',
  Erfolgsrechnung: 'incomeStatement',
  Bilanz: 'balanceSheet',
  'Grösste Aufwände': 'topExpenses',
  'Liquidität 90 Tage': 'liquidity',
  'Bruttogewinn-Marge': 'margin',
  'Debitoren nach Alter': 'receivables',
  'MWST-Schuld pro Quartal': 'vatQuarter',
  'Top-Kunden': 'customers',
  Personalaufwandquote: 'personnelRatio',
  'Aufwand pro Monat': 'expenseMonth',
  'Ergebnis pro Monat': 'resultMonth',
  'Umsatz pro Quartal': 'revenueQuarter',
  'Aufwand nach Konto': 'expenseAccount',
  'Umsatz kumuliert': 'revenueRunning',
  'Materialaufwand pro Quartal': 'materialQuarter',
  'Bankbestand nach Konto': 'bankAccount',
  'Personalaufwand pro Quartal': 'personnelQuarter',
  'Aufwand pro Monat nach KMU-Gruppe': 'expenseGroup',
  'Umsatz nach Kunde als Kreis': 'customerRing',
  'Ergebnis pro Quartal mit Vorjahr': 'resultQuarter',
};

export function draftedTitle(title: string, t: (key: string) => string): string {
  const key = Object.hasOwn(DRAFTED, title) ? DRAFTED[title] : undefined;
  return key === undefined ? title : t(`insights.drafted.${key}`);
}
