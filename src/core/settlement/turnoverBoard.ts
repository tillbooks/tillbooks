/**
 * THE UMSATZ BOARD (turnover-2, the owner's yes of 22.12.2026): a person's own arrangement of the Umsatz page in one
 * book, every change stored at once (D315). It works as the Insights board does (D303): a preference
 * (`turnover.board`, `workspace` scope, one per person and book) read and written only through the preference registry,
 * so the seat rules, the agent's `forPerson` and the byte ceiling are the registry's; empty means the board TILL drafts,
 * and «Zurück auf Standard» is a reset of the preference. The books are never touched.
 *
 * What is its own:
 *  - a chart without an id takes the first free one (`g1`, `g2`, ...). A name made from the chart's content would let a
 *    reader who may not see a customer filter test guesses against it;
 *  - every write answers the board before it (`previousCharts`, for a person), and `turnover_board_restore` puts one
 *    back: one undo for everything, «Zurück auf Standard» included;
 *  - an agent reads the board through `maskChart` and can neither change nor take over what is hidden from it, and no
 *    answer tells a right guess at it from a wrong one;
 *  - a person who may not see the contacts reads each one in a filter as an alias of its own (`contact:masked:<token>`).
 *    Sent back, alone or beside other keys, it is that contact again; `contact:masked` is every contact, as everywhere.
 *
 * THE BOARD EVERYONE STARTS WITH: who may change the company's settings can make their board the one shown to everybody
 * who has not arranged their own (`turnover_start_set`, a person's act). «Zurück auf Standard» goes there. It is read only
 * here, so it is masked like any board; a title someone else wrote never reaches a person who may not see the contacts.
 *
 * A chart an agent adds or changes for a person carries a mark until that person has seen it, or changes it.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { capabilityFor, isGovernedSeat } from '../access/capability.js';
import { prefsGetWhole, prefsReset, prefsSetThrough, prefWriteRefusal, turnoverReader } from '../customization/prefs.js';
import type { InsightPalette } from '../customization/prefDefs/insights.js';
import { GRID_COLUMNS, MAX_CHARTS, MAX_ROWS } from '../insights/spec.js';
import { applies, chartEntries, chartFigures, pageWindow } from './turnoverChart.js';
import { keyToday, TURNOVER_COMPARE, turnoverEntries } from './turnover.js';
import type { TurnoverEntriesInput } from './turnover.js';
import { maskChart, unmasked } from './turnoverMask.js';
import type { BoardReader } from './turnoverMask.js';
import { readTurnoverSentence } from './turnoverAsk.js';
import { normaliseTurnoverChart, TURNOVER_MEASURE_DEFS, TURNOVER_PERIODS, turnoverTitle } from './turnoverSpec.js';
import type { TurnoverChart } from './turnoverSpec.js';

export const TURNOVER_BOARD_PREF = 'turnover.board';

type Draft = Partial<TurnoverChart> & Pick<TurnoverChart, 'id' | 'measure'>;

/** The board TILL drafts: the turnover by month beside the period before, the small figures in a line, the lists. */
export const TURNOVER_STARTER: readonly Draft[] = [
  { id: 'umsatz', measure: 'turnover', groupBy: 'month', type: 'bar', compare: 'previous_period', lead: true, w: 12, h: 1 },
  { id: 'mwst', measure: 'output_vat', w: 3, h: 1 },
  { id: 'vorsteuer', measure: 'fee_input_vat', w: 3, h: 1 },
  { id: 'verkaeufe', measure: 'sales', groupBy: 'none', w: 3, h: 1 },
  { id: 'auszahlungen', measure: 'payouts', groupBy: 'none', w: 3, h: 1 },
  { id: 'zubuchen', measure: 'to_book', w: 3, h: 1 },
  { id: 'kunden', measure: 'turnover', groupBy: 'customer', type: 'table', w: 12, h: 2 },
  { id: 'quellen', measure: 'turnover', groupBy: 'source', type: 'table', w: 12, h: 2 },
  { id: 'abrechnungen', measure: 'settlements', w: 12, h: 2 },
];

/** What «Neue Grafik» offers beside a chart of one's own. */
const PROPOSALS: readonly Omit<Draft, 'id'>[] = [
  { measure: 'turnover', groupBy: 'month', type: 'bar', compare: 'previous_period' },
  { measure: 'turnover', groupBy: 'source', type: 'donut' },
  { measure: 'turnover', groupBy: 'account', type: 'donut' },
  { measure: 'turnover', groupBy: 'customer', type: 'bar' },
  { measure: 'turnover', groupBy: 'month', split: 'source', type: 'stack' },
  { measure: 'turnover', groupBy: 'month', type: 'line', period: 'last_12_months', compare: 'previous_year' },
  { measure: 'turnover', also: ['payouts'], groupBy: 'month', type: 'bar' },
  { measure: 'sales', groupBy: 'month', type: 'bar' },
];
const FIGURE_PROPOSALS = ['turnover', 'output_vat', 'fee_input_vat', 'sales', 'average', 'payouts', 'to_book', 'settlements'] as const;

export interface TurnoverWho {
  forPerson?: unknown;
}

const named = (who: TurnoverWho): { forPerson?: unknown } => (who.forPerson === undefined ? {} : { forPerson: who.forPerson });

const boardReader = turnoverReader;

/** An agent, a token or a plugin: its changes are marked, and the person's acts are not its. */
const byAgent = (ctx: WorkspaceContext, who: TurnoverWho): boolean => isGovernedSeat(ctx.store, ctx.actor) || (typeof who.forPerson === 'string' && who.forPerson !== ctx.actor);

function paletteOf(ctx: WorkspaceContext, who: TurnoverWho): InsightPalette {
  const r = prefsGetWhole(ctx, { key: 'appearance.chart_palette', ...named(who) });
  return r.ok ? (r.pref.value as InsightPalette) : 'geldfluss';
}

const complete = (d: Draft, palette: InsightPalette, origin: TurnoverChart['origin']): TurnoverChart => {
  const r = normaliseTurnoverChart(d, undefined, { id: d.id, palette, origin });
  if ('problem' in r) throw new Error(`the drafted chart ${d.id} is no chart: ${JSON.stringify(r.problem)}`);
  return r.chart;
};

/** The person's whole board, charts this book has no figure for included (they come back with the VAT method). */
function readBoard(ctx: WorkspaceContext, who: TurnoverWho): Result<{ charts: TurnoverChart[]; starter: boolean }> {
  const r = prefsGetWhole(ctx, { key: TURNOVER_BOARD_PREF, ...named(who) });
  if (!r.ok) return r as Result<never>;
  const palette = paletteOf(ctx, who);
  const own = chartsOf(ctx, Array.isArray(r.pref.value) ? (r.pref.value as unknown[]) : [], palette);
  if (own.length > 0) return ok({ charts: own, starter: false });
  return ok({ charts: startCharts(ctx, who, palette), starter: true });
}

/** A chart with the keys of its filter as the books carry them today (`keyToday`), each once. */
function withKeysOfToday(ctx: WorkspaceContext, chart: Record<string, unknown>): Record<string, unknown> {
  if (!isObject(chart.only)) return chart;
  const only: Record<string, unknown> = { ...chart.only };
  for (const d of ['source', 'customer'] as const) if (Array.isArray(only[d])) only[d] = [...new Set((only[d] as unknown[]).map((k) => (typeof k === 'string' ? keyToday(ctx, d, k) : k)))];
  return { ...chart, only };
}

/** Stored charts as this build reads them. */
function chartsOf(ctx: WorkspaceContext, stored: readonly unknown[], palette: InsightPalette): TurnoverChart[] {
  const charts: TurnoverChart[] = [];
  for (const raw of stored) {
    const n = normaliseTurnoverChart(isObject(raw) ? withKeysOfToday(ctx, raw) : raw, undefined, { id: 'x', palette, origin: 'person' });
    // A chart a later build no longer understands is left out, never a broken page.
    if ('problem' in n || charts.some((c) => c.id === n.chart.id)) continue;
    charts.push((raw as { titleSafe?: unknown }).titleSafe === true && n.chart.title !== undefined ? { ...n.chart, titleSafe: true } : n.chart);
  }
  return charts;
}

// ---- the board everyone starts with -----------------------------------------------------------------------------------

/** What `start` says instead of an id while the board TILL drafts is the start. */
export const TURNOVER_START_TILL = 'till';
/** How many earlier starts a person can go back to. */
const STARTS_SHOWN = 5;

interface StartRow {
  id: string;
  charts_json: string | null;
  actor: string;
  at: string;
}

const startRows = (ctx: WorkspaceContext): StartRow[] =>
  ctx.store.db.prepare('SELECT id, charts_json, actor, at FROM turnover_start WHERE workspace_id = ? ORDER BY at DESC, rowid DESC').all(ctx.workspaceId) as StartRow[];

function startCharts(ctx: WorkspaceContext, who: TurnoverWho, palette: InsightPalette): TurnoverChart[] {
  const drafted = (): TurnoverChart[] => TURNOVER_STARTER.map((d) => complete(d, palette, 'starter'));
  const row = startRows(ctx)[0];
  if (row === undefined || row.charts_json === null) return drafted();
  const charts = chartsOf(ctx, JSON.parse(row.charts_json) as unknown[], palette);
  if (shown(ctx, charts).length === 0) return drafted();
  // The title is another person's words and may name a customer: whose board this becomes must be allowed to see them.
  const person = typeof who.forPerson === 'string' ? who.forPerson : ctx.actor;
  const sees = capabilityFor(ctx.store, ctx.workspaceId, person, 'read_master_data', ctx.identitySource) && (person !== ctx.actor || ctx.capabilities.assert('read_master_data').ok);
  // `titleSafe` says only that its writer saw no payer; a contact may be in it all the same.
  return sees ? charts : charts.map(({ title: _t, titleSafe: _s, ...rest }): TurnoverChart => rest);
}

/** The charts as a start: nobody's marks, and ids that say nothing (an id is the adder's words, too). */
function asStart(charts: readonly TurnoverChart[]): TurnoverChart[] {
  const plain = (id: string): boolean => /^g\d+$/.test(id) || TURNOVER_STARTER.some((d) => d.id === id);
  const taken = new Set(charts.map((c) => c.id).filter(plain));
  return charts.map(({ mark: _m, ...c }): TurnoverChart => {
    let id = c.id;
    for (let n = 1; !plain(id) || (id !== c.id && taken.has(id)); n += 1) id = `g${n}`;
    taken.add(id);
    return { ...c, id, origin: 'starter' };
  });
}

/** Which start is in force, and the company's own ones to go back to (the newest first, each arrangement once). */
function startsOf(ctx: WorkspaceContext): { current: string; choices: { id: string; at: string; by: string }[] } {
  const rows = startRows(ctx);
  const own = rows.filter((r, i) => r.charts_json !== null && rows.findIndex((x) => x.charts_json === r.charts_json) === i);
  const current = rows[0]?.charts_json == null ? TURNOVER_START_TILL : rows[0].id;
  return { current, choices: own.slice(0, STARTS_SHOWN).map((r) => ({ id: r.id, at: r.at, by: r.actor })) };
}

const shown = (ctx: WorkspaceContext, charts: readonly TurnoverChart[]): TurnoverChart[] => charts.filter((c) => applies(ctx, c));
const marksOf = (charts: readonly TurnoverChart[]): { new: number; changed: number } => ({ new: charts.filter((c) => c.mark === 'new').length, changed: charts.filter((c) => c.mark === 'changed').length });
const content = ({ id: _i, mark: _m, origin: _o, titleSafe: _t, hidden: _h, ...rest }: TurnoverChart & { hidden?: unknown }): string => JSON.stringify(rest);

/** `given` with its filter as it may be stored (`unmasked`), or the refusal. */
function told(ctx: WorkspaceContext, given: Record<string, unknown>, reader: BoardReader): Result<{ given: Record<string, unknown> }> {
  const own = unmasked(ctx, given, reader);
  return own === undefined ? (err('invalid_chart', { field: 'only.customer', reason: 'customer_hidden', hint: 'settlement.agent_sees_email shown lets an agent see who paid' }) as Result<never>) : ok({ given: withKeysOfToday(ctx, own) });
}

/** What a caller never sets itself: the mark, and as an agent where the chart came from. */
const plainFields = (given: Record<string, unknown>, agent: boolean): Record<string, unknown> => {
  const { mark: _m, origin, ...rest } = given;
  return agent || origin === undefined ? rest : { ...rest, origin };
};

/**
 * Why this seat may not make the call, for the verb and for `explain_permission` alike; undefined when it may. The
 * preference's own rules come first (membership, an agent that names nobody, the owner's switch). «Gesehen», «Zurück
 * auf Standard» and putting an earlier board back are the person's; so is taking a chart off, but for an agent's own
 * draft nobody has seen yet.
 */
export function turnoverSeatRefusal(ctx: WorkspaceContext, verb: string, input: Record<string, unknown>): Result<never> | undefined {
  // What everyone sees first is a person's decision, never an agent's, a token's or a plugin's.
  if (verb === 'turnover_start_set') return isGovernedSeat(ctx.store, ctx.actor) ? (err('human_only', { reason: 'only_a_person_sets_the_start', field: verb }) as Result<never>) : undefined;
  const write = prefWriteRefusal(ctx, TURNOVER_BOARD_PREF, input.forPerson);
  if (write !== undefined) return write;
  if (!byAgent(ctx, input)) return undefined;
  const persons: Record<string, string> = { turnover_marks_clear: 'only_the_person_has_seen', turnover_board_reset: 'only_the_person_resets', turnover_board_restore: 'only_the_person_restores' };
  const reason = persons[verb];
  if (reason !== undefined) return err('pref_not_yours', { reason, field: verb }) as Result<never>;
  if (verb !== 'turnover_chart_remove' && verb !== 'turnover_chart_update') return undefined;
  const b = readBoard(ctx, input);
  const chart = b.ok ? b.charts.find((c) => c.id === input.chartId) : undefined;
  if (chart === undefined) return undefined;
  if (verb === 'turnover_chart_remove') return chart.origin === 'agent' && chart.mark === 'new' ? undefined : (err('pref_not_yours', { reason: 'only_the_person_removes', field: verb, chartId: chart.id }) as Result<never>);
  const hidden = maskChart(chart, boardReader(ctx)).hidden ?? [];
  const changes = (typeof input.changes === 'object' && input.changes !== null ? input.changes : {}) as Record<string, unknown>;
  const over = hidden.find((h) => (h === 'title' ? 'title' : 'only') in changes);
  // It would write over words or a customer it cannot see, and could never put them back.
  return over === undefined ? undefined : (err('pref_not_yours', { reason: 'hidden_from_you', field: over === 'title' ? 'title' : 'only', chartId: chart.id }) as Result<never>);
}

function writeBoard(ctx: WorkspaceContext, who: TurnoverWho, charts: TurnoverChart[]): Result<{ changed: boolean }> {
  if (charts.length > MAX_CHARTS) return err('board_full', { max: MAX_CHARTS }) as Result<never>;
  const r = prefsSetThrough(ctx, { key: TURNOVER_BOARD_PREF, value: charts, ...named(who) });
  if (r.ok) return ok({ changed: r.changed });
  return (r.error === 'invalid_pref_value' ? err('board_full', { max: MAX_CHARTS, reason: 'too_large' }) : r) as Result<never>;
}

/** The answer of a write: the board as it now stands, and for a person the one before it. */
function written(ctx: WorkspaceContext, who: TurnoverWho, before: readonly TurnoverChart[], after: readonly TurnoverChart[], more: Record<string, unknown>): Result {
  const reader = boardReader(ctx);
  return ok({ ...more, charts: shown(ctx, after).map((c) => maskChart(c, reader)), marks: marksOf(shown(ctx, after)), ...(byAgent(ctx, who) ? {} : { previousCharts: before.map((c) => maskChart(c, reader)) }) });
}

/** A title says who wrote it: one from a seat that could not see every name stays readable to such a seat. */
const signed = (chart: TurnoverChart, reader: BoardReader, wroteTitle: boolean): TurnoverChart => {
  if (!wroteTitle || chart.title === undefined) return chart;
  const { titleSafe: _t, ...rest } = chart;
  return !reader.payers && !reader.titles ? { ...rest, titleSafe: true } : rest;
};

// ---- reads ----------------------------------------------------------------------------------------------------------

/** `turnover_board_get`. */
export function turnoverBoardGet(ctx: WorkspaceContext, input: TurnoverWho = {}): Result {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const reader = boardReader(ctx);
  const palette = paletteOf(ctx, input);
  const charts = shown(ctx, b.charts);
  const has = (m: string): boolean => charts.some((c) => c.measure === m && c.groupBy === 'none');
  const offered = [...PROPOSALS, ...FIGURE_PROPOSALS.filter((m) => !has(m)).map((measure) => ({ measure, groupBy: 'none' as const }))];
  return ok({
    charts: charts.map((c) => maskChart(c, reader)),
    names: Object.fromEntries(charts.map((c) => [c.id, turnoverTitle(c)])),
    starter: b.starter,
    start: startsOf(ctx),
    marks: marksOf(charts),
    proposals: offered
      .map((p) => complete({ ...p, id: 'neu' }, palette, 'role'))
      .filter((c) => applies(ctx, c))
      .map(({ id: _id, ...chart }) => ({ name: turnoverTitle(chart), chart })),
    measures: TURNOVER_MEASURE_DEFS.filter((d) => applies(ctx, d)),
    periods: TURNOVER_PERIODS,
    compares: TURNOVER_COMPARE,
    grid: { columns: GRID_COLUMNS, maxRows: MAX_ROWS, maxCharts: MAX_CHARTS },
  });
}

export interface TurnoverChartRef extends TurnoverWho {
  chartId?: unknown;
  chart?: unknown;
  from?: unknown;
  to?: unknown;
}

function chartOf(ctx: WorkspaceContext, input: TurnoverChartRef): Result<{ chart: TurnoverChart }> {
  if (input.chart !== undefined) {
    const say = isObject(input.chart) ? told(ctx, input.chart, boardReader(ctx)) : undefined;
    if (say !== undefined && !say.ok) return say;
    const n = normaliseTurnoverChart(say?.given ?? input.chart, undefined, { id: 'neu', palette: paletteOf(ctx, input), origin: 'person' });
    if ('problem' in n) return err('invalid_chart', { ...n.problem }) as Result<never>;
    if (!applies(ctx, n.chart)) return err('invalid_chart', { field: 'measure', reason: 'no_input_vat_under_this_method' }) as Result<never>;
    return ok({ chart: n.chart });
  }
  if (typeof input.chartId !== 'string' || input.chartId === '') return err('invalid_input', { field: 'chartId', reason: 'chartId_or_chart' }) as Result<never>;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const chart = shown(ctx, b.charts).find((c) => c.id === input.chartId);
  return chart === undefined ? (err('chart_not_found', { chartId: input.chartId }) as Result<never>) : ok({ chart });
}

/** `turnover_chart_data`. */
export function turnoverChartData(ctx: WorkspaceContext, input: TurnoverChartRef & { choices?: unknown }): Result {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const page = pageWindow(ctx, input);
  if ('ok' in page) return page;
  const c = chartOf(ctx, input);
  if (!c.ok) return c;
  const reader = boardReader(ctx);
  const d = chartFigures(ctx, reader, c.chart, page, input.choices === true);
  return d.ok ? ok({ ...d, chart: maskChart(c.chart, reader) }) : d;
}

/** `turnover_entries`: a figure of the summary (`turnover.ts`), or one value of a chart. */
export function turnoverEntriesOf(ctx: WorkspaceContext, input: TurnoverEntriesInput & TurnoverChartRef & { key?: unknown; series?: unknown }): Result {
  if (input.chart === undefined && input.chartId === undefined) {
    const lone = (['key', 'series'] as const).find((k) => input[k] !== undefined);
    return lone === undefined ? turnoverEntries(ctx, input) : err('invalid_input', { field: lone, reason: 'needs chartId or chart' });
  }
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  const mixed = (['figure', 'month', 'source', 'customer', 'top'] as const).find((k) => input[k] !== undefined);
  if (mixed !== undefined) return err('invalid_input', { field: mixed, reason: 'the chart says what is read' });
  const page = pageWindow(ctx, input);
  if ('ok' in page) return page;
  const c = chartOf(ctx, input);
  return c.ok ? chartEntries(ctx, boardReader(ctx), c.chart, page, input) : c;
}

/** `turnover_ask`: a sentence read into a chart, or into a change of one. Nothing is stored. */
export function turnoverAsk(ctx: WorkspaceContext, input: TurnoverWho & { question?: unknown; chartId?: unknown }): Result {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  if (typeof input.question !== 'string' || input.question.trim() === '' || input.question.length > 300) return err('invalid_input', { field: 'question' });
  let base: TurnoverChart | undefined;
  if (input.chartId !== undefined) {
    const c = chartOf(ctx, { chartId: input.chartId, ...named(input) });
    if (!c.ok) return c;
    base = c.chart;
  } else {
    const seat = prefsGetWhole(ctx, { key: TURNOVER_BOARD_PREF, ...named(input) });
    if (!seat.ok) return seat;
  }
  const r = readTurnoverSentence(input.question, base);
  const examples = ['nach Konto, als Kreis', 'pro Quartal mit Vorjahr', 'aufgeteilt nach Quelle'];
  if (r === null) return err('not_understood', { examples });
  const n = normaliseTurnoverChart(r.changes, base, { id: 'neu', palette: paletteOf(ctx, input), origin: 'ask' });
  if ('problem' in n) return err('not_understood', { problem: n.problem, understood: r.understood, examples });
  const reader = boardReader(ctx);
  return ok({ chart: maskChart(n.chart, reader), name: turnoverTitle(n.chart), changes: r.changes, understood: r.understood, ...(base === undefined ? {} : { previous: maskChart(base, reader) }) });
}

// ---- writes ---------------------------------------------------------------------------------------------------------

type Begun = { charts: TurnoverChart[]; starter: boolean; agent: boolean; reader: BoardReader };

/** What every write checks first: the books, the seat, the board. */
function begin(ctx: WorkspaceContext, verb: string, input: TurnoverWho): Result<Begun> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable as Result<never>;
  const refused = turnoverSeatRefusal(ctx, verb, input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const b = readBoard(ctx, input);
  return b.ok ? ok({ charts: b.charts, starter: b.starter, agent: byAgent(ctx, input), reader: boardReader(ctx) }) : b;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `turnover_chart_add`. */
export function turnoverChartAdd(ctx: WorkspaceContext, input: TurnoverWho & { chart?: unknown; position?: unknown }): Result {
  const b = begin(ctx, 'turnover_chart_add', input);
  if (!b.ok) return b;
  if (!isObject(input.chart)) return err('invalid_input', { field: 'chart' });
  const position = input.position ?? 0;
  if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) return err('invalid_input', { field: 'position' });
  const given = plainFields(input.chart, b.agent);
  const say = told(ctx, given, b.reader);
  if (!say.ok) return say;
  const fallback = { id: 'neu', palette: paletteOf(ctx, input), origin: b.agent ? ('agent' as const) : ('person' as const) };
  const n = normaliseTurnoverChart(say.given, undefined, fallback);
  if ('problem' in n) return err('invalid_chart', { ...n.problem });
  if (!applies(ctx, n.chart)) return err('invalid_chart', { field: 'measure', reason: 'no_input_vat_under_this_method' });
  // Compared as this caller sees the board: a hidden title or customer makes a chart another one, guessed right or wrong.
  const same = (c: TurnoverChart): boolean => content(b.reader.titles ? c : maskChart(c, b.reader)) === content(n.chart);
  const twin = typeof given.id === 'string' ? b.charts.find((c) => c.id === given.id) : b.charts.find(same);
  if (twin !== undefined) {
    if (!same(twin)) return err('chart_exists', { chartId: twin.id });
    // Already there: a replay moves nothing, and a drafted board becomes the person's as it stands.
    const kept = b.starter ? writeBoard(ctx, input, b.charts) : undefined;
    if (kept !== undefined && !kept.ok) return kept;
    return written(ctx, input, b.charts, b.charts, { chart: maskChart(twin, b.reader), added: false, position: shown(ctx, b.charts).indexOf(twin) });
  }
  let id = n.chart.id;
  for (let i = 1; typeof given.id !== 'string' && (i === 1 || b.charts.some((c) => c.id === id)); i += 1) id = `g${i}`;
  const chart = signed({ ...n.chart, id, ...(b.agent ? { mark: 'new' as const } : {}) }, b.reader, true);
  const at = Math.min(position, b.charts.length);
  const after = [...b.charts.slice(0, at), chart, ...b.charts.slice(at)];
  const w = writeBoard(ctx, input, after);
  return w.ok ? written(ctx, input, b.charts, after, { chart: maskChart(chart, b.reader), added: true, position: at }) : w;
}

/** `turnover_chart_update`. */
export function turnoverChartUpdate(ctx: WorkspaceContext, input: TurnoverWho & { chartId?: unknown; changes?: unknown }): Result {
  if (typeof input.chartId !== 'string' || input.chartId === '') return err('invalid_input', { field: 'chartId' });
  if (!isObject(input.changes)) return err('invalid_input', { field: 'changes' });
  const b = begin(ctx, 'turnover_chart_update', input);
  if (!b.ok) return b;
  const previous = shown(ctx, b.charts).find((c) => c.id === input.chartId);
  if (previous === undefined) return err('chart_not_found', { chartId: input.chartId });
  const changes = plainFields(input.changes, true);
  if ('id' in changes && changes.id !== previous.id) return err('invalid_input', { field: 'changes.id', reason: 'id_is_fixed' });
  const say = told(ctx, changes, b.reader);
  if (!say.ok) return say;
  const n = normaliseTurnoverChart({ ...say.given, mark: b.agent ? (previous.mark ?? 'changed') : null }, previous, { id: previous.id, palette: previous.palette, origin: previous.origin });
  if ('problem' in n) return err('invalid_chart', { ...n.problem });
  if (!applies(ctx, n.chart)) return err('invalid_chart', { field: 'measure', reason: 'no_input_vat_under_this_method' });
  const chart = signed(n.chart, b.reader, 'title' in changes);
  const after = b.charts.map((c) => (c === previous ? chart : c));
  const w = writeBoard(ctx, input, after);
  return w.ok ? written(ctx, input, b.charts, after, { chart: maskChart(chart, b.reader), previous: maskChart(previous, b.reader), changed: w.changed }) : w;
}

/** `turnover_chart_remove`. */
export function turnoverChartRemove(ctx: WorkspaceContext, input: TurnoverWho & { chartId?: unknown }): Result {
  if (typeof input.chartId !== 'string' || input.chartId === '') return err('invalid_input', { field: 'chartId' });
  const b = begin(ctx, 'turnover_chart_remove', input);
  if (!b.ok) return b;
  const at = b.charts.findIndex((c) => c.id === input.chartId);
  if (at < 0) return written(ctx, input, b.charts, b.charts, { removed: false, chart: null, position: null });
  const after = b.charts.filter((_, i) => i !== at);
  // An empty list is the drafted board, so the last chart stays; «Zurück auf Standard» is the way to a fresh one.
  if (shown(ctx, after).length === 0) return err('board_would_be_empty', { hint: 'turnover_board_reset brings the drafted board back' });
  const w = writeBoard(ctx, input, after);
  return w.ok ? written(ctx, input, b.charts, after, { removed: true, chart: maskChart(b.charts[at] as TurnoverChart, b.reader), position: at }) : w;
}

/** `turnover_board_arrange`. */
export function turnoverBoardArrange(ctx: WorkspaceContext, input: TurnoverWho & { order?: unknown; sizes?: unknown }): Result {
  if (input.order === undefined && input.sizes === undefined) return err('invalid_input', { field: 'order', reason: 'order_or_sizes' });
  const b = begin(ctx, 'turnover_board_arrange', input);
  if (!b.ok) return b;
  let after = b.charts.slice();
  if (input.order !== undefined) {
    const ids = shown(ctx, after).map((c) => c.id);
    const order = input.order;
    if (!Array.isArray(order) || order.length !== ids.length || new Set(order).size !== ids.length || order.some((x) => !ids.includes(x as string))) return err('invalid_order', { expected: ids });
    // A chart this book has no figure for now keeps its place.
    const next = [...(order as string[])];
    after = after.map((c) => (ids.includes(c.id) ? (b.charts.find((x) => x.id === next[0] && next.shift() !== undefined) as TurnoverChart) : c));
  }
  if (input.sizes !== undefined) {
    if (!Array.isArray(input.sizes)) return err('invalid_input', { field: 'sizes' });
    for (const s of input.sizes as unknown[]) {
      const x = isObject(s) ? s : {};
      const i = after.findIndex((c) => c.id === x.chartId && applies(ctx, c));
      const was = after[i];
      if (was === undefined) return err('chart_not_found', { chartId: x.chartId ?? null });
      const n = normaliseTurnoverChart({ ...(x.w === undefined ? {} : { w: x.w }), ...(x.h === undefined ? {} : { h: x.h }) }, was, { id: was.id, palette: was.palette, origin: was.origin });
      if ('problem' in n) return err('invalid_chart', { chartId: was.id, ...n.problem });
      after[i] = n.chart;
    }
  }
  if (b.agent) {
    after = after.map((c, i) => {
      const was = b.charts.findIndex((x) => x.id === c.id);
      const moved = was !== i || b.charts[was]!.w !== c.w || b.charts[was]!.h !== c.h;
      return moved && c.mark === undefined ? { ...c, mark: 'changed' as const } : c;
    });
  }
  const w = writeBoard(ctx, input, after);
  return w.ok ? written(ctx, input, b.charts, after, { changed: w.changed }) : w;
}

/** `turnover_board_reset`: «Zurück auf Standard». */
export function turnoverBoardReset(ctx: WorkspaceContext, input: TurnoverWho = {}): Result {
  const b = begin(ctx, 'turnover_board_reset', input);
  if (!b.ok) return b;
  const r = prefsReset(ctx, { key: TURNOVER_BOARD_PREF, ...named(input) });
  if (!r.ok) return r;
  const after = readBoard(ctx, input);
  return after.ok ? written(ctx, input, b.charts, after.charts, { reset: r.changed }) : after;
}

/** `turnover_board_restore`: an earlier board put back whole, exactly as sent (Rückgängig): the `previousCharts` of an answer. */
export function turnoverBoardRestore(ctx: WorkspaceContext, input: TurnoverWho & { charts?: unknown }): Result {
  const b = begin(ctx, 'turnover_board_restore', input);
  if (!b.ok) return b;
  if (!Array.isArray(input.charts) || input.charts.length === 0) return err('invalid_input', { field: 'charts', reason: 'the previousCharts of an answer' });
  const palette = paletteOf(ctx, input);
  const after: TurnoverChart[] = [];
  for (const raw of input.charts as unknown[]) {
    const say = isObject(raw) ? told(ctx, raw, b.reader) : undefined;
    if (say !== undefined && !say.ok) return say;
    const n = normaliseTurnoverChart(say?.given ?? raw, undefined, { id: '', palette, origin: 'person' });
    if ('problem' in n) return err('invalid_chart', { chart: after.length, ...n.problem });
    if (after.some((c) => c.id === n.chart.id)) return err('chart_exists', { chartId: n.chart.id });
    after.push((raw as { titleSafe?: unknown }).titleSafe === true && n.chart.title !== undefined && b.charts.some((c) => c.titleSafe === true && c.title === n.chart.title) ? { ...n.chart, titleSafe: true } : n.chart);
  }
  if (shown(ctx, after).length === 0) return err('board_would_be_empty', { hint: 'turnover_board_reset brings the drafted board back' });
  const w = writeBoard(ctx, input, after);
  return w.ok ? written(ctx, input, b.charts, after, { changed: w.changed }) : w;
}

/**
 * `turnover_start_set`: the board everyone starts with. `from` is `mine` (the caller's board as it stands), `till` (the
 * drafted one) or the id of an earlier start. Nobody's own arrangement is touched.
 */
export function turnoverStartSet(ctx: WorkspaceContext, input: { from?: unknown } = {}): Result {
  const may = ctx.capabilities.assert('manage_settings');
  if (!may.ok) return may;
  const refused = turnoverSeatRefusal(ctx, 'turnover_start_set', input);
  if (refused !== undefined) return refused;
  if (typeof input.from !== 'string' || input.from === '') return err('invalid_input', { field: 'from', reason: 'mine, till or the id of an earlier start' });
  const rows = startRows(ctx);
  let json: string | null = null;
  if (input.from === 'mine') {
    const b = readBoard(ctx, {});
    if (!b.ok) return b;
    // Still on the start itself: there is nothing of one's own to hand on.
    if (b.starter) return ok({ changed: false, previous: startsOf(ctx).current, start: startsOf(ctx) });
    json = JSON.stringify(asStart(b.charts));
  } else if (input.from !== TURNOVER_START_TILL) {
    const row = rows.find((r) => r.id === input.from);
    if (row === undefined) return err('start_not_found', { from: input.from, known: startsOf(ctx).choices.map((c) => c.id) });
    json = row.charts_json;
  }
  const previous = startsOf(ctx).current;
  const changed = (rows[0]?.charts_json ?? null) !== json;
  if (changed) {
    const id = ctx.ids.next('tstart');
    const at = ctx.clock.now();
    ctx.store.tx(() => {
      ctx.store.db.prepare('INSERT INTO turnover_start (id, workspace_id, charts_json, actor, at) VALUES (?, ?, ?, ?, ?)').run(id, ctx.workspaceId, json, ctx.actor, at);
      ctx.audit.record({ entityKind: 'turnover_start', entityId: id, action: 'create', actor: ctx.actor, at });
    });
  }
  return ok({ changed, previous, start: startsOf(ctx) });
}

/** `turnover_marks_clear`: «Gesehen». */
export function turnoverMarksClear(ctx: WorkspaceContext, input: TurnoverWho = {}): Result {
  const b = begin(ctx, 'turnover_marks_clear', input);
  if (!b.ok) return b;
  const cleared = b.charts.filter((c) => c.mark !== undefined).length;
  if (cleared === 0) return written(ctx, input, b.charts, b.charts, { cleared });
  const after = b.charts.map(({ mark: _m, ...c }): TurnoverChart => c);
  const w = writeBoard(ctx, input, after);
  return w.ok ? written(ctx, input, b.charts, after, { cleared }) : w;
}
