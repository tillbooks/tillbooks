/**
 * A board for the tests of the Umsatz page: it keeps its charts and changes them by the engine's own rules, and its
 * figures come from a handful of bookings, so a value and the bookings behind it are one fact. SYNTHETIC BY
 * CONSTRUCTION: every customer, source, number and amount is invented here.
 */
import { recordedOk } from '../../lib/test-support';
import type { RestResponse } from '../../lib/client';
import { changed, complete, type BoardChart } from './boardModel';

type Input = Record<string, unknown>;
type Route = (input: Input) => RestResponse;

interface Sale {
  entryId: string;
  date: string;
  minor: number;
  source: 'invoices' | 'settlement:kurswerk:zahlfix' | 'other';
  account: '3200' | '3400';
  customer: { key: string; name: string } | null;
  document?: string;
  text: string;
}

const ATELIER = { key: 'contact:c1', name: 'Atelier Erfunden GmbH' };
const LENA = { key: 'payer:p1', name: 'Lena Beispiel' };

export const SALES: readonly Sale[] = [
  { entryId: 'je_1', date: '2026-07-14', minor: 50000, source: 'settlement:kurswerk:zahlfix', account: '3400', customer: LENA, text: 'Kurs Gleitflug' },
  { entryId: 'je_2', date: '2026-08-13', minor: 70000, source: 'invoices', account: '3200', customer: ATELIER, document: 'R-2026-0901', text: 'Rechnung R-2026-0901' },
  { entryId: 'je_3', date: '2026-08-05', minor: 5000, source: 'other', account: '3200', customer: null, text: 'Barverkauf' },
  { entryId: 'je_0', date: '2026-05-11', minor: 100000, source: 'invoices', account: '3200', customer: ATELIER, document: 'R-2026-0801', text: 'Rechnung R-2026-0801' },
];

const NAMES: Record<string, string> = {
  invoices: 'Rechnungen',
  'settlement:kurswerk:zahlfix': 'kurswerk · zahlfix',
  other: 'Übrige Buchungen',
  '3200': '3200 Handelserlöse',
  '3400': '3400 Dienstleistungserlöse',
  none: 'Ohne Angabe',
  '2026-04': 'April 2026',
  '2026-05': 'Mai 2026',
  '2026-06': 'Juni 2026',
  '2026-07': 'Juli 2026',
  '2026-08': 'August 2026',
  '2026-09': 'September 2026',
  [ATELIER.key]: ATELIER.name,
  [LENA.key]: LENA.name,
};
const both = (s: string) => ({ en: s, 'de-CH': s });
const sum = (rows: readonly { minor: number }[]) => rows.reduce((a, r) => a + r.minor, 0);
const okBody = (body: Input): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });

export const STARTER: readonly Input[] = [
  { id: 'umsatz', measure: 'turnover', groupBy: 'month', type: 'bar', compare: 'previous_period', lead: true, w: 12 },
  { id: 'mwst', measure: 'output_vat', w: 3 },
  { id: 'vorsteuer', measure: 'fee_input_vat', w: 3 },
  { id: 'verkaeufe', measure: 'sales', groupBy: 'none', type: 'number', w: 3 },
  { id: 'auszahlungen', measure: 'payouts', groupBy: 'none', type: 'number', w: 3 },
  { id: 'zubuchen', measure: 'to_book', w: 3 },
  { id: 'kunden', measure: 'turnover', groupBy: 'customer', type: 'table', w: 12 },
  { id: 'quellen', measure: 'turnover', groupBy: 'source', type: 'table', w: 12 },
  { id: 'abrechnungen', measure: 'settlements', w: 12, top: 5 },
];

const monthsOf = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = new Date(`${from.slice(0, 7)}-01T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
};

const lastDay = (month: string): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** The same number of months before, or a year earlier. */
function earlier(from: string, to: string, mode: string): { from: string; to: string } {
  const back = mode === 'previous_year' ? 12 : monthsOf(from, to).length;
  const move = (iso: string) => {
    const d = new Date(`${iso.slice(0, 7)}-01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - back);
    return d.toISOString().slice(0, 7);
  };
  return { from: `${move(from)}-01`, to: lastDay(move(to)) };
}

const dimension = (s: Sale, by: string): string => (by === 'month' ? s.date.slice(0, 7) : by === 'source' ? s.source : by === 'account' ? s.account : (s.customer?.key ?? 'none'));

/** The routes of the board and its figures. `overrides` sets the total of a measure (a figure at zero, another VAT method). */
export const WAITING = { ...complete({ id: 'wartet', measure: 'fee_input_vat' }, 'geldfluss') } as BoardChart;

export function boardRoutes(overrides: { notes?: Record<string, Input[]>; charts?: readonly Input[]; totals?: Record<string, number | null>; vat?: Input } = {}): { routes: Record<string, Route>; charts: () => BoardChart[] } {
  const starter = () => (overrides.charts ?? STARTER).map((c) => complete(c, 'geldfluss') as BoardChart);
  let charts = starter();
  const totals: Record<string, number | null> = { output_vat: 10125, fee_input_vat: 324, payouts: 98000, ...overrides.totals };
  const written = (next: BoardChart[]): RestResponse => {
    // A card this book has no figure for now: only the board before says it, the page never shows it.
    const previousCharts = [...charts, WAITING];
    charts = next.filter((c) => c.id !== WAITING.id);
    return okBody({ charts, marks: 0, previousCharts });
  };
  const chartOf = (input: Input): BoardChart => (input.chart === undefined ? charts.find((c) => c.id === input.chartId)! : (input.chart as BoardChart));
  // A payout is never a sale: the book of these tests has none.
  const inside = (chart: BoardChart, from: string, to: string) => SALES.filter((s) => chart.measure !== 'payouts' && s.date >= from && s.date <= to && Object.entries(chart.only ?? {}).every(([d, keys]) => (keys as string[]).includes(dimension(s, d))));
  const valueOf = (chart: BoardChart, rows: readonly Sale[]): number | null => (chart.measure in totals ? totals[chart.measure]! : chart.measure === 'sales' ? rows.length : sum(rows));

  const data: Route = (input) => {
    const chart = chartOf(input);
    const [from, to] = [String(input.from), String(input.to)];
    const rows = inside(chart, from, to);
    const by = chart.groupBy;
    const compare = chart.compare === 'none' ? null : { mode: chart.compare, ...earlier(from, to, chart.compare) };
    const before = compare === null ? [] : inside(chart, compare.from, compare.to);
    const keys = by === 'none' ? [] : by === 'month' ? monthsOf(from, to) : [...new Set(rows.map((r) => dimension(r, by)))].sort((a, b) => sum(rows.filter((r) => dimension(r, by) === b)) - sum(rows.filter((r) => dimension(r, by) === a)));
    const earlierKeys = compare !== null && by === 'month' ? monthsOf(compare.from, compare.to) : [];
    const split = chart.split === 'none' ? null : chart.split;
    const parts = split === null ? [null] : [...new Set(rows.map((r) => dimension(r, split)))];
    const at = (list: readonly Sale[], key: string) => list.filter((r) => dimension(r, by) === key);
    return okBody({
      name: both('ein Name'),
      unit: chart.measure === 'sales' ? 'count' : 'money',
      currency: 'CHF',
      period: { from, to },
      compare,
      total: valueOf(chart, rows),
      ...(compare === null ? {} : { previousTotal: valueOf(chart, before) }),
      categories: keys.map((key, i) => ({ key, label: both(NAMES[key] ?? key), ...(by === 'month' ? { from: `${key}-01`, to: lastDay(key) } : {}), ...(earlierKeys[i] === undefined ? {} : { previous: { key: earlierKeys[i], label: both(NAMES[earlierKeys[i]!] ?? earlierKeys[i]!) } }) })),
      series: [
        ...parts.map((part) => {
          const mine = part === null ? rows : rows.filter((r) => dimension(r, split!) === part);
          return { key: part ?? chart.measure, label: both(part === null ? 'Umsatz' : (NAMES[part] ?? part)), measure: chart.measure, total: valueOf(chart, mine), values: keys.map((key) => valueOf(chart, at(mine, key))) };
        }),
        ...(compare === null || by !== 'month' ? [] : [{ key: 'previous', label: both('Vorperiode'), role: 'previous', measure: chart.measure, total: sum(before), values: earlierKeys.map((key) => sum(at(before, key))) }]),
      ],
      types: ['bar', 'line', 'table'],
      ...(overrides.notes?.[chart.id] === undefined ? {} : { notes: overrides.notes[chart.id] }),
      ...(chart.measure === 'output_vat' || chart.measure === 'fee_input_vat' ? { vat: overrides.vat ?? { method: 'effektiv', output: { amountMinor: 10125, formLines: ['303'] }, input: { amountMinor: 324, formLines: ['405'] } } } : {}),
      ...(chart.measure === 'payouts' ? { clearing: ['1095'] } : {}),
      ...(input.choices === true ? { choices: Object.fromEntries((['source', 'account', 'customer'] as const).map((d) => [d, [...new Set(rows.map((r) => dimension(r, d)))].map((key) => ({ key, label: both(NAMES[key] ?? key) }))])) } : {}),
    });
  };

  const entries: Route = (input) => {
    const chart = chartOf(input);
    const past = input.series === 'previous';
    const window = past ? earlier(String(input.from), String(input.to), chart.compare) : { from: String(input.from), to: String(input.to) };
    const months = monthsOf(String(input.from), String(input.to));
    const key = past && typeof input.key === 'string' ? monthsOf(window.from, window.to)[months.indexOf(input.key)] : input.key;
    const rows = inside(chart, window.from, window.to)
      .filter((r) => key === undefined || dimension(r, chart.groupBy) === key)
      .filter((r) => past || input.series === undefined || input.series === chart.measure || chart.split === 'none' || dimension(r, chart.split) === input.series)
      .sort((a, b) => b.date.localeCompare(a.date));
    const offset = Number(input.offset ?? 0);
    return okBody({
      measure: chart.measure,
      rows: rows.slice(offset, offset + Number(input.limit)).map((r) => ({
        entryId: r.entryId,
        number: r.entryId,
        date: r.date,
        text: r.text,
        amountMinor: r.minor,
        source: r.source,
        sourceKind: r.source.startsWith('settlement') ? 'settlement' : r.source,
        system: r.source.startsWith('settlement') ? 'kurswerk' : null,
        processor: r.source.startsWith('settlement') ? 'zahlfix' : null,
        customer: r.customer === null ? null : { ...r.customer, email: null, masked: false },
        document: r.document === undefined ? null : { id: `doc_${r.entryId}`, type: 'invoice', number: r.document },
        eventKind: r.source.startsWith('settlement') ? 'sale' : null,
        reversesEntryId: null,
        accounts: [{ number: r.account, name: NAMES[r.account]! }],
      })),
      count: rows.length,
      totalMinor: sum(rows),
      value: chart.measure === 'sales' ? rows.length : sum(rows),
      limit: input.limit,
      offset,
    });
  };

  return {
    charts: () => charts,
    routes: {
      turnover_board_get: () => okBody({ charts, starter: true, marks: 0, proposals: [{ name: both('Umsatz nach Konto'), chart: { measure: 'turnover', groupBy: 'account', type: 'donut', w: 6 } }] }),
      turnover_chart_data: data,
      turnover_entries: entries,
      turnover_summary: () => okBody({ bySource: [...new Set(SALES.map((r) => r.source))].map((key) => ({ key, kind: key.startsWith('settlement') ? 'settlement' : key })), accounts: { revenue: '3xxx', outputVat: ['2200'], inputVat: ['1170'], clearing: ['1095'] } }),
      turnover_chart_update: (i) => written(charts.map((c) => (c.id === i.chartId ? changed(c, i.changes as Input) : c))),
      turnover_chart_add: (i) => {
        const next = [...charts];
        next.splice(Number(i.position), 0, i.chart as BoardChart);
        return written(next);
      },
      turnover_chart_remove: (i) => written(charts.filter((c) => c.id !== i.chartId)),
      turnover_board_arrange: (i) => {
        const order = i.order as string[] | undefined;
        const sizes = (i.sizes ?? []) as { chartId: string; w: number; h: number }[];
        const next = order === undefined ? charts : order.map((id) => charts.find((c) => c.id === id)!);
        return written(next.map((c) => ({ ...c, ...(sizes.find((s) => s.chartId === c.id) ?? {}) })).map(({ chartId: _c, ...c }: BoardChart & { chartId?: string }) => c as BoardChart));
      },
      turnover_board_reset: () => written(starter()),
      turnover_board_restore: (i) => written(i.charts as BoardChart[]),
      turnover_marks_clear: () => written(charts),
      turnover_ask: () => okBody({ understood: true, changes: { type: 'line' }, changed: [] }),
    },
  };
}
