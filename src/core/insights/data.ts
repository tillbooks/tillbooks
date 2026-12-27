/**
 * D303 Insights: THE DATA BEHIND A CHART, and the rows behind one value. A PURE READ (P5): no table of its own,
 * no write, no cache, nothing emitted; `test/insights/read-only.test.mjs` scans this directory for write SQL.
 *
 * ONE SOURCE FOR THE FIGURE AND ITS ROWS. Every ledger measure is computed from one list of posted journal lines
 * (`ledgerLines`), and the drill to a value filters the SAME list by the SAME predicate, so the bookings behind a
 * bar add up to the bar, Rappen for Rappen, by construction and not by a second query that might disagree
 * (`test/insights/drill.test.mjs` asserts it for every measure, grouping and series, the key figure's previous
 * year and its months included). The figures themselves are
 * A08's: an account reaches a position through `erfolgSectionFor` / `bilanzSectionFor`, the one section map the
 * Erfolgsrechnung and the Bilanz read, base-currency columns only (§H-FX), posted entries only, the year-end close
 * entries left out of the flows exactly as `computeIncomeStatement` leaves them out. The anti-drift suite pins the
 * revenue measure to `income_statement`'s Nettoerlöse and the result measure to its Reingewinn.
 *
 * The measures that are not ledger flows read their own source and drill to that source's rows: the open items
 * of A16 (`listOpenItems`, the list `aging_report` sums), A07's return per quarter (its two figures, Steuer total
 * and Vorsteuer; the bookings per Ziffer stay `vat_return`'s), A40's forecast (the flows of one week plus the
 * balance carried into it), and the A19 bank register's ledger accounts.
 *
 * §H-TENANT: every query here fences `journal_entry.workspace_id` AND `account.workspace_id` (the A08 `aggregate`
 * posture) or `document.workspace_id`; every composed source verb fences itself. RBAC is per measure, asserted
 * here via `ctx.capabilities` against `chartRequires` (the measure's source verbs' own read gates).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { BILANZ_SECTIONS, ERFOLG_SECTIONS, bilanzPlace, erfolgSectionFor } from '../reports/sections.js';
import { overdraftAccounts } from '../reports/statements.js';
import type { AccountType } from '../accounts/kmuSeed.js';
import { listBankAccounts } from '../banking/index.js';
import { listOpenItems, agingReport } from '../debtors/index.js';
import { vatReturnFor } from '../vat/index.js';
import { liquidityForecast } from '../liquidity/index.js';
import { workDayOf } from '../time/day.js';
import { entryTextFor } from '../settlement/entryText.js';
import { TOP_DEFAULT, chartRequires, measureDef } from './spec.js';
import type { ChartSpec, InsightMeasure, Text } from './spec.js';
import { addDays, bucketLabel, bucketsOf, previousYear, resolvePeriod, trailingMonths, fiscalYearStart } from './period.js';
import type { Bucket, Window } from './period.js';

// ------------------------------------------------------------------------------------------------
// The shapes answered
// ------------------------------------------------------------------------------------------------

export interface Category {
  key: string;
  label: Text;
  from?: string;
  to?: string;
  partial?: boolean;
  /** A waterfall step: money in, money out, or a subtotal. */
  kind?: 'in' | 'out' | 'sum' | 'net';
}

export interface Series {
  key: string;
  label: Text;
  /** Which colour family it takes in the Geldfluss palette: in blue, out ochre, previous year grey. */
  role: 'in' | 'out' | 'net' | 'previous';
  values: (number | null)[];
}

export interface TrendPoint {
  key: string;
  from: string;
  to: string;
  value: number | null;
}

export type DrillRow =
  | { kind: 'line'; entryId: string; lineId: string; date: string; ref: string | null; description: string | null; accountId: string; accountNumber: string; accountName: string; amountMinor: number }
  | { kind: 'account'; accountId: string; accountNumber: string; accountName: string; amountMinor: number }
  | { kind: 'result'; amountMinor: number }
  | { kind: 'carry'; accountId?: string; accountNumber?: string; accountName?: string; date: string; amountMinor: number }
  | { kind: 'open_item'; documentId: string | null; paymentId: string | null; number: string | null; customerName: string | null; dueDate: string | null; daysOverdue: number; amountMinor: number }
  | { kind: 'figure'; code: 'tax_due' | 'input_tax' | 'input_tax_correction'; amountMinor: number }
  | { kind: 'flow'; date: string; flowKind: string; label: string | null; ref: string | null; amountMinor: number };

export interface DrillPart {
  role: 'value' | 'numerator' | 'denominator';
  label: Text;
  /** The exact figure this part stands for; the rows add up to it unless `truncated`. */
  totalMinor: number;
  rowCount: number;
  truncated: boolean;
  rows: DrillRow[];
  /** Where the rows go deeper (an MCP tool and its input), when the source owns a further drill. */
  source?: { tool: string; input: Record<string, unknown> };
}

// ------------------------------------------------------------------------------------------------
// Context helpers
// ------------------------------------------------------------------------------------------------

const MONEY_LINE_LIMIT_DEFAULT = 200;
export const DRILL_LIMIT_MAX = 2000;

function baseCurrencyOf(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string } | undefined;
  return row?.base_currency ?? 'CHF';
}

export function fiscalStartOf(ctx: WorkspaceContext): string {
  const row = ctx.store.db.prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?').get(ctx.workspaceId) as { fiscal_year_start: string } | undefined;
  return row?.fiscal_year_start ?? '01-01';
}

export function todayOf(ctx: WorkspaceContext): string {
  return workDayOf(ctx, ctx.clock.now());
}

/**
 * The measures that follow the filing calendar, never the fiscal year: the MWST-Steuerperiode is the calendar year
 * and its quarters (MWSTG Art. 34 and 35), whatever the book's fiscal year, so «dieses Jahr» or «dieses Quartal» of
 * a VAT chart is the calendar's.
 */
const FILING_MEASURES: ReadonlySet<InsightMeasure> = new Set(['vat_due']);

/** The year start a chart's periods and buckets follow: the book's fiscal year, the calendar for a filing measure. */
function yearStartFor(ctx: WorkspaceContext, spec: ChartSpec): string {
  return FILING_MEASURES.has(spec.measure) ? '01-01' : fiscalStartOf(ctx);
}

/** The chart's window: its named period resolved on the book's day and fiscal year (a filing measure: the calendar). */
export function windowOf(ctx: WorkspaceContext, spec: ChartSpec): Window {
  const custom = spec.from !== undefined && spec.to !== undefined ? { from: spec.from, to: spec.to } : undefined;
  return resolvePeriod(spec.period, todayOf(ctx), yearStartFor(ctx, spec), custom);
}

const T = (de: string, en: string = de): Text => ({ en, 'de-CH': de });

// ------------------------------------------------------------------------------------------------
// The ledger lines: ONE read for a figure and its rows
// ------------------------------------------------------------------------------------------------

interface LedgerLine {
  lineId: string;
  entryId: string;
  reverses: string | null;
  date: string;
  ref: string | null;
  description: string | null;
  accountId: string;
  number: string;
  name: string;
  type: AccountType;
  debit: number;
  credit: number;
}

/**
 * Posted lines of `types` in the window, base currency. `flows` leaves the year-end close entries out (the
 * Erfolgsrechnung's rule); a balance (`flows: false`) keeps them, because a closed result moved into equity.
 */
function ledgerLines(ctx: WorkspaceContext, types: readonly AccountType[], w: { from?: string; to: string }, flows: boolean, accountIds?: readonly string[]): LedgerLine[] {
  const clauses = ["e.status = 'posted'", 'e.workspace_id = ?', 'a.workspace_id = ?', 'e.date <= ?'];
  const params: unknown[] = [ctx.workspaceId, ctx.workspaceId, w.to];
  if (w.from !== undefined) {
    clauses.push('e.date >= ?');
    params.push(w.from);
  }
  if (flows) clauses.push("e.source != 'close'");
  clauses.push(`a.type IN (${types.map(() => '?').join(', ')})`);
  params.push(...types);
  if (accountIds !== undefined) {
    if (accountIds.length === 0) return [];
    clauses.push(`a.id IN (${accountIds.map(() => '?').join(', ')})`);
    params.push(...accountIds);
  }
  const text = entryTextFor(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS lineId, e.id AS entryId, e.reverses_entry_id AS reverses, e.date AS date, e.ref AS ref, e.description AS description,
              a.id AS accountId, a.number AS number, a.name AS name, a.type AS type,
              l.base_debit_minor AS debit, l.base_credit_minor AS credit
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY e.date, e.created_at, e.id, l.id`,
    )
    .all(...params) as LedgerLine[];
  // A42 §4.6: the text of a settlement booking names its payer, so an agent gets the booking without it.
  for (const row of rows) row.description = text(row.entryId, row.description);
  return rows;
}

/** The Erfolgsrechnung positions each flow measure takes, and its sign: +1 credit minus debit, -1 debit minus credit. */
const FLOW_MEASURES: Partial<Record<InsightMeasure, { sections: readonly string[] | 'all' | 'expense'; sign: 1 | -1 }>> = {
  revenue: { sections: ['netto_erloese'], sign: 1 },
  material: { sections: ['materialaufwand'], sign: -1 },
  personnel: { sections: ['personalaufwand'], sign: -1 },
  other_expense: { sections: ['uebriger_betrieblicher_aufwand', 'abschreibungen'], sign: -1 },
  expense: { sections: 'expense', sign: -1 },
  result: { sections: 'all', sign: 1 },
};

/** The lines of one flow measure, each with its signed amount in the measure's own orientation. */
function flowLines(lines: readonly LedgerLine[], measure: InsightMeasure): { line: LedgerLine; section: string; amount: number }[] {
  const def = FLOW_MEASURES[measure];
  if (def === undefined) return [];
  const out: { line: LedgerLine; section: string; amount: number }[] = [];
  for (const line of lines) {
    const section = erfolgSectionFor(line);
    const takes = def.sections === 'all' ? true : def.sections === 'expense' ? line.type === 'expense' : def.sections.includes(section);
    if (!takes) continue;
    out.push({ line, section, amount: def.sign * (line.credit - line.debit) });
  }
  return out;
}

function lineRow(l: LedgerLine, amount: number): DrillRow {
  return { kind: 'line', entryId: l.entryId, lineId: l.lineId, date: l.date, ref: l.ref, description: l.description, accountId: l.accountId, accountNumber: l.number, accountName: l.name, amountMinor: amount };
}

function part(role: DrillPart['role'], label: Text, rows: DrillRow[], limit: number, total?: number): DrillPart {
  const sum = rows.reduce((s, r) => s + r.amountMinor, 0);
  return { role, label, totalMinor: total ?? sum, rowCount: rows.length, truncated: rows.length > limit, rows: rows.slice(0, limit) };
}

const SECTION_LABEL: ReadonlyMap<string, Text> = new Map([
  ...ERFOLG_SECTIONS.map((s) => [s.key, T(s.labels.de, s.labels.en)] as const),
  ...BILANZ_SECTIONS.map((s) => [s.key, T(s.labels.de, s.labels.en)] as const),
]);
const SECTION_ORDER: readonly string[] = [...ERFOLG_SECTIONS.map((s) => s.key), ...BILANZ_SECTIONS.map((s) => s.key)];

// ------------------------------------------------------------------------------------------------
// The value model: every category of every series, and a way back to its rows
// ------------------------------------------------------------------------------------------------

/**
 * A chart, computed: its categories and series, plus for every (series, category) the drill parts behind the
 * value. `rows` is lazy: the chart data verb never builds the row lists, the drill verb builds one cell's.
 */
interface Model {
  unit: 'money' | 'bp';
  from: string;
  to: string;
  asOf: string | null;
  categories: Category[];
  series: Series[];
  /** The parts behind one value; undefined for a cell that has no value. */
  cell(series: string, key: string, limit: number): DrillPart[] | undefined;
  trend?: TrendPoint[];
  previous?: number | null;
  notes?: string[];
}

function ratioBp(num: number, den: number): number | null {
  return den === 0 ? null : Math.round((num * 10000) / den);
}

/** The customer behind each posting entry: the posting document's contact (a merged contact under its survivor). */
function customersByEntry(ctx: WorkspaceContext): Map<string, { id: string; name: string }> {
  const rows = ctx.store.db
    .prepare(
      `SELECT d.posted_entry_id AS entryId, COALESCE(c.merged_into_id, d.contact_id) AS contactId
         FROM document d
         LEFT JOIN contact c ON c.workspace_id = d.workspace_id AND c.id = d.contact_id
        WHERE d.workspace_id = ? AND d.posted_entry_id IS NOT NULL AND d.contact_id IS NOT NULL`,
    )
    .all(ctx.workspaceId) as { entryId: string; contactId: string }[];
  const names = new Map(
    (ctx.store.db.prepare('SELECT id, name FROM contact WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; name: string }[]).map((r) => [r.id, r.name]),
  );
  return new Map(rows.map((r) => [r.entryId, { id: r.contactId, name: names.get(r.contactId) ?? r.contactId }]));
}

/** Rank keyed amounts and fold everything past `top` into «others». */
function ranked(totals: Map<string, number>, top: number): { keys: string[]; others: Set<string> } {
  const order = [...totals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  if (order.length <= top + 1) return { keys: order, others: new Set() };
  return { keys: order.slice(0, top), others: new Set(order.slice(top)) };
}

const OTHERS = 'others';
/** The key figure's own values beside its series: the previous year (key `total`) and the months of its line. */
const PREVIOUS = 'previous_year';
const TREND = 'trend';
const NO_CUSTOMER = 'none';

function flowModel(ctx: WorkspaceContext, spec: ChartSpec, w: Window, today: string): Model {
  const measure = spec.measure;
  const isRatio = measure === 'gross_margin' || measure === 'personnel_ratio';
  const types: AccountType[] = ['income', 'expense'];
  const timeGrouped = spec.groupBy === 'month' || spec.groupBy === 'quarter' || spec.groupBy === 'year';
  const prevWindow = spec.compare === 'previous_year' ? previousYear(w) : undefined;
  const span: Window = prevWindow !== undefined ? { from: prevWindow.from, to: w.to } : w;
  const all = ledgerLines(ctx, types, spec.groupBy === 'none' ? { from: trailingMonths(w.to, 12, today)[0]!.from < span.from ? trailingMonths(w.to, 12, today)[0]!.from : span.from, to: span.to } : span, true);
  const inWin = (l: LedgerLine, x: Window): boolean => l.date >= x.from && l.date <= x.to;

  // The parts of a figure over a window: one part for money, numerator and denominator for a ratio.
  const partsOver = (x: Window, limit: number, filter: (l: { line: LedgerLine; section: string }) => boolean = () => true): DrillPart[] => {
    const lines = all.filter((l) => inWin(l, x));
    if (measure === 'gross_margin') {
      const rev = flowLines(lines, 'revenue');
      const mat = flowLines(lines, 'material');
      const num = [...rev.map((r) => lineRow(r.line, r.amount)), ...mat.map((r) => lineRow(r.line, -r.amount))];
      return [part('numerator', T('Bruttogewinn', 'Gross profit'), num, limit), part('denominator', T('Nettoerlöse', 'Net revenue'), rev.map((r) => lineRow(r.line, r.amount)), limit)];
    }
    if (measure === 'personnel_ratio') {
      const pers = flowLines(lines, 'personnel');
      const rev = flowLines(lines, 'revenue');
      return [part('numerator', T('Personalaufwand', 'Personnel expenses'), pers.map((r) => lineRow(r.line, r.amount)), limit), part('denominator', T('Nettoerlöse', 'Net revenue'), rev.map((r) => lineRow(r.line, r.amount)), limit)];
    }
    const picked = flowLines(lines, measure).filter(filter);
    return [part('value', measureDef(measure)!.label, picked.map((r) => lineRow(r.line, r.amount)), limit)];
  };
  const figureOf = (parts: DrillPart[]): number | null => (isRatio ? ratioBp(parts[0]!.totalMinor, parts[1]!.totalMinor) : parts[0]!.totalMinor);
  const unit = isRatio ? 'bp' : 'money';
  const role = measureDef(measure)!.role;
  const label = measureDef(measure)!.label;

  if (timeGrouped) {
    const buckets = bucketsOf(w, spec.groupBy, today, yearStartFor(ctx, spec));
    const categories: Category[] = buckets.map((b) => ({ key: b.key, label: bucketLabel(b.key), from: b.from, to: b.to, partial: b.partial }));
    // The split: one stacked series per statement position, in the statement's order.
    const splitKeys =
      spec.split === 'section'
        ? SECTION_ORDER.filter((s) => flowLines(all.filter((l) => inWin(l, w)), measure).some((r) => r.section === s))
        : [];
    const windowFor = (b: Bucket, cumulative: boolean): Window => (cumulative ? { from: w.from, to: b.to } : b);
    const series: Series[] = [];
    const cellWindows = new Map<string, Map<string, { win: Window; filter?: (l: { section: string }) => boolean }>>();
    const addSeries = (key: string, sLabel: Text, sRole: Series['role'], wins: { key: string; win: Window }[], filter?: (l: { section: string }) => boolean): void => {
      const cells = new Map<string, { win: Window; filter?: (l: { section: string }) => boolean }>();
      const values = wins.map(({ key: k, win }) => {
        cells.set(k, filter === undefined ? { win } : { win, filter });
        return figureOf(partsOver(win, 0, filter));
      });
      cellWindows.set(key, cells);
      series.push({ key, label: sLabel, role: sRole, values });
    };
    if (splitKeys.length > 0) {
      for (const s of splitKeys) addSeries(s, SECTION_LABEL.get(s) ?? T(s), role, buckets.map((b) => ({ key: b.key, win: windowFor(b, spec.cumulative) })), (l) => l.section === s);
    } else {
      addSeries('current', label, role, buckets.map((b) => ({ key: b.key, win: windowFor(b, spec.cumulative) })));
    }
    if (prevWindow !== undefined) {
      const prevBuckets = buckets.map((b) => ({ key: b.key, win: previousYear(spec.cumulative ? { from: w.from, to: b.to } : b) }));
      addSeries('previous_year', T('Vorjahr', 'Previous year'), 'previous', prevBuckets);
    }
    return {
      unit,
      from: w.from,
      to: w.to,
      asOf: null,
      categories,
      series,
      cell: (s, k, limit) => {
        const c = cellWindows.get(s)?.get(k);
        return c === undefined ? undefined : partsOver(c.win, limit, c.filter);
      },
    };
  }

  if (spec.groupBy === 'none') {
    const parts = partsOver(w, 0);
    const value = figureOf(parts);
    const trend = trailingMonths(w.to, 12, today).map((b) => ({ key: b.key, from: b.from, to: b.to, value: figureOf(partsOver(b, 0)) }));
    const prev = prevWindow !== undefined ? figureOf(partsOver(prevWindow, 0)) : undefined;
    return {
      unit,
      from: w.from,
      to: w.to,
      asOf: null,
      categories: [{ key: 'total', label: T('Total') }],
      series: [{ key: 'current', label, role, values: [value] }],
      trend,
      ...(prev !== undefined ? { previous: prev } : {}),
      cell: (s, k, limit) => {
        if (s === TREND) {
          const b = trend.find((p) => p.key === k);
          return b === undefined ? undefined : partsOver(b, limit);
        }
        if (k !== 'total') return undefined;
        return s === 'current' ? partsOver(w, limit) : s === PREVIOUS && prevWindow !== undefined ? partsOver(prevWindow, limit) : undefined;
      },
    };
  }

  // Category groupings over the window: account, section, customer.
  const lines = flowLines(all.filter((l) => inWin(l, w)), measure);
  let keyOf: (r: { line: LedgerLine; section: string }) => string;
  let labelOf: (key: string) => Text;
  if (spec.groupBy === 'section') {
    keyOf = (r) => r.section;
    labelOf = (k) => SECTION_LABEL.get(k) ?? T(k);
  } else if (spec.groupBy === 'customer') {
    const byEntry = customersByEntry(ctx);
    const reverses = new Map(all.filter((l) => l.reverses !== null).map((l) => [l.entryId, l.reverses as string]));
    const names = new Map<string, string>();
    keyOf = (r) => {
      const c = byEntry.get(r.line.entryId) ?? byEntry.get(reverses.get(r.line.entryId) ?? '');
      if (c === undefined) return NO_CUSTOMER;
      names.set(c.id, c.name);
      return c.id;
    };
    labelOf = (k) => (k === NO_CUSTOMER ? T('Ohne Kunde', 'No customer') : T(names.get(k) ?? k));
  } else {
    const names = new Map<string, string>();
    keyOf = (r) => {
      names.set(r.line.accountId, `${r.line.number} ${r.line.name}`);
      return r.line.accountId;
    };
    labelOf = (k) => T(names.get(k) ?? k);
  }
  const totals = new Map<string, number>();
  for (const r of lines) totals.set(keyOf(r), (totals.get(keyOf(r)) ?? 0) + r.amount);
  const top = spec.groupBy === 'section' ? Number.MAX_SAFE_INTEGER : (spec.top ?? (spec.groupBy === 'customer' ? 8 : TOP_DEFAULT));
  const { keys, others } = ranked(totals, top);
  if (spec.groupBy === 'section') keys.sort((a, b) => SECTION_ORDER.indexOf(a) - SECTION_ORDER.indexOf(b));
  const categories: Category[] = keys.map((k) => ({ key: k, label: labelOf(k) }));
  const values: (number | null)[] = keys.map((k) => totals.get(k) ?? 0);
  if (others.size > 0) {
    categories.push({ key: OTHERS, label: T('Übrige', 'Others') });
    values.push([...others].reduce((s, k) => s + (totals.get(k) ?? 0), 0));
  }
  const memberOf = (k: string) => (r: { line: LedgerLine; section: string }): boolean => (k === OTHERS ? others.has(keyOf(r)) : keyOf(r) === k);
  return {
    unit,
    from: w.from,
    to: w.to,
    asOf: null,
    categories,
    series: [{ key: 'current', label, role, values }],
    cell: (s, k, limit) => (s !== 'current' || !categories.some((c) => c.key === k) ? undefined : partsOver(w, limit, memberOf(k))),
  };
}

function statementModel(ctx: WorkspaceContext, w: Window): Model {
  const lines = flowLines(ledgerLines(ctx, ['income', 'expense'], w, true), 'result');
  const groups: { key: string; label: Text; kind: Category['kind']; sections: readonly string[] | 'rest' | 'sum' }[] = [
    { key: 'revenue', label: T('Nettoerlöse', 'Net revenue'), kind: 'in', sections: ['netto_erloese'] },
    { key: 'material', label: T('Material', 'Material'), kind: 'out', sections: ['materialaufwand'] },
    { key: 'gross', label: T('Bruttogewinn', 'Gross profit'), kind: 'sum', sections: 'sum' },
    { key: 'personnel', label: T('Personal', 'Personnel'), kind: 'out', sections: ['personalaufwand'] },
    { key: 'other', label: T('Übriger Aufwand', 'Other expenses'), kind: 'out', sections: ['uebriger_betrieblicher_aufwand', 'abschreibungen'] },
    { key: 'rest', label: T('Übrige Positionen', 'Other positions'), kind: 'net', sections: 'rest' },
    { key: 'result', label: T('Ergebnis', 'Result'), kind: 'sum', sections: 'sum' },
  ];
  const named = new Set(groups.flatMap((g) => (Array.isArray(g.sections) ? g.sections : [])));
  // A subtotal is every line of the steps before it: Bruttogewinn the revenue and material, Ergebnis all of them.
  const membersOf = (i: number): typeof lines => {
    const g = groups[i]!;
    if (g.sections === 'sum') {
      const before = groups.slice(0, i).filter((p) => p.sections !== 'sum');
      const takes = (section: string): boolean => before.some((p) => (p.sections === 'rest' ? !named.has(section) : (p.sections as readonly string[]).includes(section)));
      return lines.filter((r) => takes(r.section));
    }
    if (g.sections === 'rest') return lines.filter((r) => !named.has(r.section));
    const s = g.sections;
    return lines.filter((r) => s.includes(r.section));
  };
  const present = groups.map((g, i) => ({ g, i })).filter(({ g, i }) => g.key !== 'rest' || membersOf(i).some((r) => r.amount !== 0));
  return {
    unit: 'money',
    from: w.from,
    to: w.to,
    asOf: null,
    categories: present.map(({ g }): Category => (g.kind === undefined ? { key: g.key, label: g.label } : { key: g.key, label: g.label, kind: g.kind })),
    series: [{ key: 'current', label: T('Erfolgsrechnung', 'Income statement'), role: 'net', values: present.map(({ i }) => membersOf(i).reduce((s, r) => s + r.amount, 0)) }],
    cell: (s, k, limit) => {
      const hit = present.find(({ g }) => g.key === k);
      if (s !== 'current' || hit === undefined) return undefined;
      return [part('value', hit.g.label, membersOf(hit.i).map((r) => lineRow(r.line, r.amount)), limit)];
    },
  };
}

/** The balance of every account through `asOf` (all posted entries; from `closeOutFrom` on without the closing entries), signed per side. */
function balances(ctx: WorkspaceContext, asOf: string, closeOutFrom?: string): { id: string; number: string; name: string; type: AccountType; balance: number }[] {
  return ctx.store.db
    .prepare(
      `SELECT a.id AS id, a.number AS number, a.name AS name, a.type AS type,
              COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS balance
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id
        WHERE e.status = 'posted' AND e.workspace_id = ? AND a.workspace_id = ? AND e.date <= ?
          ${closeOutFrom === undefined ? '' : "AND NOT (e.source = 'close' AND e.date >= ?)"}
        GROUP BY a.id
        ORDER BY a.number`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, asOf, ...(closeOutFrom === undefined ? [] : [closeOutFrom])) as { id: string; number: string; name: string; type: AccountType; balance: number }[];
}

/** The Bilanz at `asOf`: per section the accounts (Aktiven debit minus credit, Passiven credit minus debit) and the open result in equity. */
function sheetAt(ctx: WorkspaceContext, asOf: string): Map<string, DrillRow[]> {
  const out = new Map<string, DrillRow[]>(BILANZ_SECTIONS.map((s) => [s.key, []]));
  let result = 0;
  const overdrafts = overdraftAccounts(ctx);
  // As the Bilanz (A08 §12, D331): the closing entry of the year `asOf` lies in stays out, so its result reads as the result.
  for (const a of balances(ctx, asOf, fiscalYearStart(asOf, fiscalStartOf(ctx)))) {
    if (a.type === 'income' || a.type === 'expense') {
      result -= a.balance;
      continue;
    }
    if (a.balance === 0) continue;
    const { section, amountMinor: amount } = bilanzPlace(a, a.balance, overdrafts);
    out.get(section)?.push({ kind: 'account', accountId: a.id, accountNumber: a.number, accountName: a.name, amountMinor: amount });
  }
  if (result !== 0) out.get('eigenkapital')?.push({ kind: 'result', amountMinor: result });
  return out;
}

function asOfOf(w: Window, today: string): string {
  return w.to < today ? w.to : today;
}

function sheetModel(ctx: WorkspaceContext, w: Window, today: string): Model {
  const asOf = asOfOf(w, today);
  const sheet = sheetAt(ctx, asOf);
  const sides = [
    { key: 'aktiven', label: T('Aktiven', 'Assets') },
    { key: 'passiven', label: T('Passiven', 'Liabilities and equity') },
  ];
  const series: Series[] = BILANZ_SECTIONS.map((s) => ({
    key: s.key,
    label: T(s.labels.de, s.labels.en),
    role: s.side === 'aktiven' ? 'in' : 'out',
    values: sides.map((side) => (side.key === s.side ? (sheet.get(s.key) ?? []).reduce((n, r) => n + r.amountMinor, 0) : null)),
  }));
  return {
    unit: 'money',
    from: w.from,
    to: w.to,
    asOf,
    categories: sides,
    series: series.filter((s) => s.values.some((v) => v !== null && v !== 0)),
    cell: (s, k, limit) => {
      const def = BILANZ_SECTIONS.find((x) => x.key === s);
      if (def === undefined || def.side !== k) return undefined;
      return [part('value', T(def.labels.de, def.labels.en), sheet.get(s) ?? [], limit)];
    },
  };
}

function equityRatioModel(ctx: WorkspaceContext, w: Window, today: string): Model {
  const asOf = asOfOf(w, today);
  const at = (day: string, limit: number): DrillPart[] => {
    const sheet = sheetAt(ctx, day);
    const aktiven = BILANZ_SECTIONS.filter((s) => s.side === 'aktiven').flatMap((s) => sheet.get(s.key) ?? []);
    return [part('numerator', T('Eigenkapital', 'Equity'), sheet.get('eigenkapital') ?? [], limit), part('denominator', T('Aktiven', 'Total assets'), aktiven, limit)];
  };
  const figure = (p: DrillPart[]): number | null => ratioBp(p[0]!.totalMinor, p[1]!.totalMinor);
  const trend = trailingMonths(asOf, 12, today).map((b) => ({ key: b.key, from: b.from, to: b.to, value: figure(at(b.to, 0)) }));
  return {
    unit: 'bp',
    from: w.from,
    to: w.to,
    asOf,
    categories: [{ key: 'total', label: T('Total') }],
    series: [{ key: 'current', label: T('Eigenkapitalquote', 'Equity ratio'), role: 'in', values: [figure(at(asOf, 0))] }],
    trend,
    cell: (s, k, limit) => {
      if (s === TREND) {
        const b = trend.find((p) => p.key === k);
        return b === undefined ? undefined : at(b.to, limit);
      }
      return s === 'current' && k === 'total' ? at(asOf, limit) : undefined;
    },
  };
}

function bankModel(ctx: WorkspaceContext, spec: ChartSpec, w: Window, today: string): Result<{ model: Model }> {
  const listed = listBankAccounts(ctx, { includeArchived: true });
  if (!listed.ok) return listed as Result<never>;
  const ids = [...new Set((listed.bankAccounts as { ledgerAccountId: string }[]).map((b) => b.ledgerAccountId))];
  const asOf = asOfOf(w, today);
  /** The balance at `day` of the given accounts: the balance carried into `from` plus the lines from `from` to `day`. */
  const partsAt = (from: string, day: string, accounts: readonly string[], limit: number): DrillPart[] => {
    const rows: DrillRow[] = [];
    // Carried at the day before `from`, never past `day`: a window wholly after today carries today's balance.
    const carryDay = addDays(from, -1) < day ? addDays(from, -1) : day;
    const carried = balances(ctx, carryDay).filter((a) => accounts.includes(a.id));
    for (const a of carried) if (a.balance !== 0) rows.push({ kind: 'carry', accountId: a.id, accountNumber: a.number, accountName: a.name, date: carryDay, amountMinor: a.balance });
    for (const l of ledgerLines(ctx, ['asset'], { from, to: day }, false, accounts)) rows.push(lineRow(l, l.debit - l.credit));
    return [part('value', T('Bankbestand', 'Bank balance'), rows, limit)];
  };
  const label = T('Bankbestand', 'Bank balance');
  if (spec.groupBy === 'month') {
    const buckets = bucketsOf({ from: w.from, to: asOf }, 'month', today);
    return built({
      model: {
        unit: 'money',
        from: w.from,
        to: w.to,
        asOf,
        categories: buckets.map((b) => ({ key: b.key, label: bucketLabel(b.key), from: b.from, to: b.to, partial: b.partial })),
        series: [{ key: 'current', label, role: 'in', values: buckets.map((b) => partsAt(w.from, b.to, ids, 0)[0]!.totalMinor) }],
        cell: (s, k, limit) => {
          const b = buckets.find((x) => x.key === k);
          return s === 'current' && b !== undefined ? partsAt(w.from, b.to, ids, limit) : undefined;
        },
      },
    });
  }
  if (spec.groupBy === 'account') {
    const accounts = balances(ctx, asOf).filter((a) => ids.includes(a.id));
    return built({
      model: {
        unit: 'money',
        from: w.from,
        to: w.to,
        asOf,
        categories: accounts.map((a) => ({ key: a.id, label: T(`${a.number} ${a.name}`) })),
        series: [{ key: 'current', label, role: 'in', values: accounts.map((a) => a.balance) }],
        cell: (s, k, limit) => (s === 'current' && accounts.some((a) => a.id === k) ? partsAt(w.from, asOf, [k], limit) : undefined),
      },
    });
  }
  const trend = trailingMonths(asOf, 12, today).map((b) => ({ key: b.key, from: b.from, to: b.to, value: partsAt(b.from, b.to, ids, 0)[0]!.totalMinor }));
  return built({
    model: {
      unit: 'money',
      from: w.from,
      to: w.to,
      asOf,
      categories: [{ key: 'total', label: T('Total') }],
      series: [{ key: 'current', label, role: 'in', values: [partsAt(w.from, asOf, ids, 0)[0]!.totalMinor] }],
      trend,
      cell: (s, k, limit) => {
        if (s === TREND) {
          const b = trend.find((p) => p.key === k);
          return b === undefined ? undefined : partsAt(b.from, b.to, ids, limit);
        }
        return s === 'current' && k === 'total' ? partsAt(w.from, asOf, ids, limit) : undefined;
      },
    },
  });
}

function agingModel(ctx: WorkspaceContext, spec: ChartSpec, w: Window, today: string): Result<{ model: Model }> {
  const asOf = asOfOf(w, today);
  const listed = listOpenItems(ctx, { asOf });
  if (!listed.ok) return listed as Result<never>;
  const report = agingReport(ctx, { asOf });
  if (!report.ok) return report as Result<never>;
  const items = listed.items as { kind: string; documentId: string | null; paymentId: string | null; number: string | null; customerName: string | null; dueDate: string | null; daysOverdue: number; bucket: string; baseOpenMinor: number }[];
  const keys = Object.keys(report.baseByBucket as Record<string, number>);
  const rowsOf = (keep: (b: string) => boolean): DrillRow[] =>
    items.filter((i) => keep(i.bucket)).map((i) => ({ kind: 'open_item', documentId: i.documentId, paymentId: i.paymentId, number: i.number, customerName: i.customerName, dueDate: i.dueDate, daysOverdue: i.daysOverdue, amountMinor: i.baseOpenMinor }));
  const label = T('Offene Debitoren', 'Open receivables');
  const source = { tool: 'list_open_items', input: { asOf } };
  const cats: Category[] = spec.groupBy === 'none' ? [{ key: 'total', label: T('Total') }] : keys.map((k) => ({ key: k, label: T(k === keys[0] ? `bis ${k.split('-')[1]} Tage` : k.endsWith('+') ? `über ${k.slice(0, -1)} Tage` : `${k} Tage`, k.endsWith('+') ? `over ${k.slice(0, -1)} days` : `${k} days`) }));
  const keep = (k: string) => (b: string): boolean => k === 'total' || b === k;
  return built({
    model: {
      unit: 'money',
      from: w.from,
      to: w.to,
      asOf,
      categories: cats,
      series: [{ key: 'current', label, role: 'in', values: cats.map((c) => rowsOf(keep(c.key)).reduce((s, r) => s + r.amountMinor, 0)) }],
      cell: (s, k, limit) => (s === 'current' && cats.some((c) => c.key === k) ? [{ ...part('value', label, rowsOf(keep(k)), limit), source }] : undefined),
    },
  });
}

function vatModel(ctx: WorkspaceContext, spec: ChartSpec, w: Window, today: string): Result<{ model: Model }> {
  // Whole calendar quarters, the period each value files under, even where the chart's window cuts one.
  const quarters = bucketsOf(w, 'quarter', today).map((b) => {
    const n = Number(b.key.slice(6));
    const from = `${b.key.slice(0, 4)}-${String((n - 1) * 3 + 1).padStart(2, '0')}-01`;
    return { key: b.key, from, to: lastOfMonth(`${b.key.slice(0, 4)}-${String(n * 3).padStart(2, '0')}-01`), partial: b.partial };
  });
  const figures = new Map<string, DrillPart[]>();
  const notes: string[] = [];
  for (const q of quarters) {
    const r = vatReturnFor(ctx, 'insights', { periodStart: q.from, periodEnd: q.to });
    if (!r.ok) {
      if (r.error === 'period_straddles_method_change') {
        notes.push(`${q.key}:${r.error}`);
        continue;
      }
      return r as Result<never>;
    }
    const due = r.totalTaxDueMinor as number;
    const input = r.totalInputTaxMinor as number;
    const correction = (r.saldoCorrectionMinor as number | undefined) ?? 0;
    const rows: DrillRow[] = [
      { kind: 'figure', code: 'tax_due', amountMinor: due },
      { kind: 'figure', code: 'input_tax', amountMinor: -input },
      // US-A07.17: the Saldo 415 is part of what is owed and stands in neither total.
      ...(correction === 0 ? [] : [{ kind: 'figure' as const, code: 'input_tax_correction' as const, amountMinor: correction }]),
    ];
    figures.set(q.key, [{ ...part('value', T('MWST-Schuld', 'VAT due'), rows, DRILL_LIMIT_MAX), source: { tool: 'vat_return', input: { periodStart: q.from, periodEnd: q.to } } }]);
  }
  const sumOf = (k: string): number | null => figures.get(k)?.[0]?.totalMinor ?? null;
  const withLimit = (p: DrillPart[], limit: number): DrillPart[] => p.map((x) => ({ ...x, truncated: x.rowCount > limit, rows: x.rows.slice(0, limit) }));
  if (spec.groupBy === 'none') {
    const all = quarters.flatMap((q) => figures.get(q.key)?.[0]?.rows ?? []);
    return built({
      model: {
        unit: 'money',
        from: w.from,
        to: w.to,
        asOf: null,
        categories: [{ key: 'total', label: T('Total') }],
        series: [{ key: 'current', label: T('MWST-Schuld', 'VAT due'), role: 'out', values: [all.reduce((s, r) => s + r.amountMinor, 0)] }],
        cell: (s, k, limit) => (s === 'current' && k === 'total' ? [part('value', T('MWST-Schuld', 'VAT due'), all, limit)] : undefined),
        ...(notes.length > 0 ? { notes } : {}),
      },
    });
  }
  return built({
    model: {
      unit: 'money',
      from: w.from,
      to: w.to,
      asOf: null,
      categories: quarters.map((q) => ({ key: q.key, label: T(q.key), from: q.from, to: q.to, partial: q.partial })),
      series: [{ key: 'current', label: T('MWST-Schuld', 'VAT due'), role: 'out', values: quarters.map((q) => sumOf(q.key)) }],
      cell: (s, k, limit) => {
        const p = figures.get(k);
        return s === 'current' && p !== undefined ? withLimit(p, limit) : undefined;
      },
      ...(notes.length > 0 ? { notes } : {}),
    },
  });
}

function lastOfMonth(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  return `${date.slice(0, 8)}${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

function liquidityModel(ctx: WorkspaceContext): Result<{ model: Model }> {
  const r = liquidityForecast(ctx, { granularity: 'week', scope: 'money_at_hand' });
  if (!r.ok) return r as Result<never>;
  const weeks = r.weeks as { weekStart: string; endBalanceMinor: number }[];
  const flows = r.flows as { date: string; amountMinor: number; kind: string; label?: string | null; ref?: string | null }[];
  const opening = r.openingBalanceMinor as number;
  const firstDay = (r.asOf as string) ?? weeks[0]?.weekStart ?? '';
  const cellOf = (i: number, limit: number): DrillPart[] => {
    const wk = weeks[i]!;
    const end = addDays(wk.weekStart, 6);
    const inWeek = flows.filter((f) => f.date >= wk.weekStart && f.date <= end);
    const before = flows.filter((f) => f.date < wk.weekStart);
    const carry = opening + before.reduce((s, f) => s + f.amountMinor, 0);
    const rows: DrillRow[] = [
      { kind: 'carry', date: addDays(wk.weekStart < firstDay ? firstDay : wk.weekStart, -1), amountMinor: carry },
      ...inWeek.map((f): DrillRow => ({ kind: 'flow', date: f.date, flowKind: f.kind, label: f.label ?? null, ref: f.ref ?? null, amountMinor: f.amountMinor })),
    ];
    return [{ ...part('value', T('Kontostand', 'Balance'), rows, limit), source: { tool: 'liquidity_forecast', input: { granularity: 'week', scope: 'money_at_hand' } } }];
  };
  return built({
    model: {
      unit: 'money',
      from: weeks[0]?.weekStart ?? firstDay,
      to: r.horizonEnd as string,
      asOf: firstDay,
      categories: weeks.map((wk) => ({ key: wk.weekStart, label: T(wk.weekStart), from: wk.weekStart, to: addDays(wk.weekStart, 6) })),
      series: [{ key: 'balance', label: T('Kontostand', 'Balance'), role: 'in', values: weeks.map((wk) => wk.endBalanceMinor) }],
      cell: (s, k, limit) => {
        const i = weeks.findIndex((wk) => wk.weekStart === k);
        return s === 'balance' && i >= 0 ? cellOf(i, limit) : undefined;
      },
    },
  });
}

function built(x: { model: Model }): Result<{ model: Model }> {
  return ok(x);
}

function modelOf(ctx: WorkspaceContext, spec: ChartSpec): Result<{ model: Model }> {
  const denied = chartRequires(spec).find((cap) => !ctx.capabilities.assert(cap).ok);
  if (denied !== undefined) return err('permission_denied', { capability: denied, measure: spec.measure }) as Result<never>;
  const today = todayOf(ctx);
  const w = windowOf(ctx, spec);
  switch (spec.measure) {
    case 'income_statement':
      return built({ model: statementModel(ctx, w) });
    case 'balance_sheet':
      return built({ model: sheetModel(ctx, w, today) });
    case 'equity_ratio':
      return built({ model: equityRatioModel(ctx, w, today) });
    case 'bank_balance':
      return bankModel(ctx, spec, w, today);
    case 'ar_aging':
      return agingModel(ctx, spec, w, today);
    case 'vat_due':
      return vatModel(ctx, spec, w, today);
    case 'liquidity':
      return liquidityModel(ctx);
    default:
      return built({ model: flowModel(ctx, spec, w, today) });
  }
}

// ------------------------------------------------------------------------------------------------
// The two reads
// ------------------------------------------------------------------------------------------------

/** The figures of one chart: categories, series (every value addressable by `series` and `key`), the KPI trend. */
export function chartData(ctx: WorkspaceContext, spec: ChartSpec): Result {
  const built = modelOf(ctx, spec);
  if (!built.ok) return built;
  const m = built.model;
  return ok({
    chartId: spec.id,
    measure: spec.measure,
    unit: m.unit,
    currency: baseCurrencyOf(ctx),
    from: m.from,
    to: m.to,
    asOf: m.asOf,
    categories: m.categories,
    series: m.series,
    ...(m.trend !== undefined ? { trend: m.trend } : {}),
    ...(m.previous !== undefined ? { previous: m.previous } : {}),
    ...(m.notes !== undefined ? { notes: m.notes } : {}),
  });
}

/**
 * Every series a card can show a value of, each over its own categories: the chart's series over its categories,
 * plus a key figure's previous year (`previous_year`, key `total`) and the months of its line (`trend`, keyed by
 * month), so the figure beside the KPI and every month under it open their bookings too (D303 point 3).
 */
function addressable(m: Model): { key: string; categories: { key: string; label: Text }[]; values: (number | null)[] }[] {
  const out = m.series.map((x) => ({ key: x.key, categories: m.categories as { key: string; label: Text }[], values: x.values }));
  if (m.previous !== undefined && !m.series.some((x) => x.key === PREVIOUS)) out.push({ key: PREVIOUS, categories: [{ key: 'total', label: T('Vorjahr', 'Previous year') }], values: [m.previous] });
  if (m.trend !== undefined && !m.series.some((x) => x.key === TREND)) out.push({ key: TREND, categories: m.trend.map((p) => ({ key: p.key, label: T(p.key) })), values: m.trend.map((p) => p.value) });
  return out;
}

export interface DrillOptions {
  key?: string;
  series?: string;
  limit?: number;
}

/**
 * The rows behind a chart (no `key`: one part per category of the series) or behind one value (`key`, and
 * `series` when the chart has more than one). Money: one part whose rows add up to the value. A ratio: its
 * numerator and denominator, each with its rows. `limit` caps the rows per part (`truncated` says so); the
 * part's `totalMinor` stays the full figure.
 */
export function chartDrill(ctx: WorkspaceContext, spec: ChartSpec, opts: DrillOptions): Result {
  const limit = opts.limit ?? MONEY_LINE_LIMIT_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > DRILL_LIMIT_MAX) return err('invalid_input', { field: 'limit', min: 1, max: DRILL_LIMIT_MAX });
  const built = modelOf(ctx, spec);
  if (!built.ok) return built;
  const m = built.model;
  const seriesKey = opts.series ?? m.series[0]?.key ?? 'current';
  const all = addressable(m);
  const s = all.find((x) => x.key === seriesKey);
  if (s === undefined) return err('unknown_series', { series: seriesKey, known: all.map((x) => x.key) });
  const base = { chartId: spec.id, measure: spec.measure, unit: m.unit, currency: baseCurrencyOf(ctx), series: seriesKey };
  if (opts.key !== undefined) {
    const i = s.categories.findIndex((c) => c.key === opts.key);
    const parts = i < 0 ? undefined : m.cell(seriesKey, opts.key, limit);
    if (parts === undefined) return err('unknown_value', { key: opts.key, known: s.categories.map((c) => c.key) });
    return ok({ ...base, key: opts.key, value: s.values[i] ?? null, parts });
  }
  const values = s.categories
    .map((c, i) => ({ c, v: s.values[i] ?? null }))
    .filter(({ v }) => v !== null)
    .map(({ c, v }) => ({ key: c.key, label: c.label, value: v, parts: m.cell(seriesKey, c.key, limit) ?? [] }));
  return ok({ ...base, key: null, values });
}
