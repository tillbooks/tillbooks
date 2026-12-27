/**
 * D303 Insights: THE PERSON'S BOARD, saved on every change (D303 point 8), and the agent's cadence (point 6).
 *
 * The board is the person-per-book preference `insights.board` (D178's registry, `workspace` scope): the verbs
 * here read and write it ONLY through `prefsGet` / `prefsSetThrough`, so the seat rules, the agent's `forPerson`
 * (D213 R5) and the byte ceiling are the registry's, never a second copy. The board is NOT in
 * `AGENT_MAY_SET_PREFS`: an agent writes it only through these verbs, which mark its every change (D303 point 5),
 * never through `prefs_set` / `prefs_reset`, which would let it clear the marks (`AGENT_WRITES_THROUGH`). Nothing here touches the ledger. Empty (the default) is the starter board, drafted on read; the first
 * change stores it with the change applied, so «Zurück auf Standard» is a reset of the preference.
 *
 * Every write is ABSOLUTE and settles on a replay (the `prefs_set` posture, conformance's key exemption): an add
 * names its chart id (given, or the spec's own hash), so adding the same chart twice finds it there; a change sets
 * fields; a remove of a chart that is gone removes nothing; the arrangement is a list. Undo is the caller's: every
 * change answers the chart as it was (`previous`), and sending it back is the Rückgängig.
 *
 * A chart the agent adds or changes for a person is marked `new` or `changed` until the person has seen it (the
 * counter in the head, `insights.refresh_show`); a person's own change clears its mark.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { prefsGet, prefsReset, prefsSet, prefsSetThrough, prefWriteRefusal } from '../customization/prefs.js';
import { isGovernedSeat } from '../access/capability.js';
import { INSIGHT_ROLES } from '../customization/prefDefs/insights.js';
import type { InsightPalette, InsightRefresh, InsightRole } from '../customization/prefDefs/insights.js';
import { GRID_COLUMNS, MAX_CHARTS, MAX_ROWS, MEASURE_DEFS, chartRequires, normaliseSpec } from './spec.js';
import type { ChartSpec } from './spec.js';
import { draftedQuestions, mayRead, readQuestion, roleProposals, starterBoard } from './starter.js';
import { chartData, chartDrill, todayOf } from './data.js';
import { addDays, shiftMonths } from './period.js';

const BOARD = 'insights.board';
const STATE = 'insights.refresh_state';

interface Who {
  forPerson?: unknown;
}

function pref<T>(ctx: WorkspaceContext, key: string, who: Who): Result<{ value: T; isDefault: boolean }> {
  const r = prefsGet(ctx, { key, ...(who.forPerson !== undefined ? { forPerson: who.forPerson } : {}) });
  if (!r.ok) return r as Result<never>;
  const view = r.pref as unknown as { value: T; isDefault: boolean };
  return ok({ value: view.value, isDefault: view.isDefault });
}

/** The palette new charts start with (`appearance.chart_palette`, Geldfluss by default). */
function paletteOf(ctx: WorkspaceContext, who: Who): InsightPalette {
  const r = pref<string>(ctx, 'appearance.chart_palette', who);
  return r.ok ? (r.value as InsightPalette) : 'geldfluss';
}

/**
 * True when the caller is a governed seat (the agent, a token, a plugin): its adds and changes are marked until the
 * person has seen them, and it can neither supply nor clear a mark (D303 point 5). A governed seat writes a board only
 * for a person it names (`forPerson`, the prefs rule), so this is the same as acting for somebody else.
 */
function byAgent(ctx: WorkspaceContext, who: Who): boolean {
  return isGovernedSeat(ctx.store, ctx.actor) || (typeof who.forPerson === 'string' && who.forPerson !== ctx.actor);
}

/** The fields a caller never sets itself: the mark is the board's record of what the person has not seen yet. */
function withoutMarkFields(given: Record<string, unknown>, agent: boolean): Record<string, unknown> {
  const { mark: _mark, origin, ...rest } = given;
  return agent || origin === undefined ? rest : { ...rest, origin };
}

interface Board {
  charts: ChartSpec[];
  starter: boolean;
}

/**
 * The person's WHOLE board, the starter board unfiltered: a write keeps every chart of the person, also the ones
 * the calling seat may not read (a narrowed agent's first change must not store its own narrowed starter board as
 * the person's). What a caller is shown is `shown`, the charts it may read.
 */
function readBoard(ctx: WorkspaceContext, who: Who): Result<{ board: Board }> {
  const r = pref<unknown[]>(ctx, BOARD, who);
  if (!r.ok) return r as Result<never>;
  if (r.value.length === 0) return ok({ board: { charts: starterBoard(ctx, paletteOf(ctx, who), true), starter: true } });
  const charts: ChartSpec[] = [];
  for (const raw of r.value) {
    // A stored chart a later build no longer understands is skipped, never a broken board.
    const n = normaliseSpec(raw, undefined, { id: 'x', palette: 'geldfluss', origin: 'person' });
    if ('spec' in n && !charts.some((c) => c.id === n.spec.id)) charts.push(n.spec);
  }
  return ok({ board: { charts, starter: false } });
}

/**
 * The id a new chart takes: the one asked for, unless a chart the caller may NOT read holds it. Then a fresh id
 * derived from the asked one (the same every time, so a replay finds the chart it added), so a clash neither
 * overwrites the hidden chart nor tells the caller it is there (round-3 critic, 20.12.2026).
 */
function freeId(all: readonly ChartSpec[], visible: readonly ChartSpec[], asked: string): string {
  const hidden = (id: string): boolean => all.some((c) => c.id === id) && !visible.some((c) => c.id === id);
  let id = asked;
  for (let n = 1; hidden(id); n += 1) id = specId({ asked, n });
  return id;
}

/** The charts of a board the caller may read: what it is shown, and the only ones it may name. */
function shown(ctx: WorkspaceContext, charts: readonly ChartSpec[]): ChartSpec[] {
  return charts.filter((c) => mayRead(ctx, c));
}

/**
 * THE SEAT'S REFUSALS of an Insights write, ONE function: each write verb asks it before it changes anything, and
 * `explain_permission` asks the same function, so the prediction cannot drift from the call (D303 point 5, the
 * re-critic of 20.12.2026). Reads only. Undefined: the seat may make the call (its own validation still answers).
 *  - first the write of the preference itself, the plan `prefs_set` runs (`prefWriteRefusal`): membership, a
 *    plugin, an agent that names no person, the owner's `agent.may_set_person_prefs` off;
 *  - «Gesehen» and «Zurück auf Standard» are the person's acts: a governed seat is `pref_not_yours`;
 *  - X on a chart the person has seen, or on the person's own, is the person's act: an agent removes only its own
 *    draft the person has not seen yet (the way back of its add);
 *  - a chart the seat may not read is not there for it (`chart_not_found`; a remove of it removes nothing).
 */
export function insightsSeatRefusal(ctx: WorkspaceContext, verb: string, input: Record<string, unknown>): Result<never> | undefined {
  const who = input as InsightsWho;
  const write = prefWriteRefusal(ctx, verb === 'insights_refresh_mark' ? STATE : BOARD, who.forPerson);
  if (write !== undefined) return write;
  // A chart the caller may not read is one it cannot put on a board either (chart_data refuses it the same way), so
  // what it adds is always among what it is shown, and a replay finds it there.
  if (verb === 'insights_chart_add' && typeof input.chart === 'object' && input.chart !== null) {
    const probe = normaliseSpec({ id: 'probe', ...(input.chart as Record<string, unknown>) }, undefined, { id: 'probe', palette: 'geldfluss', origin: 'person' });
    const denied = 'spec' in probe ? chartRequires(probe.spec).find((cap) => !ctx.capabilities.assert(cap).ok) : undefined;
    if (denied !== undefined && 'spec' in probe) return err('permission_denied', { capability: denied, measure: probe.spec.measure }) as Result<never>;
  }
  const agent = byAgent(ctx, who);
  if (verb === 'insights_marks_clear' && agent) return err('pref_not_yours', { reason: 'only_the_person_has_seen', field: verb }) as Result<never>;
  if (verb === 'insights_board_reset' && agent) return err('pref_not_yours', { reason: 'only_the_person_resets', field: verb }) as Result<never>;
  const named: unknown[] =
    verb === 'insights_chart_update' || verb === 'insights_chart_remove'
      ? [input.chartId]
      : verb === 'insights_board_arrange' && Array.isArray(input.sizes)
        ? (input.sizes as { chartId?: unknown }[]).map((x) => x?.chartId)
        : [];
  if (named.length === 0) return undefined;
  const b = readBoard(ctx, who);
  if (!b.ok) return undefined;
  for (const id of named) {
    const chart = b.board.charts.find((c) => c.id === id);
    if (chart === undefined) continue;
    if (!mayRead(ctx, chart)) {
      if (verb === 'insights_chart_remove') continue;
      return err('chart_not_found', { chartId: id }) as Result<never>;
    }
    if (verb === 'insights_chart_remove' && agent && !(chart.origin === 'agent' && chart.mark === 'new')) {
      return err('pref_not_yours', { reason: 'only_the_person_removes', field: verb, chartId: chart.id }) as Result<never>;
    }
  }
  return undefined;
}

function writeBoard(ctx: WorkspaceContext, who: Who, charts: ChartSpec[]): Result<{ changed: boolean }> {
  if (charts.length > MAX_CHARTS) return err('board_full', { max: MAX_CHARTS }) as Result<never>;
  const r = prefsSetThrough(ctx, { key: BOARD, value: charts, ...(who.forPerson !== undefined ? { forPerson: who.forPerson } : {}) });
  if (!r.ok) return (r.error === 'invalid_pref_value' ? err('board_full', { max: MAX_CHARTS, reason: 'too_large' }) : r) as Result<never>;
  return ok({ changed: r.changed as boolean });
}

function marksOf(charts: readonly ChartSpec[]): { new: number; changed: number } {
  return { new: charts.filter((c) => c.mark === 'new').length, changed: charts.filter((c) => c.mark === 'changed').length };
}

/** A short, stable id for a chart from its spec (FNV-1a over its canonical JSON), so a replayed add finds it. */
function specId(spec: Record<string, unknown>): string {
  const keys = Object.keys(spec).filter((k) => k !== 'id' && k !== 'mark' && k !== 'origin').sort();
  const text = JSON.stringify(keys.map((k) => [k, spec[k]]));
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `c${h.toString(36)}`;
}

function sameChart(a: ChartSpec, b: ChartSpec): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The same chart on the board, whoever drew it and whether it was seen (mark and origin aside). */
function sameContent(a: ChartSpec, b: ChartSpec): boolean {
  const strip = ({ mark: _m, origin: _o, ...rest }: ChartSpec) => rest;
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

// ------------------------------------------------------------------------------------------------
// Reads
// ------------------------------------------------------------------------------------------------

export interface InsightsWho {
  forPerson?: string;
}

/** `insights_board_get`: the person's charts in order, whether they are still the starter board, the marks. */
export function insightsBoardGet(ctx: WorkspaceContext, input: InsightsWho = {}): Result {
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const settings: Record<string, unknown> = {};
  for (const key of ['insights.role', 'insights.refresh', 'insights.refresh_days', 'insights.refresh_only_new', 'insights.refresh_effort', 'insights.refresh_show', 'insights.data_open', 'insights.agent_edit', 'insights.resize', 'appearance.chart_palette']) {
    const r = pref<unknown>(ctx, key, input);
    if (r.ok) settings[key] = r.value;
  }
  const charts = shown(ctx, b.board.charts);
  return ok({ charts, starter: b.board.starter, marks: marksOf(charts), settings, grid: { columns: GRID_COLUMNS, maxRows: MAX_ROWS, maxCharts: MAX_CHARTS } });
}

function chartOf(ctx: WorkspaceContext, input: { chartId?: unknown; chart?: unknown; forPerson?: unknown }): Result<{ spec: ChartSpec }> {
  if (input.chart !== undefined) {
    const n = normaliseSpec(input.chart, undefined, { id: 'preview', palette: paletteOf(ctx, input), origin: 'person' });
    return 'spec' in n ? ok({ spec: n.spec }) : (err('invalid_chart', { ...n.problem }) as Result<never>);
  }
  if (typeof input.chartId !== 'string' || input.chartId.length === 0) return err('invalid_input', { field: 'chartId', reason: 'chartId_or_chart' }) as Result<never>;
  const b = readBoard(ctx, input);
  if (!b.ok) return b as Result<never>;
  const spec = shown(ctx, b.board.charts).find((c) => c.id === input.chartId);
  return spec === undefined ? (err('chart_not_found', { chartId: input.chartId }) as Result<never>) : ok({ spec });
}

export interface InsightsChartRef extends InsightsWho {
  chartId?: string;
  /** An unsaved chart (a role proposal, an asked question), read without adding it. */
  chart?: unknown;
}

/** `insights_chart_data`. */
export function insightsChartData(ctx: WorkspaceContext, input: InsightsChartRef): Result {
  const c = chartOf(ctx, input);
  if (!c.ok) return c;
  const d = chartData(ctx, c.spec);
  return d.ok ? ok({ ...d, chart: c.spec }) : d;
}

/** `insights_drill`. */
export function insightsDrill(ctx: WorkspaceContext, input: InsightsChartRef & { key?: string; series?: string; limit?: number }): Result {
  const c = chartOf(ctx, input);
  if (!c.ok) return c;
  if (input.key !== undefined && (typeof input.key !== 'string' || input.key.length === 0)) return err('invalid_input', { field: 'key' });
  return chartDrill(ctx, c.spec, { ...(input.key !== undefined ? { key: input.key } : {}), ...(input.series !== undefined ? { series: input.series } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) });
}

/** `insights_suggestions`: the three drafted questions and the role's KPIs (`insights.role`, or `role`). */
export function insightsSuggestions(ctx: WorkspaceContext, input: InsightsWho & { role?: string } = {}): Result {
  // Membership first, whether or not a role is named: the palette is the person's own preference, its refusal the answer.
  const palette = pref<string>(ctx, 'appearance.chart_palette', input);
  if (!palette.ok) return palette;
  let role: InsightRole;
  if (input.role !== undefined) {
    if (!(INSIGHT_ROLES as readonly string[]).includes(input.role)) return err('invalid_input', { field: 'role', allowed: INSIGHT_ROLES });
    role = input.role as InsightRole;
  } else {
    const r = pref<string>(ctx, 'insights.role', input);
    if (!r.ok) return r;
    role = r.value as InsightRole;
  }
  return ok({ role, questions: draftedQuestions(ctx, palette.value as InsightPalette), charts: roleProposals(ctx, role, palette.value as InsightPalette), measures: MEASURE_DEFS.map((d) => ({ measure: d.measure, label: d.label, unit: d.unit, groupings: d.groupings, defaultType: d.defaultType })) });
}

/** `insights_ask`: a typed sentence read into a chart (new, or a change of `chartId`), NOT saved. */
export function insightsAsk(ctx: WorkspaceContext, input: InsightsWho & { question?: unknown; chartId?: unknown }): Result {
  // Membership first, as every board read: the palette is the person's own preference, and a refusal of it is the answer.
  const palette = pref<string>(ctx, 'appearance.chart_palette', input);
  if (!palette.ok) return palette;
  if (typeof input.question !== 'string' || input.question.trim().length === 0 || input.question.length > 300) return err('invalid_input', { field: 'question' });
  let base: ChartSpec | undefined;
  if (input.chartId !== undefined) {
    const c = chartOf(ctx, { chartId: input.chartId, forPerson: input.forPerson });
    if (!c.ok) return c;
    base = c.spec;
  }
  const r = readQuestion(input.question, base, { id: specId({ q: input.question.trim().toLowerCase() }), palette: palette.value as InsightPalette });
  if (r.chart === undefined) return err('not_understood', { understood: r.understood, ...(r.problem !== undefined ? { problem: r.problem } : {}), examples: ['Umsatz pro Quartal mit Vorjahr', 'Aufwand nach Konto als Kreis', 'Personalaufwand pro Monat'] });
  return ok({ chart: r.chart, understood: r.understood, ...(base !== undefined ? { previous: base } : {}) });
}

// ------------------------------------------------------------------------------------------------
// Writes, each saved at once
// ------------------------------------------------------------------------------------------------

/** `insights_chart_add`: put a chart on the board, at `position` (default the top). */
export function insightsChartAdd(ctx: WorkspaceContext, input: InsightsWho & { chart?: unknown; position?: number }): Result {
  const refused = insightsSeatRefusal(ctx, 'insights_chart_add', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  if (typeof input.chart !== 'object' || input.chart === null || Array.isArray(input.chart)) return err('invalid_input', { field: 'chart' });
  const agent = byAgent(ctx, input);
  // A caller never supplies the mark; an agent's chart is always «new» and always the agent's (D303 point 5).
  const given = withoutMarkFields(input.chart as Record<string, unknown>, agent);
  const palette = paletteOf(ctx, input);
  const probe = normaliseSpec({ ...given, id: given.id ?? 'probe' }, undefined, { id: 'probe', palette, origin: agent ? 'agent' : 'person' });
  if ('problem' in probe) return err('invalid_chart', { ...probe.problem });
  const id = freeId(b.board.charts, shown(ctx, b.board.charts), typeof given.id === 'string' ? given.id : specId({ ...probe.spec, id: undefined } as unknown as Record<string, unknown>));
  const n = normaliseSpec({ ...given, id, ...(agent ? { mark: 'new' } : {}) }, undefined, { id, palette, origin: agent ? 'agent' : 'person' });
  if ('problem' in n) return err('invalid_chart', { ...n.problem });
  const existing = shown(ctx, b.board.charts).find((c) => c.id === id);
  if (existing !== undefined) {
    if (!sameContent(existing, n.spec)) return err('chart_exists', { chartId: id });
    // Already there: nothing moves. A starter board is stored as it stands, the person's first change.
    if (b.board.starter) {
      const w = writeBoard(ctx, input, b.board.charts);
      if (!w.ok) return w;
    }
    return ok({ chart: existing, added: false, position: b.board.charts.indexOf(existing), marks: marksOf(b.board.charts) });
  }
  const charts = b.board.charts.filter((c) => c.id !== id);
  const pos = input.position === undefined ? 0 : input.position;
  if (!Number.isInteger(pos) || pos < 0) return err('invalid_input', { field: 'position' });
  const at = Math.min(pos, charts.length);
  charts.splice(at, 0, n.spec);
  const w = writeBoard(ctx, input, charts);
  if (!w.ok) return w;
  return ok({ chart: n.spec, added: true, position: at, marks: marksOf(charts) });
}

/** `insights_chart_update`: change fields of one chart; answers the chart as it was, for Rückgängig. */
export function insightsChartUpdate(ctx: WorkspaceContext, input: InsightsWho & { chartId?: unknown; changes?: unknown }): Result {
  if (typeof input.chartId !== 'string' || input.chartId.length === 0) return err('invalid_input', { field: 'chartId' });
  if (typeof input.changes !== 'object' || input.changes === null || Array.isArray(input.changes)) return err('invalid_input', { field: 'changes' });
  const agent = byAgent(ctx, input);
  // The mark and the origin are the board's, never the caller's: an agent cannot unmark its own change (D303 point 5).
  const changes = withoutMarkFields(input.changes as Record<string, unknown>, true);
  if ('id' in changes && changes.id !== input.chartId) return err('invalid_input', { field: 'changes.id', reason: 'id_is_fixed' });
  const refused = insightsSeatRefusal(ctx, 'insights_chart_update', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const i = b.board.charts.findIndex((c) => c.id === input.chartId);
  if (i < 0) return err('chart_not_found', { chartId: input.chartId });
  const previous = b.board.charts[i]!;
  // An agent's change is marked until seen (a new chart stays «new»); a person's own change clears the mark.
  const mark = agent ? (previous.mark === 'new' ? 'new' : 'changed') : null;
  const n = normaliseSpec({ ...changes, mark }, previous, { id: previous.id, palette: previous.palette, origin: previous.origin });
  if ('problem' in n) return err('invalid_chart', { ...n.problem });
  const charts = b.board.charts.slice();
  charts[i] = n.spec;
  const w = writeBoard(ctx, input, charts);
  if (!w.ok) return w;
  return ok({ chart: n.spec, previous, changed: !sameChart(previous, n.spec) || b.board.starter, marks: marksOf(charts) });
}

/** `insights_chart_remove`: X on a card. Answers the chart and its place, so Rückgängig can add it back. */
export function insightsChartRemove(ctx: WorkspaceContext, input: InsightsWho & { chartId?: unknown }): Result {
  if (typeof input.chartId !== 'string' || input.chartId.length === 0) return err('invalid_input', { field: 'chartId' });
  // X is the person's act (D303 point 1): an agent takes back only its own draft the person has not seen yet.
  const refused = insightsSeatRefusal(ctx, 'insights_chart_remove', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const i = b.board.charts.findIndex((c) => c.id === input.chartId && mayRead(ctx, c));
  if (i < 0) return ok({ removed: false, chart: null, position: null });
  const chart = b.board.charts[i]!;
  const charts = b.board.charts.filter((c) => c.id !== input.chartId);
  if (charts.length === 0) {
    // An empty array is the default, the starter board: an emptied board is stored as an explicit empty list.
    return err('board_would_be_empty', { hint: 'insights_board_reset brings the starter board back' });
  }
  const w = writeBoard(ctx, input, charts);
  if (!w.ok) return w;
  return ok({ removed: true, chart, position: i, marks: marksOf(charts) });
}

/** `insights_board_arrange`: the order (every chart id once) and sizes (`w` 1 to 12, `h` 1 to 3), in one save. */
export function insightsBoardArrange(ctx: WorkspaceContext, input: InsightsWho & { order?: unknown; sizes?: unknown }): Result {
  if (input.order === undefined && input.sizes === undefined) return err('invalid_input', { field: 'order', reason: 'order_or_sizes' });
  const refused = insightsSeatRefusal(ctx, 'insights_board_arrange', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const before = b.board.charts;
  let charts = before.slice();
  if (input.order !== undefined) {
    if (!Array.isArray(input.order) || input.order.some((x) => typeof x !== 'string')) return err('invalid_input', { field: 'order' });
    const order = input.order as string[];
    // The order names the charts the caller is shown; a chart it may not read keeps its place among them.
    const ids = shown(ctx, charts).map((c) => c.id);
    if (order.length !== ids.length || new Set(order).size !== order.length || order.some((id) => !ids.includes(id))) {
      return err('invalid_order', { expected: ids });
    }
    const byId = new Map(charts.map((c) => [c.id, c]));
    let next = 0;
    charts = charts.map((c) => {
      if (!ids.includes(c.id)) return c;
      const id = order[next]!;
      next += 1;
      return byId.get(id)!;
    });
  }
  if (input.sizes !== undefined) {
    if (!Array.isArray(input.sizes)) return err('invalid_input', { field: 'sizes' });
    for (const s of input.sizes as unknown[]) {
      const x = s as { chartId?: unknown; w?: unknown; h?: unknown };
      const i = charts.findIndex((c) => c.id === x?.chartId && mayRead(ctx, c));
      if (i < 0) return err('chart_not_found', { chartId: x?.chartId ?? null });
      const n = normaliseSpec({ ...(x.w !== undefined ? { w: x.w } : {}), ...(x.h !== undefined ? { h: x.h } : {}) }, charts[i], { id: charts[i]!.id, palette: charts[i]!.palette, origin: charts[i]!.origin });
      if ('problem' in n) return err('invalid_chart', { chartId: x.chartId, ...n.problem });
      charts[i] = n.spec;
    }
  }
  // An agent's move or resize is a change like any other: marked until seen (D303 point 5), a new chart stays new.
  if (byAgent(ctx, input)) {
    charts = charts.map((c, i) => {
      const was = before.findIndex((x) => x.id === c.id);
      const moved = was !== i || before[was]!.w !== c.w || before[was]!.h !== c.h;
      return moved && c.mark !== 'new' ? { ...c, mark: 'changed' } : c;
    });
  }
  const w = writeBoard(ctx, input, charts);
  if (!w.ok) return w;
  return ok({ charts: charts.map((c) => ({ id: c.id, w: c.w, h: c.h })), changed: w.changed });
}

/** `insights_board_reset`: «Zurück auf Standard», the starter board again. */
export function insightsBoardReset(ctx: WorkspaceContext, input: InsightsWho = {}): Result {
  // «Zurück auf Standard» throws the person's board away, marks included: the person's act alone (D303 point 5).
  const refused = insightsSeatRefusal(ctx, 'insights_board_reset', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const r = prefsReset(ctx, { key: BOARD, ...(input.forPerson !== undefined ? { forPerson: input.forPerson } : {}) });
  if (!r.ok) return r;
  return ok({ reset: r.changed as boolean });
}

/** `insights_marks_clear`: the person has seen the agent's new and changed charts (all, or `chartIds`). */
export function insightsMarksClear(ctx: WorkspaceContext, input: InsightsWho & { chartIds?: unknown } = {}): Result {
  if (input.chartIds !== undefined && (!Array.isArray(input.chartIds) || input.chartIds.some((x) => typeof x !== 'string'))) return err('invalid_input', { field: 'chartIds' });
  // Only the person sees: a governed seat clearing the marks would hide the agent's own changes (D303 point 5).
  const refused = insightsSeatRefusal(ctx, 'insights_marks_clear', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const b = readBoard(ctx, input);
  if (!b.ok) return b;
  const pick = input.chartIds as string[] | undefined;
  let cleared = 0;
  const charts = b.board.charts.map((c) => {
    if (c.mark === undefined || (pick !== undefined && !pick.includes(c.id))) return c;
    cleared += 1;
    const { mark: _seen, ...rest } = c;
    return rest as ChartSpec;
  });
  if (cleared === 0) return ok({ cleared: 0, marks: marksOf(charts) });
  const w = writeBoard(ctx, input, charts);
  if (!w.ok) return w;
  return ok({ cleared, marks: marksOf(charts) });
}

// ------------------------------------------------------------------------------------------------
// The cadence (D303 point 6): a setting and two verbs, no background job
// ------------------------------------------------------------------------------------------------

interface RefreshState {
  lastRunAt?: string;
  /** The latest posted entry's `created_at` the agent had seen. */
  seenThrough?: string | null;
}

function newestEntry(ctx: WorkspaceContext): { at: string | null; count: (since: string | null | undefined) => number } {
  const row = ctx.store.db.prepare("SELECT MAX(created_at) AS at FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(ctx.workspaceId) as { at: string | null };
  return {
    at: row.at,
    count: (since) =>
      (since === null || since === undefined
        ? (ctx.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(ctx.workspaceId) as { n: number })
        : (ctx.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted' AND created_at > ?").get(ctx.workspaceId, since) as { n: number })
      ).n,
  };
}

/** The day after which the next look is due, for a cadence and the day of the last look. */
function nextDue(cadence: InsightRefresh, days: number, last: string): string | null {
  switch (cadence) {
    case 'off':
      return null;
    case 'on_start':
      return last;
    case 'daily':
      return addDays(last, 1);
    case 'weekly':
      return addDays(last, 7);
    case 'monthly':
      return shiftMonths(last, 1);
    case 'custom':
      return addDays(last, days);
  }
}

/**
 * `insights_refresh_status`: whether the agent's look is due now, by the person's cadence and the bookings it has
 * not seen. The agent calls it at the start of a session (`on_start`: every start counts) and looks only when
 * `due` is true; the Studio shows the same answer.
 */
export function insightsRefreshStatus(ctx: WorkspaceContext, input: InsightsWho = {}): Result {
  const cadence = pref<string>(ctx, 'insights.refresh', input);
  if (!cadence.ok) return cadence;
  const days = pref<number>(ctx, 'insights.refresh_days', input);
  const onlyNew = pref<string>(ctx, 'insights.refresh_only_new', input);
  const effort = pref<string>(ctx, 'insights.refresh_effort', input);
  const state = pref<RefreshState>(ctx, STATE, input);
  if (!days.ok || !onlyNew.ok || !effort.ok || !state.ok) return err('invalid_input', { field: 'forPerson' });
  const today = todayOf(ctx);
  const last = state.value.lastRunAt;
  const entries = newestEntry(ctx);
  const newBookings = entries.count(state.value.seenThrough);
  const c = cadence.value as InsightRefresh;
  let due: boolean;
  let reason: string;
  if (c === 'off') {
    due = false;
    reason = 'off';
  } else if (onlyNew.value === 'on' && last !== undefined && newBookings === 0) {
    due = false;
    reason = 'no_new_bookings';
  } else if (last === undefined) {
    due = true;
    reason = 'never_looked';
  } else {
    const next = nextDue(c, days.value, last.slice(0, 10));
    due = c === 'on_start' || (next !== null && today >= next);
    reason = due ? 'cadence_reached' : 'not_yet';
  }
  const next = last === undefined || c === 'off' ? null : nextDue(c, days.value, last.slice(0, 10));
  return ok({ cadence: c, days: days.value, onlyNew: onlyNew.value === 'on', effort: effort.value, lastRunAt: last ?? null, newBookings, due, reason, nextDueOn: c === 'on_start' ? null : next });
}

/** `insights_refresh_mark`: the agent has looked; remembered as the time and the newest booking it saw. */
export function insightsRefreshMark(ctx: WorkspaceContext, input: InsightsWho = {}): Result {
  const refused = insightsSeatRefusal(ctx, 'insights_refresh_mark', input as Record<string, unknown>);
  if (refused !== undefined) return refused;
  const value: RefreshState = { lastRunAt: ctx.clock.now(), seenThrough: newestEntry(ctx).at };
  const r = prefsSet(ctx, { key: STATE, value, ...(input.forPerson !== undefined ? { forPerson: input.forPerson } : {}) });
  if (!r.ok) return r;
  return ok({ lastRunAt: value.lastRunAt, seenThrough: value.seenThrough ?? null });
}
