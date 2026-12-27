/**
 * turnover-2 (the owner's yes of 22.12.2026): the verbs of the Umsatz board, defined here and spread into `ACTIONS` as one
 * line (the `insightsActions` precedent). Three reads and eight writes; the bookings behind a value are
 * `turnover_entries` (`settlement-actions.ts`), which takes a chart beside a figure.
 *
 * Every figure is the books' (`read_books`, asserted in the engine). A write changes one thing, the person's arrangement
 * of the page in this book (`turnover.board`), through the preference registry: it posts nothing, is absolute, and settles
 * on a replay, so it carries no idempotency key.
 *
 * The helpers arrive as a parameter, so the module graph stays acyclic: `registry.ts` imports this file.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import {
  TURNOVER_COMPARE,
  TURNOVER_GROUPINGS,
  TURNOVER_MEASURES,
  TURNOVER_PERIODS,
  TURNOVER_ROWS_MAX,
  TURNOVER_SPLITS,
  TURNOVER_TYPES,
  turnoverAsk,
  turnoverBoardArrange,
  turnoverBoardGet,
  turnoverBoardReset,
  turnoverBoardRestore,
  turnoverChartAdd,
  turnoverChartData,
  turnoverChartRemove,
  turnoverChartUpdate,
  turnoverMarksClear,
  turnoverStartSet,
} from '../core/settlement/index.js';

export interface TurnoverActionHelpers {
  ctxAction(name: string, kind: ActionKind, summary: string, inputSchema: JsonSchema, call: (ctx: WorkspaceContext, input: ActionInput) => Result): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
}

const as = <T>(input: ActionInput): T => input as unknown as T;

const OBJ = { type: 'object' } as const;
const ARR = { type: 'array' } as const;
const BOOL = { type: 'boolean' } as const;

const CHART = `A chart is { measure (${TURNOVER_MEASURES.join(' | ')}), also (up to two more measures of the same unit, drawn beside it), groupBy (${TURNOVER_GROUPINGS.join(' | ')}; none is one figure), split (${TURNOVER_SPLITS.join(' | ')}: a month or quarter in parts), only ({ source, account, customer }: lists of keys to keep), period (${TURNOVER_PERIODS.join(' | ')}; page, the default, is the period the page stands on; custom takes from and to), compare (${TURNOVER_COMPARE.join(' | ')}; whole months step back by whole months), type (${TURNOVER_TYPES.join(' | ')}), title (without one it is named by what it shows), lead (the total large beside the chart), top (rows named, 0 to ${TURNOVER_ROWS_MAX}, 0 is all), palette, w (1 to 12 columns: 3, 6, 9, 12 are Viertel, Halb, Drei Viertel, Ganz), h (1 to 3 rows) }. output_vat, fee_input_vat, to_book and settlements take a place and a size only. A field that does not fit is invalid_chart and names what does.`;

const WHO = 'Yours, or as an agent the person forPerson names (agent.may_set_person_prefs on). An agent writes the board only through these verbs, and each of its changes stays marked until the person has seen it. Payers are hidden from an agent unless settlement.agent_sees_email is shown: a title a person wrote and a payer in a filter are left out (hidden names which), the figures stay the same.';

/** The verbs, in append order. */
export function turnoverActions(h: TurnoverActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  const chartRef = { chartId: STR, chart: OBJ, from: STR, to: STR, forPerson: STR };
  return [
    ctxAction(
      'turnover_board_get',
      'read',
      `Die Umsatz-Ansicht einer Person (the board of the Umsatz page in this book): charts in order, names (what each is called without a title of its own), starter (true while nothing was changed), start (the board everyone without an arrangement of their own begins with: current is till, the board TILL drafts, or the id of one the company set; choices are those to go back to), marks (charts an agent added or changed that the person has not seen), proposals ({ name, chart }, ready for turnover_chart_add), measures (each with label, unit, groupings, and fixed where only place and size can change), periods, compares, grid. Read the figures with turnover_chart_data. Writes nothing. ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => turnoverBoardGet(ctx, as(input)),
    ),
    ctxAction(
      'turnover_chart_data',
      'read',
      `Die Zahlen einer Umsatz-Grafik: the figures of a chart on the board (chartId) or of one not stored (chart), from posted entries, by the same rules as turnover_summary. from and to are the page's period (without them the one settlement.review_period opens). The answer: name, unit (money in Rappen, or count), currency, period, compare { mode, from, to } or null, total, previousTotal, categories [{ key, label { en, de-CH }, from, to, partial while it still runs, previous (the period of the comparison beside it), count on the rest row }], series [{ key, label, measure, role (in | previous), values in the order of categories, total; for average also basis { minor, count } }], trend (the last twelve months of a figure two rows high), filters (what only keeps, with labels), notes when a figure leaves out something a reader could think is in it (nothing_booked: a key of the filter without a booking in the period; nothing_together: the filters share no booking; also_called: the feed gives the payer's name under another key too, listed in others for who may see payers; clearing_shared: the source shares its clearing account, so no payout is known to be its own; clearing_moved: payouts left an account that was no clearing account on their day, accounts [{ number, amountMinor, elsewhere: true when only the period before or a month of the line lacks it }], confirm: the sources whose days nobody has told, settlement_clearing_question proposes them): say them with the figure; types, groupings and also (what this chart can become), and with choices: true everything only could keep. Every value opens in turnover_entries with the same chart, period, key and series; its bookings add up to it to the Rappen. to_book and settlements answer source: they are read with settlement_review. Writes nothing. ${CHART}`,
      ctxSchema({ ...chartRef, choices: BOOL }),
      (ctx, input) => turnoverChartData(ctx, as(input)),
    ),
    ctxAction(
      'turnover_ask',
      'read',
      'Einen Satz lesen (the agent button of a chart, without an agent): TILL reads the words it knows in question, German or English (Umsatz, Verkäufe aus Abrechnungen, Auszahlungen; pro Monat, nach Quelle, nach Konto, nach Kunde; aufgeteilt nach Quelle; als Linie, als Kreis, als Liste; mit Vorjahr, mit Vorperiode; letzte 12 Monate; breiter), into a chart, or with chartId into a change of that chart (changes, previous). Nothing is stored: send changes to turnover_chart_update or the chart to turnover_chart_add. A sentence without a known word is not_understood with examples. Writes nothing.',
      ctxSchema({ question: STR, chartId: STR, forPerson: STR }, ['question']),
      (ctx, input) => turnoverAsk(ctx, as(input)),
    ),
    ctxAction(
      'turnover_chart_add',
      'write:reversible:ui-state',
      `Eine Grafik auf die Umsatz-Ansicht: adds chart at position (default 0, the top) and stores the board. Without an id it takes the next free one, and the very same chart already there is not added twice (added: false). The way back is turnover_chart_remove. Answers chart, position, charts, marks and, for a person, previousCharts (for turnover_board_restore). ${CHART} ${WHO}`,
      ctxSchema({ chart: OBJ, position: INT, forPerson: STR }, ['chart']),
      (ctx, input) => turnoverChartAdd(ctx, as(input)),
    ),
    ctxAction(
      'turnover_chart_update',
      'write:reversible:ui-state',
      `Eine Umsatz-Grafik ändern: sets the given fields of chartId (null clears title, also or only) and stores the board. What no longer fits after the change is put right (a chart that becomes a ring drops its comparison). Answers chart and previous: sending the changed fields of previous back undoes it. An agent cannot change a title or a customer filter that is hidden from it (pref_not_yours, hidden_from_you). ${WHO}`,
      ctxSchema({ chartId: STR, changes: OBJ, forPerson: STR }, ['chartId', 'changes']),
      (ctx, input) => turnoverChartUpdate(ctx, as(input)),
    ),
    ctxAction(
      'turnover_chart_remove',
      'write:reversible:ui-state',
      `Eine Grafik von der Umsatz-Ansicht nehmen: answers the chart and its position, so turnover_chart_add puts it back. One already gone removes nothing (removed: false); the last one stays (board_would_be_empty). An agent takes away only its own chart the person has not seen yet (pref_not_yours, only_the_person_removes). ${WHO}`,
      ctxSchema({ chartId: STR, forPerson: STR }, ['chartId']),
      (ctx, input) => turnoverChartRemove(ctx, as(input)),
    ),
    ctxAction(
      'turnover_board_arrange',
      'write:reversible:ui-state',
      `Die Umsatz-Ansicht anordnen: order is every chart id once in the new order (invalid_order names them), sizes is [{ chartId, w (1 to 12), h (1 to 3) }]; one store for both. ${WHO}`,
      ctxSchema({ order: ARR, sizes: ARR, forPerson: STR }),
      (ctx, input) => turnoverBoardArrange(ctx, as(input)),
    ),
    ctxAction(
      'turnover_board_reset',
      'write:reversible:ui-state',
      `Zurück auf Standard: the Umsatz-Ansicht everyone starts with again (the company's, turnover_start_set, or the drafted one). Answers previousCharts, which turnover_board_restore puts back. The person's act: an agent is pref_not_yours (only_the_person_resets). ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => turnoverBoardReset(ctx, as(input)),
    ),
    ctxAction(
      'turnover_board_restore',
      'write:reversible:ui-state',
      `Rückgängig auf der Umsatz-Ansicht: puts an earlier board back whole (charts: the previousCharts of any answer). The person's act: an agent is pref_not_yours (only_the_person_restores) and undoes its own change with turnover_chart_update or turnover_chart_remove. ${WHO}`,
      ctxSchema({ charts: ARR, forPerson: STR }, ['charts']),
      (ctx, input) => turnoverBoardRestore(ctx, as(input)),
    ),
    ctxAction(
      'turnover_marks_clear',
      'write:reversible:ui-state',
      `Gesehen: takes the marks off the charts an agent added or changed on the Umsatz-Ansicht. Only the person has seen them: an agent is pref_not_yours (only_the_person_has_seen). ${WHO}`,
      ctxSchema({ forPerson: STR }),
      (ctx, input) => turnoverMarksClear(ctx, as(input)),
    ),
    ctxAction(
      'turnover_start_set',
      'write:reversible:human-only',
      'Die Umsatz-Ansicht, mit der alle beginnen: what the Umsatz page shows everybody who has not arranged their own. from is mine (your board as it stands now, taken once: later changes of yours do not follow), till (the board TILL drafts) or the id of an earlier start (start.choices). A person\'s own arrangement stays on top, and Zurück auf Standard goes here. Needs manage_settings, and a person: an agent is human_only (only_a_person_sets_the_start) and arranges the board of the person it names instead. Answers changed, previous (as from it undoes this) and start. Every change is kept with who and when.',
      ctxSchema({ from: STR }, ['from']),
      (ctx, input) => turnoverStartSet(ctx, as(input)),
    ),
  ];
}
