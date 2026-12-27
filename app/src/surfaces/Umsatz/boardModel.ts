/**
 * turnover-2, the Umsatz board as the Studio reads it: a chart's record and rules are the engine's own
 * (`core/settlement/turnoverSpec.ts`, a pure file), so the editor offers exactly what a write accepts and a change shows
 * at once as it will be stored. Every figure is the engine's (`turnover_chart_data`, `turnover_entries`); nothing here
 * computes one.
 */
import { formatDate, formatMoney } from '../../i18n';
import { monthName, monthShort, type InsightLocale } from '../../components/charts/insightScale';
import type { InsightCategory, InsightSeries, InsightText } from '../../components/charts/InsightChart';
import {
  isTime,
  normaliseTurnoverChart,
  turnoverMeasureDef,
  turnoverTitle,
  type TurnoverChart,
  type TurnoverDimension,
  type TurnoverMeasure,
} from '../../../../src/core/settlement/turnoverSpec.js';

export { isTime };
export type { TurnoverChart, TurnoverDimension, TurnoverMeasure };

/** A chart as the board answers it: `hidden` names what this seat may not see (a filter on a customer, a title). */
export type BoardChart = TurnoverChart & { hidden?: string[] };

export interface Window {
  from: string;
  to: string;
}

export interface Basis {
  minor: number;
  count: number;
}

export interface ChartSeries extends InsightSeries {
  measure: TurnoverMeasure;
  total: number | null;
  basis?: Basis[];
}

export interface ChartCategory extends InsightCategory {
  /** On the remainder row: how many names it stands for. */
  count?: number;
}

type Choice = { key: string; label: InsightText };

/** The `turnover_chart_data` answer. */
export interface ChartData {
  name: InsightText;
  unit: 'money' | 'count';
  currency: string;
  period: Window;
  compare?: ({ mode: string } & Window) | null;
  total: number | null;
  basis?: Basis;
  previousTotal?: number | null;
  categories: ChartCategory[];
  series: ChartSeries[];
  trend?: { key: string; label: InsightText; from: string; to: string; value: number | null }[];
  filters?: Partial<Record<TurnoverDimension, Choice[]>>;
  notes?: Note[];
  types: string[];
  vat?: { method: string; output: { amountMinor: number; formLines: string[] }; input: { amountMinor: number; formLines: string[] } | null };
  clearing?: string[];
  choices?: Record<TurnoverDimension, Choice[]>;
}

/** What a figure leaves out (`turnover_chart_data`, `notes`). */
export type Note = { code: 'nothing_booked' | 'nothing_together' | 'also_called' | 'clearing_shared' | 'clearing_moved'; label?: InsightText; others?: Choice[]; account?: string; accounts?: { number: string; amountMinor: number; elsewhere?: true }[]; confirm?: { system: string; processor: string }[] };

/** The value whose bookings are open: a category of a series, or without a key the total of the series. */
export interface OpenValue {
  chartId: string;
  key?: string;
  series?: string;
}

export const sameValue = (a: OpenValue | null, b: OpenValue | null): boolean => a !== null && b !== null && a.chartId === b.chartId && a.key === b.key && a.series === b.series;

export const DIMENSIONS = ['source', 'account', 'customer'] as const;
export const WIDTHS = [3, 6, 9, 12] as const;
export const VIEWS = ['mine', 'month', 'source', 'account', 'customer'] as const;
export type View = (typeof VIEWS)[number];

/** The words of the four widths: Viertel, Halb, Drei Viertel, Ganz. */
export const widthName = (w: number): string => (w <= 3 ? 'quarter' : w <= 6 ? 'half' : w <= 9 ? 'most' : 'full');
export const namedWidth = (w: number): number => WIDTHS.find((x) => w <= x) ?? 12;

export const isFixed = (c: Pick<TurnoverChart, 'measure'>): boolean => turnoverMeasureDef(c.measure).fixed;
export const isEvents = (c: Pick<TurnoverChart, 'measure'>): boolean => c.measure === 'settlements';
export const isFigure = (c: Pick<TurnoverChart, 'measure' | 'type'>): boolean => c.type === 'number' && !isEvents(c);
/** A chart whose height says how much of it shows: a list takes what it needs. */
export const hasHeight = (c: TurnoverChart): boolean => !isFixed(c) && c.type !== 'table' && (c.type === 'number' || isTime(c.groupBy));
export const isLook = (c: Pick<TurnoverChart, 'id'>): boolean => c.id.startsWith('look-');

/** A chart after a change, by the engine's own rules; the chart as it was when the change does not fit. */
export function changed(chart: BoardChart, changes: Record<string, unknown>): BoardChart {
  const n = normaliseTurnoverChart(changes, chart, { id: chart.id, palette: chart.palette, origin: chart.origin });
  if ('problem' in n) return chart;
  return chart.hidden === undefined ? n.chart : { ...n.chart, hidden: chart.hidden };
}

/** A new chart from the few fields that say what it is. */
export function complete(fields: Record<string, unknown>, palette: string): TurnoverChart {
  const n = normaliseTurnoverChart(fields, undefined, { id: 'neu', palette: palette as TurnoverChart['palette'], origin: 'person' });
  if ('problem' in n) throw new Error(`no chart: ${JSON.stringify(n.problem)}`);
  return n.chart;
}

export const nameOf = (c: TurnoverChart, locale: InsightLocale): string => c.title ?? turnoverTitle(c)[locale];
export const draftedName = (c: TurnoverChart, locale: InsightLocale): string => turnoverTitle(c)[locale];
export const measureLabel = (m: TurnoverMeasure, locale: InsightLocale): string => turnoverMeasureDef(m).label[locale];
export const measureShort = (m: TurnoverMeasure, locale: InsightLocale): string => turnoverMeasureDef(m).short[locale];

/**
 * What a read is asked for: the record itself, so a change shows before its write is back. A chart that holds something
 * this seat may not see is read by its id: only the engine knows all of it.
 */
export function refOf(chart: BoardChart): Record<string, unknown> {
  if ((chart.hidden ?? []).length > 0) return { chartId: chart.id };
  const { hidden: _h, titleSafe: _s, mark: _m, ...rest } = chart;
  return { chart: rest };
}

/** What the figures of a chart depend on: not its name, its place, its colours. */
export const figuresKey = (chart: BoardChart): string => {
  const { title: _t, titleSafe: _s, w: _w, h, mark: _m, palette: _p, lead: _l, origin: _o, ...rest } = chart;
  return JSON.stringify({ ...rest, long: chart.type === 'number' && h >= 2 });
};

/** The views at the top of the page: the turnover along one thing, never stored. */
export function looksOf(view: Exclude<View, 'mine'>, palette: string): TurnoverChart[] {
  if (view === 'month')
    return [
      complete({ id: 'look-month', measure: 'turnover', groupBy: 'month', type: 'bar', compare: 'previous_period', lead: true, w: 12, h: 2 }, palette),
      complete({ id: 'look-list', measure: 'turnover', groupBy: 'month', type: 'table', w: 12 }, palette),
    ];
  return [complete({ id: `look-${view}`, measure: 'turnover', groupBy: view, type: 'bar', top: 0, w: 12 }, palette)];
}

/** A view as a card of one's own: the names it lists end at ten. */
export function keptLook(view: Exclude<View, 'mine'>, palette: string): Record<string, unknown> {
  const { id: _id, mark: _m, ...rest } = looksOf(view, palette)[0]!;
  return view === 'month' ? rest : { ...rest, top: 10 };
}

/** Amounts in Rappen as money, sales as a number; an average without a sale has none. */
export function valueWords(value: number | null | undefined, unit: 'money' | 'count', currency = 'CHF'): string {
  if (value === null || value === undefined) return '–';
  return unit === 'count' ? String(value).replace(/\B(?=(\d{3})+(?!\d))/g, "'") : formatMoney(value, currency);
}

/** An amount under a column that names its currency (D311: «Netto CHF»); another currency than the column's stays in the row. */
export function amountIn(minor: number, currency = 'CHF', column = 'CHF'): string {
  const words = formatMoney(minor, currency);
  return currency === column ? words.slice(currency.length + 1) : words;
}

export function shareWords(value: number, total: number): string {
  if (total === 0) return '';
  const p = (value / total) * 100;
  return p > 0 && p < 1 ? '<1 %' : p > 99 && p < 100 ? '>99 %' : `${Math.round(p)} %`;
}

const lastDay = (iso: string): number => new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), 0)).getUTCDate();

/** A period in words: «Okt–Dez 2026», «Oktober 2026», «2026», else its days. */
export function windowWords({ from, to }: Window, locale: InsightLocale): string {
  if (!from.endsWith('-01') || Number(to.slice(8, 10)) !== lastDay(to)) return from === to ? formatDate(from) : `${formatDate(from)}–${formatDate(to)}`;
  const [y0, y1, m0, m1] = [from.slice(0, 4), to.slice(0, 4), from.slice(5, 7), to.slice(5, 7)];
  if (y0 !== y1) return `${monthShort(from, locale)} ${y0}–${monthShort(to, locale)} ${y1}`;
  if (m0 === '01' && m1 === '12') return y0;
  if (m0 === m1) return monthName(from.slice(0, 7), locale);
  return `${monthShort(from, locale)}–${monthShort(to, locale)} ${y0}`;
}

/** Where a run of small figures becomes one line, and everything else its own card. */
export type Item = { id: string; w: number; h: number; chart: BoardChart } | { id: string; w: number; h: number; strip: BoardChart[] };

export function itemsOf(charts: readonly BoardChart[], atLeast: number): Item[] {
  const out: Item[] = [];
  let run: BoardChart[] = [];
  const one = (chart: BoardChart): Item => ({ id: chart.id, w: chart.w, h: isEvents(chart) || chart.type === 'table' ? Math.min(2, chart.h) : chart.h, chart });
  const flush = () => {
    if (run.length >= atLeast) out.push({ id: `strip-${run[0]!.id}`, w: 12, h: 1, strip: run });
    else out.push(...run.map(one));
    run = [];
  };
  for (const c of charts) {
    if (isFigure(c) && c.w <= 3 && c.h === 1 && !isLook(c)) run.push(c);
    else {
      flush();
      out.push(one(c));
    }
  }
  flush();
  return out;
}
