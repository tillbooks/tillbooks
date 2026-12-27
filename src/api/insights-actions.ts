/**
 * D303 Insights: the verb surface, defined here and spread into `ACTIONS` as ONE line (the `prefsActions` /
 * `dashboardActions` precedent), so several agents appending to the append-only registry at once collide over a
 * line rather than a block.
 *
 * Six reads and seven writes. The reads compose the ledger and the source verbs and write nothing (P5); the writes
 * change ONE thing, the person's board in this book (`insights.board`) or the agent's last look
 * (`insights.refresh_state`), through the preference registry, so they post nothing and carry the `prefs_set`
 * class `write:reversible:ui-state`. Every write is absolute and settles on a replay, which is why they are in the
 * conformance key exemption rather than carrying an `idempotencyKey`.
 *
 * RBAC: the board verbs need membership only (the person's own preference, asserted in `prefs.ts`); the data
 * verbs assert the chart's measure gates in the engine (`chartRequires`), the `dashboard_overview` posture. So the
 * boundary declarations are `ungated('asserted_in_engine', ...)`.
 *
 * As with every sibling module, the helpers arrive as a parameter rather than an import, so the module graph stays
 * acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  DRILL_LIMIT_MAX,
  INSIGHT_COMPARES,
  INSIGHT_GROUPINGS,
  INSIGHT_MEASURES,
  INSIGHT_PALETTES,
  INSIGHT_PERIODS,
  INSIGHT_TYPES,
  MAX_CHARTS,
  insightsAsk,
  insightsBoardArrange,
  insightsBoardGet,
  insightsBoardReset,
  insightsChartAdd,
  insightsChartData,
  insightsChartRemove,
  insightsChartUpdate,
  insightsDrill,
  insightsMarksClear,
  insightsRefreshMark,
  insightsRefreshStatus,
  insightsSuggestions,
} from '../core/insights/index.js';
import type { ActionKind } from './actionKind.js';

export interface InsightsActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const OBJ = { type: 'object' } as const;
const ARR = { type: 'array' } as const;

const SPEC = `A chart is { id?, title?, measure (${INSIGHT_MEASURES.join(' | ')}), groupBy (${INSIGHT_GROUPINGS.join(' | ')}; each measure allows its own, see insights_suggestions.measures), split ('none' | 'section': a time series stacked by Erfolgsrechnung position, expense only), period (${INSIGHT_PERIODS.join(' | ')}; custom with from and to), compare (${INSIGHT_COMPARES.join(' | ')}), cumulative (money over time), type (${INSIGHT_TYPES.join(' | ')}), palette (${INSIGHT_PALETTES.join(' | ')}; geldfluss: money in blue, money out ochre), w (1 to 12 grid columns: 3 S, 6 M, 9 L, 12 Voll), h (1 to 3 rows), top (1 to 12 accounts or customers before «Übrige»), target and warn (Rappen, or basis points for a ratio) }. Missing fields take the measure's defaults; an unknown field or value is invalid_chart naming the field and what is allowed.`;

const WHO = 'Yours, or as an agent the person forPerson names (the prefs_set rule: agent.may_set_person_prefs on). The board is written only through these verbs: prefs_set and prefs_reset refuse an agent the insights.board key, so every change of the agent stays marked until seen.';

/** The D303 verbs, in append order. */
export function insightsActions(h: InsightsActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  return [
    ctxAction(
      'insights_board_get',
      'read',
      `Insights (D303): a person's board of charts in this book, in order, each a chart spec, plus starter (true while nothing was changed: the drafted starter board of fourteen charts less those the role may not read), marks (how many charts the agent added or changed that the person has not seen: the counter in the head), the person's Insights settings (insights.refresh cadence, insights.data_open, insights.agent_edit, insights.resize, insights.refresh_show, appearance.chart_palette, ...) and the grid (12 columns, 3 rows, at most ${MAX_CHARTS} charts). Pure read. ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => insightsBoardGet(ctx, as(input)),
    ),
    ctxAction(
      'insights_chart_data',
      'read',
      `Die Zahlen einer Grafik (D303): categories (key, label en and de-CH, from/to for a time bucket, partial while it holds today, kind in/out/sum for a waterfall step) and series (key, label, role in/out/net/previous, values: integer Rappen, or basis points for a ratio) for a chart on the board (chartId) or an unsaved one (chart, e.g. a role proposal). Every value is addressable by series and key for insights_drill. A key figure (groupBy none) adds trend (the last 12 months; series trend, key the month) and previous (the previous year when compared; series previous_year, key total). The ledger measures read posted lines in base currency through A08's section map (the same figures as income_statement and balance_sheet); ar_aging reads list_open_items, vat_due A07's vat_return per quarter, liquidity liquidity_forecast per week, bank_balance the A19 Bankkonten. A measure the caller's role may not read is permission_denied. Pure read. ${SPEC}`,
      ctxSchema({ chartId: STR, chart: OBJ, forPerson: STR }),
      (ctx, input) => insightsChartData(ctx, as(input)),
    ),
    ctxAction(
      'insights_drill',
      'read',
      `Die Buchungen hinter einer Grafik oder einem Wert (D303): with key (and series when the chart has several; a key figure's trend month is series trend, its previous year series previous_year key total), the parts behind that one value: a money value is one part whose rows add up to it exactly, in Rappen; a ratio is its numerator and denominator parts, each with its rows. Without key, one entry per category with its parts. Rows are kind line (a posted journal line: entryId, date, ref, description, account, amountMinor signed in the measure's direction), account (a balance), result (the open year's result in equity), carry (a balance carried into the window), open_item (list_open_items), figure (vat_return's tax_due and input_tax) or flow (liquidity_forecast). A part may name source (the tool that drills deeper). limit caps rows per part (default 200, at most ${DRILL_LIMIT_MAX}); truncated says so and totalMinor stays the full figure. An unknown key is unknown_value, an unknown series unknown_series. Pure read.`,
      ctxSchema({ chartId: STR, chart: OBJ, key: STR, series: STR, limit: INT, forPerson: STR }),
      (ctx, input) => insightsDrill(ctx, as(input)),
    ),
    ctxAction(
      'insights_suggestions',
      'read',
      `Vorschläge für Insights (D303): the three drafted questions under the ask field (each with the chart it would draw), the KPIs proposed for a role (role owner | accounting | sales, default the person's insights.role: Inhaber, Buchhaltung, Verkauf), each a complete chart spec ready for insights_chart_add, and the measure catalogue (measure, label, unit, groupings, defaultType). Charts the caller may not read are left out. Pure read. ${WHO}`,
      ctxSchema({ role: STR, forPerson: STR }),
      (ctx, input) => insightsSuggestions(ctx, as(input)),
    ),
    ctxAction(
      'insights_ask',
      'read',
      `Eine Frage lesen (D303, the ask field without an agent): TILL reads the words of question (German or English: a measure such as Umsatz, Aufwand, Personalaufwand, Marge, MWST, Debitoren, Liquidität; a grouping such as pro Monat, pro Quartal, nach Konto, nach Kunde, nach KMU-Gruppe; a type such as Linie, Balken, Kreis; Vorjahr, kumuliert) into a chart spec and says which words it understood. With chartId it reads a change of that chart (the agent button: "pro Quartal, als Linie" changes only those) and answers previous. NOTHING is saved: send the chart to insights_chart_add or the change to insights_chart_update. A sentence it cannot read is not_understood with examples. Pure read. ${WHO}`,
      ctxSchema({ question: STR, chartId: STR, forPerson: STR }, ['question']),
      (ctx, input) => insightsAsk(ctx, as(input)),
    ),
    ctxAction(
      'insights_refresh_status',
      'read',
      `Ist ein Durchgang des Agenten fällig? (D303 point 6): the person's cadence (insights.refresh: on_start, daily, weekly (default), monthly, custom with insights.refresh_days, off), insights.refresh_only_new, insights.refresh_effort (low by default), lastRunAt, newBookings (posted entries since the agent's last look), due and reason (off, no_new_bookings, never_looked, cadence_reached, not_yet), nextDueOn. An agent calls it at the start of its session, looks at the board only when due, redraws with insights_chart_add / insights_chart_update (its charts are marked new or changed until seen) and then calls insights_refresh_mark. There is no background job. Pure read. ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => insightsRefreshStatus(ctx, as(input)),
    ),
    ctxAction(
      'insights_chart_add',
      'write:reversible:ui-state',
      `Eine Grafik aufs Board (D303): adds chart at position (default 0, the top) and saves the board at once (insights.board, per person and book; the starter board is stored with it on the first change). Without an id the chart's id is the hash of its spec, so the same chart added twice is there once (added:false). An agent adding for a person (forPerson) marks it new until seen, whatever mark or origin it sends. Answers the saved chart, position and marks. Undo: insights_chart_remove. A board holds at most ${MAX_CHARTS} charts (board_full). An id already taken by another chart is chart_exists. ${SPEC} ${WHO}`,
      ctxSchema({ chart: OBJ, position: INT, forPerson: STR }, ['chart']),
      (ctx, input) => insightsChartAdd(ctx, as(input)),
    ),
    ctxAction(
      'insights_chart_update',
      'write:reversible:ui-state',
      `Eine Grafik ändern (D303, the agent button and the editor): sets the given fields of chartId (changes: any chart field but id; a new measure re-derives the grouping and type when they no longer fit) and saves at once. Answers the chart and previous, the chart as it was: Rückgängig is insights_chart_update with previous's fields. An agent's change for a person marks the chart changed until seen (a mark or origin it sends is ignored); a person's own change clears its mark. Unknown chartId is chart_not_found. ${WHO}`,
      ctxSchema({ chartId: STR, changes: OBJ, forPerson: STR }, ['chartId', 'changes']),
      (ctx, input) => insightsChartUpdate(ctx, as(input)),
    ),
    ctxAction(
      'insights_chart_remove',
      'write:reversible:ui-state',
      `X auf einer Karte (D303): removes chartId from the board and saves at once. Answers the removed chart and its position, so Rückgängig is insights_chart_add with that chart and position. A chart already gone removes nothing (removed:false). The last chart cannot be removed (board_would_be_empty): insights_board_reset brings the starter board back. X is the person's act: an agent removes only its own chart the person has not seen yet (the way back of its add), any other is pref_not_yours (only_the_person_removes). ${WHO}`,
      ctxSchema({ chartId: STR, forPerson: STR }, ['chartId']),
      (ctx, input) => insightsChartRemove(ctx, as(input)),
    ),
    ctxAction(
      'insights_board_arrange',
      'write:reversible:ui-state',
      `Board anordnen (D303, dragging a card or its corner): order is every chart id once, in the new order (invalid_order names the ids); sizes is [{ chartId, w (1 to 12 columns), h (1 to 3 rows) }]. One save for both. An agent's move or resize marks the charts it moved changed until seen. A larger card shows more of its data, never the same chart scaled: the Studio decides that from w and h. ${WHO}`,
      ctxSchema({ order: ARR, sizes: ARR, forPerson: STR }),
      (ctx, input) => insightsBoardArrange(ctx, as(input)),
    ),
    ctxAction(
      'insights_board_reset',
      'write:reversible:ui-state',
      `Zurück auf Standard (D303): the person's board in this book becomes the drafted starter board again (insights.board back to its default). Answers reset:false when it already was. The person's act alone: an agent is pref_not_yours (only_the_person_resets). ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => insightsBoardReset(ctx, as(input)),
    ),
    ctxAction(
      'insights_marks_clear',
      'write:reversible:ui-state',
      `Gesehen (D303 point 5): clears the new and changed marks of the agent's charts, all of them or chartIds, so the counter in the head goes to zero. Answers how many it cleared and the marks left. Only the person has seen: an agent, a token or a plugin is pref_not_yours (only_the_person_has_seen). ${WHO}`,
      ctxSchema({ chartIds: ARR, forPerson: STR }),
      (ctx, input) => insightsMarksClear(ctx, as(input)),
    ),
    ctxAction(
      'insights_refresh_mark',
      'write:reversible:ui-state',
      `Durchgang erledigt (D303 point 6): the agent has looked at the board; remembers now as lastRunAt and the newest posted booking as seen (insights.refresh_state), so insights_refresh_status counts new bookings from here and dates the next look by the cadence. ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => insightsRefreshMark(ctx, as(input)),
    ),
  ];
}
