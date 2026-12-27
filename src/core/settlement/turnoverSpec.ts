/**
 * ONE CHART ON THE UMSATZ BOARD (turnover-2, the owner's picks of 22.12.2026): what it shows, along what, for when, and
 * how it looks. The record and its rules are the Insights ones (`core/insights/spec.ts`: a complete spec out of what is
 * given and what was there, an unknown or unfitting field refused by name, a field that no longer fits after a change
 * put right), with what the turnover needs on top:
 *
 *  - `measure` is a figure of the Umsatz page; `also` draws further figures of the same unit beside it;
 *  - `groupBy` and `split` know the source; `only` keeps chosen sources, accounts or customers;
 *  - `period` may be `page`, the period the page stands on (the default), or a period of the chart's own;
 *  - `compare` knows the previous period beside the previous year;
 *  - `lead` puts the total large beside the chart; `top` 0 names every row.
 *
 * Three figures are lines of the VAT or of the work to do (`output_vat`, `fee_input_vat`, `to_book`), and `settlements`
 * is the list of settlement events: a person places and sizes them, and nothing else about them can be changed.
 */

import { INSIGHT_PALETTES } from '../customization/prefDefs/insights.js';
import type { InsightPalette } from '../customization/prefDefs/insights.js';
import { GRID_COLUMNS, INSIGHT_MARKS, INSIGHT_ORIGINS, MAX_ROWS } from '../insights/spec.js';
import type { InsightMark, InsightOrigin, SpecProblem, Text } from '../insights/spec.js';
import { isSettlementDay } from './format.js';
import type { TurnoverCompare } from './turnover.js';

export const TURNOVER_MEASURES = ['turnover', 'sales', 'average', 'payouts', 'output_vat', 'fee_input_vat', 'to_book', 'settlements'] as const;
export type TurnoverMeasure = (typeof TURNOVER_MEASURES)[number];

export const TURNOVER_GROUPINGS = ['month', 'quarter', 'source', 'account', 'customer', 'none'] as const;
export type TurnoverGrouping = (typeof TURNOVER_GROUPINGS)[number];

export const TURNOVER_DIMENSIONS = ['source', 'account', 'customer'] as const;
export type TurnoverDimension = (typeof TURNOVER_DIMENSIONS)[number];

export const TURNOVER_SPLITS = ['none', ...TURNOVER_DIMENSIONS] as const;
export type TurnoverSplit = (typeof TURNOVER_SPLITS)[number];

export const TURNOVER_TYPES = ['bar', 'line', 'area', 'donut', 'stack', 'number', 'table'] as const;
export type TurnoverType = (typeof TURNOVER_TYPES)[number];

export const TURNOVER_PERIODS = ['page', 'this_month', 'this_quarter', 'this_year', 'last_12_months', 'last_year', 'custom'] as const;
export type TurnoverPeriod = (typeof TURNOVER_PERIODS)[number];

/** The longest window one read answers: two years and a leap day. Here, not in `turnover.ts`: the Studio reads this file. */
export const TURNOVER_MAX_DAYS = 732;

const COMPARES: readonly TurnoverCompare[] = ['none', 'previous_period', 'previous_year'];

export const TURNOVER_ROWS_DEFAULT = 10;
export const TURNOVER_ROWS_MAX = 100;
const MAX_ALSO = 2;
const MAX_ONLY = 50;

export interface TurnoverMeasureDef {
  measure: TurnoverMeasure;
  label: Text;
  /** The name beside another figure or before «nach Quelle», where «exkl. MWST» would only be in the way. */
  short: Text;
  unit: 'money' | 'count';
  /** The parts add up to the whole, so it may be split, stacked or drawn as a ring. An average may not. */
  adds: boolean;
  groupings: readonly TurnoverGrouping[];
  /** A person places and sizes it, and nothing more. */
  fixed: boolean;
  /** Read from the review of what is not booked yet (`settlement_review`), never from the books. */
  fromReview: boolean;
}

const ALL: readonly TurnoverGrouping[] = TURNOVER_GROUPINGS;

export const TURNOVER_MEASURE_DEFS: readonly TurnoverMeasureDef[] = [
  { measure: 'turnover', label: { en: 'Turnover excl. VAT', 'de-CH': 'Umsatz exkl. MWST' }, short: { en: 'Turnover', 'de-CH': 'Umsatz' }, unit: 'money', adds: true, groupings: ALL, fixed: false, fromReview: false },
  { measure: 'sales', label: { en: 'Sales from settlements', 'de-CH': 'Verkäufe aus Abrechnungen' }, short: { en: 'Sales from settlements', 'de-CH': 'Verkäufe aus Abrechnungen' }, unit: 'count', adds: true, groupings: ALL, fixed: false, fromReview: false },
  { measure: 'average', label: { en: 'Average per sale from settlements', 'de-CH': 'Ø pro Verkauf aus Abrechnungen' }, short: { en: 'Average per sale from settlements', 'de-CH': 'Ø pro Verkauf aus Abrechnungen' }, unit: 'money', adds: false, groupings: ALL, fixed: false, fromReview: false },
  { measure: 'payouts', label: { en: 'Payouts', 'de-CH': 'Auszahlungen' }, short: { en: 'Payouts', 'de-CH': 'Auszahlungen' }, unit: 'money', adds: true, groupings: ['month', 'quarter', 'source', 'none'], fixed: false, fromReview: false },
  { measure: 'output_vat', label: { en: 'VAT from settlements', 'de-CH': 'MWST aus Abrechnungen' }, short: { en: 'VAT from settlements', 'de-CH': 'MWST aus Abrechnungen' }, unit: 'money', adds: true, groupings: ['none'], fixed: true, fromReview: false },
  { measure: 'fee_input_vat', label: { en: 'Input VAT on fees', 'de-CH': 'Vorsteuer auf Gebühren' }, short: { en: 'Input VAT on fees', 'de-CH': 'Vorsteuer auf Gebühren' }, unit: 'money', adds: true, groupings: ['none'], fixed: true, fromReview: false },
  { measure: 'to_book', label: { en: 'To book', 'de-CH': 'Zu buchen' }, short: { en: 'To book', 'de-CH': 'Zu buchen' }, unit: 'count', adds: true, groupings: ['none'], fixed: true, fromReview: true },
  { measure: 'settlements', label: { en: 'Settlements', 'de-CH': 'Abrechnungen' }, short: { en: 'Settlements', 'de-CH': 'Abrechnungen' }, unit: 'count', adds: true, groupings: ['none'], fixed: true, fromReview: true },
];

const DEF: ReadonlyMap<string, TurnoverMeasureDef> = new Map(TURNOVER_MEASURE_DEFS.map((d) => [d.measure, d]));
export const turnoverMeasureDef = (m: TurnoverMeasure): TurnoverMeasureDef => DEF.get(m) as TurnoverMeasureDef;

export type TurnoverOnly = Partial<Record<TurnoverDimension, string[]>>;

export interface TurnoverChart {
  id: string;
  /** The person's own title; without one the chart is named by what it shows (`turnoverTitle`). */
  title?: string;
  /** The title was written by a seat that could not see a payer (`turnoverMask.ts`); set by the board, never given. */
  titleSafe?: true;
  measure: TurnoverMeasure;
  also?: TurnoverMeasure[];
  groupBy: TurnoverGrouping;
  split: TurnoverSplit;
  only?: TurnoverOnly;
  period: TurnoverPeriod;
  /** `custom` only. */
  from?: string;
  to?: string;
  compare: TurnoverCompare;
  type: TurnoverType;
  palette: InsightPalette;
  /** The total stands large beside the chart. */
  lead: boolean;
  /** Rows named before «Übrige» or «Alle zeigen»; 0 names all. */
  top: number;
  w: number;
  h: number;
  origin: InsightOrigin;
  mark?: InsightMark;
}

const FIELDS = ['id', 'title', 'measure', 'also', 'groupBy', 'split', 'only', 'period', 'from', 'to', 'compare', 'type', 'palette', 'lead', 'top', 'w', 'h', 'origin', 'mark'] as const;
/** What the engine says about a chart and never takes: sent back with the chart, it is passed over. */
const SAID = new Set(['titleSafe', 'hidden', 'name']);
/** What a fixed chart may be given: its place and its size. */
const PLACE = new Set(['id', 'measure', 'w', 'h', 'origin', 'mark']);

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_TITLE = 80;

export const isTime = (g: TurnoverGrouping): boolean => g === 'month' || g === 'quarter';

/** The types that suit a grouping; the data may take the ring away again (`typesForData` in `turnoverChart.ts`). */
export function typesOf(c: Pick<TurnoverChart, 'measure' | 'also' | 'groupBy' | 'split'>): TurnoverType[] {
  const def = turnoverMeasureDef(c.measure);
  if (c.measure === 'settlements') return ['table'];
  if (c.groupBy === 'none') return ['number'];
  const many = (c.also ?? []).length > 0;
  if (isTime(c.groupBy)) {
    if (c.split !== 'none') return ['stack', 'line', 'table'];
    return many ? ['bar', 'line', 'table'] : ['bar', 'line', 'area', 'table'];
  }
  return def.adds && !many ? ['bar', 'donut', 'table'] : ['bar', 'table'];
}

/** The groupings every figure of the chart answers. */
export function groupingsOf(c: Pick<TurnoverChart, 'measure' | 'also'>): TurnoverGrouping[] {
  const also = (c.also ?? []).map(turnoverMeasureDef);
  return turnoverMeasureDef(c.measure).groupings.filter((g) => (also.length === 0 || g !== 'none') && also.every((d) => d.groupings.includes(g)));
}

/** The figures that may stand beside this one. */
export function alsoOf(c: Pick<TurnoverChart, 'measure' | 'also' | 'groupBy'>): TurnoverMeasure[] {
  const def = turnoverMeasureDef(c.measure);
  if (def.fixed || c.groupBy === 'none') return [];
  return TURNOVER_MEASURE_DEFS.filter((d) => !d.fixed && d.measure !== c.measure && !(c.also ?? []).includes(d.measure) && d.unit === def.unit && d.groupings.includes(c.groupBy)).map((d) => d.measure);
}

/** The dimensions a chart may be split by and filtered on: the ones every one of its figures has. */
export function dimensionsOf(c: Pick<TurnoverChart, 'measure' | 'also'>): TurnoverDimension[] {
  const g = [c.measure, ...(c.also ?? [])].map((m) => turnoverMeasureDef(m).groupings);
  return TURNOVER_DIMENSIONS.filter((d) => g.every((x) => x.includes(d)));
}

export const splitsOf = (c: Pick<TurnoverChart, 'measure' | 'also' | 'groupBy'>): TurnoverSplit[] =>
  (c.also ?? []).length > 0 || !isTime(c.groupBy) || !turnoverMeasureDef(c.measure).adds ? ['none'] : ['none', ...dimensionsOf(c)];

export const comparesOf = (c: Pick<TurnoverChart, 'measure' | 'also' | 'split' | 'type'>): readonly TurnoverCompare[] =>
  turnoverMeasureDef(c.measure).fixed || (c.also ?? []).length > 0 || c.split !== 'none' || c.type === 'donut' ? ['none'] : COMPARES;

const BY: Partial<Record<TurnoverGrouping, Text>> = {
  month: { en: 'per month', 'de-CH': 'pro Monat' },
  quarter: { en: 'per quarter', 'de-CH': 'pro Quartal' },
  source: { en: 'by source', 'de-CH': 'nach Quelle' },
  account: { en: 'by account', 'de-CH': 'nach Konto' },
  customer: { en: 'by customer', 'de-CH': 'nach Kunde' },
};
const AND: Record<TurnoverDimension, Text> = {
  source: { en: 'and source', 'de-CH': 'und Quelle' },
  account: { en: 'and account', 'de-CH': 'und Konto' },
  customer: { en: 'and customer', 'de-CH': 'und Kunde' },
};

/** What the chart is called while nobody named it: its figures and what they stand along. */
export function turnoverTitle(c: Pick<TurnoverChart, 'measure' | 'also' | 'groupBy' | 'split'>): Text {
  const word = (l: 'en' | 'de-CH'): string => {
    const all = [c.measure, ...(c.also ?? [])].map(turnoverMeasureDef);
    const name = all.length > 1 ? all.map((d) => d.short[l]).join(l === 'en' ? ' and ' : ' und ') : c.groupBy === 'none' ? all[0]!.label[l] : all[0]!.short[l];
    return [name, BY[c.groupBy]?.[l], c.split === 'none' ? undefined : AND[c.split][l]].filter((x) => x !== undefined).join(' ');
  };
  return { en: word('en'), 'de-CH': word('de-CH') };
}

const oneOf = <T extends string>(values: readonly T[], v: unknown): v is T => typeof v === 'string' && (values as readonly string[]).includes(v);
const whole = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

function readOnly(v: unknown, dims: readonly TurnoverDimension[]): { only: TurnoverOnly | undefined } | { problem: SpecProblem } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { problem: { field: 'only', reason: 'not_an_object', allowed: TURNOVER_DIMENSIONS } };
  const only: TurnoverOnly = {};
  for (const [dim, keys] of Object.entries(v)) {
    if (keys === undefined || keys === null) continue;
    if (!oneOf(dims, dim)) return { problem: { field: `only.${dim}`, reason: 'not_for_measure', allowed: dims } };
    if (!Array.isArray(keys) || keys.length > MAX_ONLY || keys.some((k) => typeof k !== 'string' || k.length === 0 || k.length > 300)) return { problem: { field: `only.${dim}`, reason: 'needs_keys', allowed: [0, MAX_ONLY] } };
    if (keys.length > 0) only[dim] = [...new Set(keys as string[])];
  }
  return { only: Object.keys(only).length === 0 ? undefined : only };
}

/**
 * A complete chart from `given` over `base`. What is given and does not fit is refused by name; what stood there and no
 * longer fits after the change is put right (a chart that turns into a ring drops its comparison). `null` clears an
 * optional field, so sending a whole earlier chart back restores it exactly.
 */
export function normaliseTurnoverChart(given: unknown, base: TurnoverChart | undefined, fallback: { id: string; palette: InsightPalette; origin: InsightOrigin }): { chart: TurnoverChart } | { problem: SpecProblem } {
  if (typeof given !== 'object' || given === null || Array.isArray(given)) return { problem: { field: 'chart', reason: 'not_an_object' } };
  const g: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(given)) {
    if (SAID.has(k) || v === undefined) continue;
    if (!(FIELDS as readonly string[]).includes(k)) return { problem: { field: k, reason: 'unknown_field', allowed: FIELDS } };
    g[k] = v;
  }
  const said = (k: string): boolean => k in g;
  const pick = (k: keyof TurnoverChart): unknown => (said(k) ? g[k] : base?.[k]);
  const bad = (field: string, reason: string, allowed?: SpecProblem['allowed']): { problem: SpecProblem } => ({ problem: { field, reason, ...(allowed === undefined ? {} : { allowed }) } });

  const measure = pick('measure');
  if (!oneOf(TURNOVER_MEASURES, measure)) return bad('measure', 'unknown_measure', TURNOVER_MEASURES);
  const def = turnoverMeasureDef(measure);
  const id = pick('id') ?? fallback.id;
  if (typeof id !== 'string' || !ID.test(id)) return bad('id', 'malformed_id');
  const origin = pick('origin') ?? fallback.origin;
  if (!oneOf(INSIGHT_ORIGINS, origin)) return bad('origin', 'unknown_origin', INSIGHT_ORIGINS);
  const mark = pick('mark') ?? undefined;
  if (mark !== undefined && !oneOf(INSIGHT_MARKS, mark)) return bad('mark', 'unknown_mark', INSIGHT_MARKS);

  const small = def.fixed && measure !== 'settlements';
  const w = pick('w') ?? (small ? 3 : measure === 'settlements' ? GRID_COLUMNS : pick('groupBy') === 'none' ? 3 : 6);
  if (!whole(w, 1, GRID_COLUMNS)) return bad('w', 'out_of_range', [1, GRID_COLUMNS]);
  const h = pick('h') ?? (small || pick('groupBy') === 'none' ? 1 : 2);
  if (!whole(h, 1, MAX_ROWS)) return bad('h', 'out_of_range', [1, MAX_ROWS]);

  if (def.fixed) {
    const plain: TurnoverChart = { id, measure, groupBy: 'none', split: 'none', period: 'page', compare: 'none', type: measure === 'settlements' ? 'table' : 'number', palette: fallback.palette, lead: false, top: measure === 'settlements' ? 5 : TURNOVER_ROWS_DEFAULT, w, h, origin, ...(mark === undefined ? {} : { mark }) };
    for (const k of Object.keys(g)) {
      // A whole chart sent back carries every field: one that says what it is anyway is no change.
      if (PLACE.has(k) || g[k] === null || k === 'palette' || JSON.stringify(g[k]) === JSON.stringify(plain[k as keyof TurnoverChart])) continue;
      return bad(k, 'fixed_measure', [...PLACE]);
    }
    return { chart: plain };
  }

  let also: TurnoverMeasure[] = [];
  const givenAlso = pick('also') ?? [];
  if (!Array.isArray(givenAlso) || givenAlso.length > MAX_ALSO) return bad('also', 'needs_measures', [0, MAX_ALSO]);
  for (const m of givenAlso as unknown[]) {
    const d = oneOf(TURNOVER_MEASURES, m) ? turnoverMeasureDef(m) : undefined;
    if (d === undefined || d.fixed || d.unit !== def.unit || m === measure || also.includes(d.measure)) {
      if (said('also')) return bad('also', 'not_beside_measure', alsoOf({ measure, groupBy: 'month' }));
      continue;
    }
    also.push(d.measure);
  }

  let groupBy: unknown = pick('groupBy') ?? def.groupings[0];
  if (!oneOf(TURNOVER_GROUPINGS, groupBy)) return bad('groupBy', 'unknown_grouping', groupingsOf({ measure, also }));
  if (!groupingsOf({ measure, also }).includes(groupBy)) {
    // A total has one figure, and a grouping a second figure does not answer drops that figure, not the choice.
    if (said('groupBy') && !said('also') && def.groupings.includes(groupBy)) also = groupBy === 'none' ? [] : also.filter((m) => turnoverMeasureDef(m).groupings.includes(groupBy as TurnoverGrouping));
    else if (said('groupBy')) return bad('groupBy', 'not_for_measure', groupingsOf({ measure, also }));
    else groupBy = groupingsOf({ measure, also })[0];
  }
  const by = groupBy as TurnoverGrouping;

  let split: unknown = pick('split') ?? 'none';
  if (!oneOf(TURNOVER_SPLITS, split)) return bad('split', 'unknown_split', splitsOf({ measure, also, groupBy: by }));
  if (!splitsOf({ measure, also, groupBy: by }).includes(split)) {
    if (said('split')) return bad('split', 'not_for_measure', splitsOf({ measure, also, groupBy: by }));
    split = 'none';
  }
  const parts = { measure, also, groupBy: by, split: split as TurnoverSplit };

  const dims = dimensionsOf(parts);
  let only: TurnoverOnly | undefined;
  if (said('only') && g.only !== null) {
    const r = readOnly(g.only, dims);
    if ('problem' in r) return r;
    only = r.only;
  } else if (!said('only') && base?.only !== undefined) {
    const kept = Object.fromEntries(Object.entries(base.only).filter(([d]) => (dims as string[]).includes(d))) as TurnoverOnly;
    if (Object.keys(kept).length > 0) only = kept;
  }

  const period = pick('period') ?? 'page';
  if (!oneOf(TURNOVER_PERIODS, period)) return bad('period', 'unknown_period', TURNOVER_PERIODS);
  let range: { from: string; to: string } | undefined;
  if (period === 'custom') {
    const [from, to] = [pick('from'), pick('to')];
    if (typeof from !== 'string' || !isSettlementDay(from)) return bad('from', 'needs_a_date');
    if (typeof to !== 'string' || !isSettlementDay(to)) return bad('to', 'needs_a_date');
    if (from > to) return bad('to', 'before_from');
    if (Date.parse(to) - Date.parse(from) >= TURNOVER_MAX_DAYS * 86_400_000) return bad('to', 'too_long', [1, TURNOVER_MAX_DAYS]);
    range = { from, to };
  }

  const types = typesOf(parts);
  let type: unknown = pick('type');
  if (type !== undefined && !oneOf(TURNOVER_TYPES, type)) return bad('type', 'unknown_type', types);
  if (type === undefined || !(types as unknown[]).includes(type)) {
    if (said('type')) return bad('type', 'not_for_grouping', types);
    type = types[0];
  }

  let compare: unknown = pick('compare') ?? 'none';
  if (!oneOf(COMPARES, compare)) return bad('compare', 'unknown_compare', COMPARES);
  const compares = comparesOf({ ...parts, type: type as TurnoverType });
  if (!compares.includes(compare)) {
    if (said('compare')) return bad('compare', 'not_for_chart', compares);
    compare = 'none';
  }

  const palette = pick('palette') ?? fallback.palette;
  if (!oneOf(INSIGHT_PALETTES, palette)) return bad('palette', 'unknown_palette', INSIGHT_PALETTES);
  let lead: unknown = pick('lead') ?? false;
  if (typeof lead !== 'boolean') return bad('lead', 'not_a_boolean');
  if (lead && (by === 'none' || also.length > 0)) {
    if (said('lead')) return bad('lead', 'not_for_chart');
    lead = false;
  }
  const top = pick('top') ?? TURNOVER_ROWS_DEFAULT;
  if (!whole(top, 0, TURNOVER_ROWS_MAX)) return bad('top', 'out_of_range', [0, TURNOVER_ROWS_MAX]);

  const words = pick('title') ?? undefined;
  if (words !== undefined && typeof words !== 'string') return bad('title', 'not_a_string');
  const title = words === undefined || words.trim() === '' ? undefined : words.trim();
  if (title !== undefined && title.length > MAX_TITLE) return bad('title', 'length', [1, MAX_TITLE]);

  return {
    chart: {
      id,
      ...(title === undefined ? {} : { title }),
      ...(title !== undefined && !said('title') && base?.titleSafe === true ? { titleSafe: true as const } : {}),
      measure,
      ...(also.length === 0 ? {} : { also }),
      groupBy: by,
      split: split as TurnoverSplit,
      ...(only === undefined ? {} : { only }),
      period,
      ...(range ?? {}),
      compare: compare as TurnoverCompare,
      type: type as TurnoverType,
      palette,
      lead: lead as boolean,
      top,
      w,
      h,
      origin,
      ...(mark === undefined ? {} : { mark }),
    },
  };
}
