/**
 * D303 Insights: THE CHART SPEC and the MEASURE REGISTRY (§H-ENUM, owned here).
 *
 * A chart on a person's board is a small, closed record: what it measures, how it groups, over which period,
 * compared with what, drawn how, in which palette, how large, in what order (its place in the board array).
 * The same record is what the Studio edits, what an agent sends over MCP and what `insights.board` stores, so
 * the person and the agent use one set of controls (DESIGN.md, Insights: "the same controls for the person and
 * the agent over MCP").
 *
 * Every measure declares the A24 capabilities its figures need, ALL of them: the source verbs' own read gates
 * (`read_books` for the ledger and A08's statements, `read_sales` for the open items and the customer of a
 * posting document, `read_master_data` for the A19 bank register, `read_vat` for A07's return). A chart whose
 * measure the caller may not read is refused by the data verbs; its spec on the board discloses nothing.
 *
 * PURE: data and pure checks only, no Node dependency, so the Studio may import it at runtime for the labels and
 * the allowed groupings (the `prefDefs` precedent).
 */

import type { Capability } from '../access/capabilities.js';
import { INSIGHT_PALETTES } from '../customization/prefDefs/insights.js';
import type { InsightPalette } from '../customization/prefDefs/insights.js';

export { INSIGHT_PALETTES };
export type { InsightPalette };

/** Every measure a chart may show. */
export const INSIGHT_MEASURES = [
  'revenue',
  'material',
  'personnel',
  'other_expense',
  'expense',
  'result',
  'gross_margin',
  'personnel_ratio',
  'income_statement',
  'balance_sheet',
  'equity_ratio',
  'bank_balance',
  'ar_aging',
  'vat_due',
  'liquidity',
] as const;
export type InsightMeasure = (typeof INSIGHT_MEASURES)[number];

/** Every grouping a chart's categories may follow. */
export const INSIGHT_GROUPINGS = ['month', 'quarter', 'year', 'account', 'section', 'customer', 'step', 'side', 'bucket', 'week', 'none'] as const;
export type InsightGrouping = (typeof INSIGHT_GROUPINGS)[number];

/** How a time series is split into stacked series (a flow measure over months). */
export const INSIGHT_SPLITS = ['none', 'section'] as const;
export type InsightSplit = (typeof INSIGHT_SPLITS)[number];

export const INSIGHT_TYPES = ['bar', 'line', 'area', 'donut', 'stack', 'waterfall', 'number', 'table'] as const;
export type InsightType = (typeof INSIGHT_TYPES)[number];

export const INSIGHT_PERIODS = ['ytd', 'this_year', 'last_year', 'last_12_months', 'this_quarter', 'last_quarter', 'this_month', 'last_90_days', 'custom'] as const;
export type InsightPeriod = (typeof INSIGHT_PERIODS)[number];

export const INSIGHT_COMPARES = ['none', 'previous_year'] as const;
export type InsightCompare = (typeof INSIGHT_COMPARES)[number];

/** Where a chart came from: the drafted starter board, a role proposal, an asked question, the agent, the person. */
export const INSIGHT_ORIGINS = ['starter', 'role', 'ask', 'agent', 'person'] as const;
export type InsightOrigin = (typeof INSIGHT_ORIGINS)[number];

/** A chart the agent added or changed and the person has not seen yet (the counter in the head, D303 point 5). */
export const INSIGHT_MARKS = ['new', 'changed'] as const;
export type InsightMark = (typeof INSIGHT_MARKS)[number];

/** The 12-column grid (DESIGN.md: the Übersicht's grid). S, M, L and Voll are 3, 6, 9 and 12 columns. */
export const GRID_COLUMNS = 12;
export const MAX_ROWS = 3;
/** The most charts one board holds; the stored board must also fit `insights.board`'s byte ceiling. */
export const MAX_CHARTS = 40;
/** How many accounts or customers a category chart names before the rest is one «Übrige» bar. */
export const TOP_DEFAULT = 5;
export const TOP_MAX = 12;

export type Unit = 'money' | 'bp';
/** What kind of money a measure is: blue in, ochre out (DESIGN.md, Insights colours), or both. */
export type MoneyRole = 'in' | 'out' | 'net';

export interface Text {
  en: string;
  'de-CH': string;
}

export interface MeasureDef {
  readonly measure: InsightMeasure;
  readonly label: Text;
  readonly unit: Unit;
  readonly role: MoneyRole;
  /** The groupings this measure answers; the first is the default. */
  readonly groupings: readonly InsightGrouping[];
  readonly defaultType: InsightType;
  /** True when the figure is a stock at a day (a balance), false when it is a flow over a period. */
  readonly asOf: boolean;
  /** The A24 capabilities the caller must hold, ALL of them. */
  readonly requires: readonly Capability[];
  /** May split a time series by statement position. */
  readonly splits: boolean;
  /** May be compared with the previous year and summed up cumulatively. */
  readonly comparable: boolean;
}

const TIME: readonly InsightGrouping[] = ['month', 'quarter', 'year'];

export const MEASURE_DEFS: readonly MeasureDef[] = [
  { measure: 'revenue', label: { en: 'Net revenue', 'de-CH': 'Nettoerlöse' }, unit: 'money', role: 'in', groupings: [...TIME, 'account', 'customer', 'none'], defaultType: 'bar', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'material', label: { en: 'Material expenses', 'de-CH': 'Materialaufwand' }, unit: 'money', role: 'out', groupings: [...TIME, 'account', 'none'], defaultType: 'bar', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'personnel', label: { en: 'Personnel expenses', 'de-CH': 'Personalaufwand' }, unit: 'money', role: 'out', groupings: [...TIME, 'account', 'none'], defaultType: 'bar', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'other_expense', label: { en: 'Other operating expenses', 'de-CH': 'Übriger Aufwand' }, unit: 'money', role: 'out', groupings: [...TIME, 'account', 'none'], defaultType: 'bar', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'expense', label: { en: 'Total expenses', 'de-CH': 'Aufwand gesamt' }, unit: 'money', role: 'out', groupings: [...TIME, 'account', 'section', 'none'], defaultType: 'bar', asOf: false, requires: ['read_books'], splits: true, comparable: true },
  { measure: 'result', label: { en: 'Result', 'de-CH': 'Ergebnis' }, unit: 'money', role: 'net', groupings: [...TIME, 'section', 'none'], defaultType: 'bar', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'gross_margin', label: { en: 'Gross margin', 'de-CH': 'Bruttogewinn-Marge' }, unit: 'bp', role: 'in', groupings: [...TIME, 'none'], defaultType: 'line', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'personnel_ratio', label: { en: 'Personnel expense ratio', 'de-CH': 'Personalaufwandquote' }, unit: 'bp', role: 'out', groupings: [...TIME, 'none'], defaultType: 'line', asOf: false, requires: ['read_books'], splits: false, comparable: true },
  { measure: 'income_statement', label: { en: 'Income statement', 'de-CH': 'Erfolgsrechnung' }, unit: 'money', role: 'net', groupings: ['step'], defaultType: 'waterfall', asOf: false, requires: ['read_books'], splits: false, comparable: false },
  { measure: 'balance_sheet', label: { en: 'Balance sheet', 'de-CH': 'Bilanz' }, unit: 'money', role: 'net', groupings: ['side'], defaultType: 'stack', asOf: true, requires: ['read_books'], splits: false, comparable: false },
  { measure: 'equity_ratio', label: { en: 'Equity ratio', 'de-CH': 'Eigenkapitalquote' }, unit: 'bp', role: 'in', groupings: ['none'], defaultType: 'number', asOf: true, requires: ['read_books'], splits: false, comparable: false },
  { measure: 'bank_balance', label: { en: 'Bank balance', 'de-CH': 'Bankbestand' }, unit: 'money', role: 'in', groupings: ['none', 'month', 'account'], defaultType: 'number', asOf: true, requires: ['read_books', 'read_master_data'], splits: false, comparable: false },
  { measure: 'ar_aging', label: { en: 'Receivables by age', 'de-CH': 'Debitoren nach Alter' }, unit: 'money', role: 'in', groupings: ['bucket', 'none'], defaultType: 'bar', asOf: true, requires: ['read_sales'], splits: false, comparable: false },
  { measure: 'vat_due', label: { en: 'VAT due', 'de-CH': 'MWST-Schuld' }, unit: 'money', role: 'out', groupings: ['quarter', 'none'], defaultType: 'bar', asOf: false, requires: ['read_vat'], splits: false, comparable: false },
  { measure: 'liquidity', label: { en: 'Liquidity forecast', 'de-CH': 'Liquidität' }, unit: 'money', role: 'in', groupings: ['week'], defaultType: 'line', asOf: true, requires: ['read_books'], splits: false, comparable: false },
];

const DEF_BY_MEASURE: ReadonlyMap<string, MeasureDef> = new Map(MEASURE_DEFS.map((d) => [d.measure, d]));

export function measureDef(measure: unknown): MeasureDef | undefined {
  return typeof measure === 'string' ? DEF_BY_MEASURE.get(measure) : undefined;
}

/** The capabilities a chart needs: its measure's, plus `read_sales` for the customer of a posting document. */
export function chartRequires(spec: Pick<ChartSpec, 'measure' | 'groupBy'>): readonly Capability[] {
  const def = measureDef(spec.measure);
  const base = def?.requires ?? ['read_books'];
  return spec.groupBy === 'customer' ? [...new Set<Capability>([...base, 'read_sales'])] : base;
}

/** One chart on a board. Order is the board array's order. */
export interface ChartSpec {
  id: string;
  title: string;
  measure: InsightMeasure;
  groupBy: InsightGrouping;
  split: InsightSplit;
  period: InsightPeriod;
  /** `custom` only. */
  from?: string;
  to?: string;
  compare: InsightCompare;
  cumulative: boolean;
  type: InsightType;
  palette: InsightPalette;
  /** Columns on the 12-column grid. */
  w: number;
  /** Rows, 1 to 3. */
  h: number;
  /** How many accounts or customers are named before «Übrige». */
  top?: number;
  /** A goal line: Rappen for money, basis points for a ratio. */
  target?: number;
  /** A warning line, same unit. */
  warn?: number;
  origin: InsightOrigin;
  mark?: InsightMark;
}

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TITLE = 80;

const FIELDS = ['id', 'title', 'measure', 'groupBy', 'split', 'period', 'from', 'to', 'compare', 'cumulative', 'type', 'palette', 'w', 'h', 'top', 'target', 'warn', 'origin', 'mark'] as const;

function oneOf<T extends string>(values: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (values as readonly string[]).includes(v);
}

function realDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** The title a chart gets when nobody named it: the measure and its grouping, in German first. */
export function defaultTitle(measure: InsightMeasure, groupBy: InsightGrouping, locale: 'de-CH' | 'en' = 'de-CH'): string {
  const def = measureDef(measure);
  const name = def?.label[locale] ?? measure;
  const by: Record<string, Text> = {
    month: { en: 'per month', 'de-CH': 'pro Monat' },
    quarter: { en: 'per quarter', 'de-CH': 'pro Quartal' },
    year: { en: 'per year', 'de-CH': 'pro Jahr' },
    account: { en: 'by account', 'de-CH': 'nach Konto' },
    section: { en: 'by group', 'de-CH': 'nach Gruppe' },
    customer: { en: 'by customer', 'de-CH': 'nach Kunde' },
    week: { en: 'per week', 'de-CH': 'pro Woche' },
  };
  const suffix = by[groupBy];
  return suffix === undefined ? name : `${name} ${suffix[locale]}`;
}

export type SpecProblem = { field: string; reason: string; allowed?: readonly (string | number)[] };

/**
 * Validate and complete a chart spec. `base` is the chart being changed (absent for a new chart): the given
 * fields override it, and a change of measure re-derives the grouping and type when they no longer fit.
 * Unknown fields are refused, never ignored, so an agent learns its typo.
 */
export function normaliseSpec(given: unknown, base: ChartSpec | undefined, fallback: { id: string; palette: InsightPalette; origin: InsightOrigin }): { spec: ChartSpec } | { problem: SpecProblem } {
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return { problem: { field: 'chart', reason: 'not_an_object' } };
  const g = given as Record<string, unknown>;
  for (const k of Object.keys(g)) {
    if (!(FIELDS as readonly string[]).includes(k)) return { problem: { field: k, reason: 'unknown_field', allowed: FIELDS } };
  }
  const pick = <K extends keyof ChartSpec>(k: K): unknown => (k in g && g[k] !== undefined ? g[k] : base?.[k]);

  const measure = pick('measure');
  if (!oneOf(INSIGHT_MEASURES, measure)) return { problem: { field: 'measure', reason: 'unknown_measure', allowed: INSIGHT_MEASURES } };
  const def = measureDef(measure)!;
  const measureChanged = base !== undefined && base.measure !== measure;

  const id = pick('id') ?? fallback.id;
  if (typeof id !== 'string' || !ID.test(id)) return { problem: { field: 'id', reason: 'malformed_id' } };

  const groupBy: unknown = 'groupBy' in g ? g.groupBy : measureChanged && base !== undefined && !def.groupings.includes(base.groupBy) ? def.groupings[0] : (base?.groupBy ?? def.groupings[0]);
  if (!oneOf(INSIGHT_GROUPINGS, groupBy)) return { problem: { field: 'groupBy', reason: 'unknown_grouping', allowed: def.groupings } };
  if (!def.groupings.includes(groupBy)) return { problem: { field: 'groupBy', reason: 'not_for_measure', allowed: def.groupings } };

  const split = pick('split') ?? 'none';
  if (!oneOf(INSIGHT_SPLITS, split)) return { problem: { field: 'split', reason: 'unknown_split', allowed: INSIGHT_SPLITS } };
  if (split !== 'none' && (!def.splits || !TIME.includes(groupBy))) return { problem: { field: 'split', reason: 'not_for_measure', allowed: ['none'] } };

  const period = pick('period') ?? 'ytd';
  if (!oneOf(INSIGHT_PERIODS, period)) return { problem: { field: 'period', reason: 'unknown_period', allowed: INSIGHT_PERIODS } };
  let from: string | undefined;
  let to: string | undefined;
  if (period === 'custom') {
    const f = pick('from');
    const t = pick('to');
    if (typeof f !== 'string' || !realDate(f)) return { problem: { field: 'from', reason: 'needs_a_date' } };
    if (typeof t !== 'string' || !realDate(t)) return { problem: { field: 'to', reason: 'needs_a_date' } };
    if (f > t) return { problem: { field: 'to', reason: 'before_from' } };
    from = f;
    to = t;
  }

  let compare: unknown = pick('compare') ?? 'none';
  if (!oneOf(INSIGHT_COMPARES, compare)) return { problem: { field: 'compare', reason: 'unknown_compare', allowed: INSIGHT_COMPARES } };
  if (compare !== 'none' && !def.comparable) {
    if ('compare' in g) return { problem: { field: 'compare', reason: 'not_for_measure', allowed: ['none'] } };
    compare = 'none';
  }

  let cumulative: unknown = pick('cumulative') ?? false;
  if (typeof cumulative !== 'boolean') return { problem: { field: 'cumulative', reason: 'not_a_boolean' } };
  if (cumulative && (def.unit !== 'money' || !TIME.includes(groupBy))) {
    if ('cumulative' in g) return { problem: { field: 'cumulative', reason: 'not_for_measure' } };
    cumulative = false;
  }

  let type: unknown = 'type' in g ? g.type : measureChanged ? def.defaultType : (base?.type ?? def.defaultType);
  if (!oneOf(INSIGHT_TYPES, type)) return { problem: { field: 'type', reason: 'unknown_type', allowed: INSIGHT_TYPES } };
  if (groupBy === 'none' && type !== 'number' && type !== 'table') type = 'number';
  if (type === 'number' && groupBy !== 'none' && !('type' in g)) type = def.defaultType === 'number' ? 'bar' : def.defaultType;

  const palette = pick('palette') ?? fallback.palette;
  if (!oneOf(INSIGHT_PALETTES, palette)) return { problem: { field: 'palette', reason: 'unknown_palette', allowed: INSIGHT_PALETTES } };

  const w = pick('w') ?? (type === 'number' ? 3 : 6);
  if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > GRID_COLUMNS) return { problem: { field: 'w', reason: 'out_of_range', allowed: [1, GRID_COLUMNS] } };
  const h = pick('h') ?? (type === 'number' ? 1 : 2);
  if (typeof h !== 'number' || !Number.isInteger(h) || h < 1 || h > MAX_ROWS) return { problem: { field: 'h', reason: 'out_of_range', allowed: [1, MAX_ROWS] } };

  const top = pick('top');
  if (top !== undefined && (typeof top !== 'number' || !Number.isInteger(top) || top < 1 || top > TOP_MAX)) return { problem: { field: 'top', reason: 'out_of_range', allowed: [1, TOP_MAX] } };
  for (const k of ['target', 'warn'] as const) {
    const v = pick(k);
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isInteger(v))) return { problem: { field: k, reason: 'not_an_integer' } };
  }

  const origin = pick('origin') ?? fallback.origin;
  if (!oneOf(INSIGHT_ORIGINS, origin)) return { problem: { field: 'origin', reason: 'unknown_origin', allowed: INSIGHT_ORIGINS } };
  const mark = pick('mark');
  if (mark !== undefined && mark !== null && !oneOf(INSIGHT_MARKS, mark)) return { problem: { field: 'mark', reason: 'unknown_mark', allowed: INSIGHT_MARKS } };

  const givenTitle: unknown = 'title' in g ? g.title : measureChanged || base === undefined ? undefined : base.title;
  if (givenTitle !== undefined && givenTitle !== null && typeof givenTitle !== 'string') return { problem: { field: 'title', reason: 'not_a_string' } };
  const title = typeof givenTitle === 'string' && givenTitle.trim() !== '' ? givenTitle.trim() : defaultTitle(measure, groupBy);
  if (title.length === 0 || title.length > MAX_TITLE) return { problem: { field: 'title', reason: 'length', allowed: [1, MAX_TITLE] } };

  const spec: ChartSpec = { id, title, measure, groupBy, split, period, compare: compare as InsightCompare, cumulative: cumulative as boolean, type: type as InsightType, palette, w, h, origin };
  if (from !== undefined && to !== undefined) {
    spec.from = from;
    spec.to = to;
  }
  if (typeof top === 'number') spec.top = top;
  const target = pick('target');
  const warn = pick('warn');
  if (typeof target === 'number') spec.target = target;
  if (typeof warn === 'number') spec.warn = warn;
  if (typeof mark === 'string') spec.mark = mark as InsightMark;
  return { spec };
}
