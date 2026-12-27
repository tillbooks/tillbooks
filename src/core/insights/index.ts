/**
 * D303 Insights: the barrel `src/api/` imports from.
 *
 * A person's board of charts (`board.ts`, saved in `insights.board` on every change), the figures and the rows
 * behind a chart or one value (`data.ts`, a pure read of the ledger and of the source verbs), the starter board,
 * the role proposals and the word reader (`starter.ts`), and the chart spec with its measure registry (`spec.ts`).
 */

export {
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
  insightsSeatRefusal,
  insightsSuggestions,
} from './board.js';
export type { InsightsChartRef, InsightsWho } from './board.js';
export { DRILL_LIMIT_MAX } from './data.js';
export type { Category, DrillPart, DrillRow, Series, TrendPoint } from './data.js';
export {
  GRID_COLUMNS,
  INSIGHT_COMPARES,
  INSIGHT_GROUPINGS,
  INSIGHT_MEASURES,
  INSIGHT_ORIGINS,
  INSIGHT_PALETTES,
  INSIGHT_PERIODS,
  INSIGHT_SPLITS,
  INSIGHT_TYPES,
  MAX_CHARTS,
  MAX_ROWS,
  MEASURE_DEFS,
  TOP_MAX,
  chartRequires,
  defaultTitle,
  measureDef,
  normaliseSpec,
} from './spec.js';
export type { ChartSpec, InsightGrouping, InsightMeasure, InsightPeriod, InsightType, MeasureDef } from './spec.js';
export { ROLE_PROPOSALS, STARTER_CHARTS, readQuestion } from './starter.js';
