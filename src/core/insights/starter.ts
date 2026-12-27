/**
 * D303 Insights: THE STARTER BOARD, THE ROLE PROPOSALS, THE THREE DRAFTED QUESTIONS AND THE WORD READER.
 *
 * - The starter board is the picker's fourteen charts (`docs/planning/artifacts/insights-layout-options.html`,
 *   `STARTER`), with one change the reconcile recorded: Kreditorentage is not built yet, so its card is
 *   Bankbestand (`docs/ux/insights-layout-frame.md`, «Left open»). It is drafted FOR THIS BOOK AND THIS PERSON:
 *   a chart whose figures the person's role may not read is left out, never shown as a locked card. With an
 *   agent connected, the agent replaces it through the same verbs (DESIGN.md: shipped templates are the fallback
 *   without an agent).
 * - The role proposals are the picker's `ROLES` (Inhaber, Buchhaltung, Verkauf), D303 point 2.
 * - The three drafted questions sit under the ask field (D303 point 1), read off the book: the customer question
 *   only when invoices name customers.
 * - `readQuestion` is how TILL reads a typed sentence without an agent ("Ohne Agent: TILL liest die Wörter"): a
 *   small, honest keyword reader that says which words it understood and refuses what it did not.
 *
 * PURE apart from the one probe in `draftedQuestions`.
 */

import type { WorkspaceContext } from '../context.js';
import { chartRequires, defaultTitle, measureDef, normaliseSpec } from './spec.js';
import type { ChartSpec, InsightGrouping, InsightMeasure, InsightPalette, InsightPeriod, InsightType, SpecProblem } from './spec.js';
import type { InsightRole } from '../customization/prefDefs/insights.js';

type Draft = Partial<ChartSpec> & { id: string; title: string; measure: InsightMeasure };

/** The fourteen starter charts, in board order (the picker's `STARTER`). */
export const STARTER_CHARTS: readonly Draft[] = [
  { id: 'umsatz', title: 'Umsatz pro Monat', measure: 'revenue', groupBy: 'month', period: 'ytd', compare: 'previous_year', type: 'bar', w: 6, h: 2 },
  { id: 'ergkum', title: 'Ergebnis kumuliert', measure: 'result', groupBy: 'month', period: 'ytd', cumulative: true, type: 'area', w: 3, h: 2 },
  { id: 'ekq', title: 'Eigenkapitalquote', measure: 'equity_ratio', groupBy: 'none', type: 'number', w: 3, h: 1, target: 4000 },
  { id: 'bank', title: 'Bankbestand', measure: 'bank_balance', groupBy: 'none', type: 'number', w: 3, h: 1 },
  { id: 'er', title: 'Erfolgsrechnung', measure: 'income_statement', groupBy: 'step', period: 'ytd', type: 'waterfall', w: 5, h: 2 },
  { id: 'bilanz', title: 'Bilanz', measure: 'balance_sheet', groupBy: 'side', type: 'stack', w: 3, h: 2 },
  { id: 'aufw', title: 'Grösste Aufwände', measure: 'expense', groupBy: 'account', period: 'ytd', type: 'donut', w: 4, h: 2 },
  { id: 'liq', title: 'Liquidität 90 Tage', measure: 'liquidity', groupBy: 'week', type: 'line', w: 6, h: 2, warn: 2000000 },
  { id: 'marge', title: 'Bruttogewinn-Marge', measure: 'gross_margin', groupBy: 'month', period: 'ytd', type: 'line', w: 6, h: 2, target: 8000, warn: 7900 },
  { id: 'deb', title: 'Debitoren nach Alter', measure: 'ar_aging', groupBy: 'bucket', type: 'bar', w: 4, h: 2 },
  { id: 'mwst', title: 'MWST-Schuld pro Quartal', measure: 'vat_due', groupBy: 'quarter', period: 'ytd', type: 'bar', w: 4, h: 2 },
  { id: 'kunden', title: 'Top-Kunden', measure: 'revenue', groupBy: 'customer', period: 'ytd', type: 'bar', w: 4, h: 2 },
  { id: 'persq', title: 'Personalaufwandquote', measure: 'personnel_ratio', groupBy: 'month', period: 'ytd', type: 'line', w: 6, h: 2, warn: 5500 },
  { id: 'aufm', title: 'Aufwand pro Monat', measure: 'expense', groupBy: 'month', split: 'section', period: 'ytd', type: 'stack', w: 6, h: 2 },
];

/** Charts a role is proposed that the starter board does not carry (the picker's `CAND`). */
const CANDIDATES: Readonly<Record<string, Draft>> = {
  ergm: { id: 'ergm', title: 'Ergebnis pro Monat', measure: 'result', groupBy: 'month', period: 'ytd', type: 'bar', w: 6, h: 2 },
  umsq: { id: 'umsq', title: 'Umsatz pro Quartal', measure: 'revenue', groupBy: 'quarter', period: 'ytd', compare: 'previous_year', type: 'bar', w: 6, h: 2 },
  aufk: { id: 'aufk', title: 'Aufwand nach Konto', measure: 'expense', groupBy: 'account', period: 'ytd', type: 'bar', w: 6, h: 2 },
  umsk: { id: 'umsk', title: 'Umsatz kumuliert', measure: 'revenue', groupBy: 'month', period: 'ytd', cumulative: true, compare: 'previous_year', type: 'line', w: 6, h: 2 },
  matq: { id: 'matq', title: 'Materialaufwand pro Quartal', measure: 'material', groupBy: 'quarter', period: 'ytd', type: 'bar', w: 6, h: 2 },
  bankk: { id: 'bankk', title: 'Bankbestand nach Konto', measure: 'bank_balance', groupBy: 'account', type: 'bar', w: 6, h: 2 },
};

/** The KPIs «Neue Grafik» proposes per role, in the picker's order (`ROLES`). */
export const ROLE_PROPOSALS: Readonly<Record<InsightRole, readonly string[]>> = {
  owner: ['ergm', 'umsq', 'liq', 'ekq', 'ergkum', 'persq'],
  accounting: ['aufk', 'matq', 'mwst', 'deb', 'bankk', 'bilanz'],
  sales: ['umsq', 'umsk', 'kunden', 'deb', 'marge'],
};

function draftById(id: string): Draft | undefined {
  return CANDIDATES[id] ?? STARTER_CHARTS.find((c) => c.id === id);
}

function complete(d: Draft, palette: InsightPalette, origin: ChartSpec['origin']): ChartSpec | undefined {
  const r = normaliseSpec({ ...d }, undefined, { id: d.id, palette, origin });
  return 'spec' in r ? r.spec : undefined;
}

/** Whether the caller may read every figure of a chart (its measure's gates). */
export function mayRead(ctx: WorkspaceContext, spec: Pick<ChartSpec, 'measure' | 'groupBy'>): boolean {
  return chartRequires(spec).every((cap) => ctx.capabilities.assert(cap).ok);
}

/** The starter board for this person: the fourteen charts, less those the role may not read. */
export function starterBoard(ctx: WorkspaceContext, palette: InsightPalette, all = false): ChartSpec[] {
  return STARTER_CHARTS.map((d) => complete(d, palette, 'starter')).filter((c): c is ChartSpec => c !== undefined && (all || mayRead(ctx, c)));
}

/** The role's proposals, readable ones only, each a complete spec ready for `insights_chart_add`. */
export function roleProposals(ctx: WorkspaceContext, role: InsightRole, palette: InsightPalette): ChartSpec[] {
  return ROLE_PROPOSALS[role]
    .map((id) => draftById(id))
    .filter((d): d is Draft => d !== undefined)
    .map((d) => complete({ ...d, id: `${role}-${d.id}` }, palette, 'role'))
    .filter((c): c is ChartSpec => c !== undefined && mayRead(ctx, c));
}

// ------------------------------------------------------------------------------------------------
// The word reader
// ------------------------------------------------------------------------------------------------

const MEASURE_WORDS: readonly [RegExp, InsightMeasure][] = [
  [/personalaufwandquote|personalquote|personnel ratio|staff ratio/, 'personnel_ratio'],
  [/bruttogewinn|marge|margin/, 'gross_margin'],
  [/eigenkapital|equity/, 'equity_ratio'],
  [/erfolgsrechnung|income statement|p&l|wasserfall/, 'income_statement'],
  [/bilanz|balance sheet/, 'balance_sheet'],
  [/liquidit|forecast|prognose|cash flow/, 'liquidity'],
  [/debitor|offene rechnung|receivable|forderung/, 'ar_aging'],
  [/mwst|mehrwertsteuer|vat|steuerschuld/, 'vat_due'],
  [/bankbestand|kontostand|bank|cash/, 'bank_balance'],
  [/material/, 'material'],
  [/personal|lohn|löhne|personnel|salar|wage/, 'personnel'],
  [/übriger aufwand|uebriger aufwand|other expense/, 'other_expense'],
  [/ergebnis|gewinn|verlust|result|profit/, 'result'],
  [/umsatz|erlös|erloes|verkauf|revenue|sales|turnover/, 'revenue'],
  [/aufwand|aufwände|kosten|ausgaben|expense|cost|spend/, 'expense'],
];

const GROUP_WORDS: readonly [RegExp, InsightGrouping | 'split_section'][] = [
  [/kmu-gruppe|kmu gruppe|nach gruppe|by group|gruppen/, 'split_section'],
  [/kunde|kunden|customer|client/, 'customer'],
  [/konto|konten|account/, 'account'],
  [/quartal|quarter/, 'quarter'],
  [/woche|week/, 'week'],
  [/monat|month/, 'month'],
  [/jahr|year/, 'year'],
];

const TYPE_WORDS: readonly [RegExp, InsightType][] = [
  [/kreis|torte|donut|pie|ring/, 'donut'],
  [/gestapelt|stapel|stack/, 'stack'],
  [/fläche|flaeche|area/, 'area'],
  [/linie|verlauf|kurve|line/, 'line'],
  [/balken|säule|saeule|bar|column/, 'bar'],
  [/tabelle|table/, 'table'],
  [/kennzahl|nur die zahl|als zahl|number|kpi/, 'number'],
];

const PERIOD_WORDS: readonly [RegExp, InsightPeriod][] = [
  [/letzte[nr]? 12 monate|last 12 months|12 monate/, 'last_12_months'],
  [/letzte[ns]? jahr|last year/, 'last_year'],
  [/letzte[ns]? quartal|last quarter/, 'last_quarter'],
  [/dieses quartal|this quarter/, 'this_quarter'],
  [/diese[nr]? monat|this month/, 'this_month'],
  [/90 tage|90 days/, 'last_90_days'],
  [/ganze[ns]? jahr|whole year|full year/, 'this_year'],
];

export interface ReadQuestion {
  chart?: ChartSpec;
  /** The words that decided something, so the person sees what TILL understood. */
  understood: string[];
  problem?: SpecProblem | { field: 'question'; reason: 'not_understood' };
}

/**
 * Read a typed sentence into a chart. With `base`, only what the sentence names changes (the agent button
 * without an agent): "pro Quartal, als Linie" turns a monthly bar into a quarterly line and keeps the rest.
 */
export function readQuestion(question: string, base: ChartSpec | undefined, fallback: { id: string; palette: InsightPalette }): ReadQuestion {
  const q = question.toLowerCase();
  const understood: string[] = [];
  const change: Record<string, unknown> = {};
  const hit = <V>(table: readonly [RegExp, V][]): V | undefined => {
    for (const [re, v] of table) {
      const m = re.exec(q);
      if (m !== null) {
        understood.push(m[0]);
        return v;
      }
    }
    return undefined;
  };
  const measure = hit(MEASURE_WORDS);
  if (measure !== undefined) change.measure = measure;
  const group = hit(GROUP_WORDS);
  const effective = measure ?? base?.measure;
  if (effective === undefined) return { understood, problem: { field: 'question', reason: 'not_understood' } };
  const def = measureDef(effective)!;
  if (group === 'split_section') {
    if (def.splits) {
      change.split = 'section';
      // "pro Monat nach KMU-Gruppe": months, stacked by group; without a time word, a bar per group.
      const time = GROUP_WORDS.slice(3).find(([re]) => re.test(q));
      change.groupBy = time !== undefined ? time[1] : 'section';
      if (change.groupBy === 'section') change.split = 'none';
      if (change.split === 'section') change.type = 'stack';
    } else if (def.groupings.includes('section')) change.groupBy = 'section';
  } else if (group !== undefined && def.groupings.includes(group)) {
    change.groupBy = group;
    if (base?.split === 'section' && !['month', 'quarter', 'year'].includes(group)) change.split = 'none';
  } else if (measure !== undefined && base === undefined) {
    change.groupBy = def.groupings[0];
  }
  const type = hit(TYPE_WORDS);
  if (type !== undefined) change.type = type;
  else if (measure !== undefined && base !== undefined && base.measure !== measure) change.type = def.defaultType;
  const period = hit(PERIOD_WORDS);
  if (period !== undefined) change.period = period;
  if (/vorjahr|previous year|year over year|vergleich/.test(q)) {
    understood.push('vorjahr');
    if (def.comparable) change.compare = 'previous_year';
  }
  if (/ohne vergleich|no comparison/.test(q)) change.compare = 'none';
  if (/kumuliert|kumulativ|cumulative|laufend|running/.test(q)) {
    understood.push('kumuliert');
    if (def.unit === 'money') change.cumulative = true;
  }
  if (base === undefined) {
    const title = question.trim().replace(/^./, (c) => c.toUpperCase()).slice(0, 80);
    change.title = title.length > 0 ? title : defaultTitle(effective, (change.groupBy as InsightGrouping | undefined) ?? def.groupings[0]!);
  }
  if (understood.length === 0) return { understood, problem: { field: 'question', reason: 'not_understood' } };
  const r = normaliseSpec(change, base, { id: base?.id ?? fallback.id, palette: base?.palette ?? fallback.palette, origin: base?.origin ?? 'ask' });
  return 'spec' in r ? { chart: r.spec, understood } : { understood, problem: r.problem };
}

/** The three drafted questions under the ask field, each with the chart it would draw. */
export function draftedQuestions(ctx: WorkspaceContext, palette: InsightPalette): { question: string; chart: ChartSpec }[] {
  const named = ctx.store.db
    .prepare("SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice' AND posted_entry_id IS NOT NULL AND contact_id IS NOT NULL")
    .get(ctx.workspaceId) as { n: number };
  const questions = ['Personalaufwand pro Quartal', 'Aufwand pro Monat nach KMU-Gruppe', named.n > 0 ? 'Umsatz nach Kunde als Kreis' : 'Ergebnis pro Quartal mit Vorjahr'];
  const out: { question: string; chart: ChartSpec }[] = [];
  questions.forEach((question, i) => {
    const r = readQuestion(question, undefined, { id: `frage-${i + 1}`, palette });
    if (r.chart !== undefined && mayRead(ctx, r.chart)) out.push({ question, chart: r.chart });
  });
  return out;
}
