/**
 * C01, leads & deals: the barrel `src/api/` imports from.
 */

export {
  createDeal,
  updateDeal,
  moveDeal,
  markDeal,
  logDealActivity,
  listDeals,
  dealToQuote,
  readDeal,
  weightedMinor,
  revalueDealFromLines,
} from './deals.js';
export type { CreateDealInput, DealPatch, MarkDealInput, LogDealActivityInput, ListDealsFilter, DealInvoker, DealRow } from './deals.js';

export {
  upsertPipeline,
  upsertPipelineStage,
  ensureDefaultPipeline,
  firstOpenStage,
  outcomeStage,
  listStages,
  readPipeline,
  readStage,
} from './pipelines.js';
export type { UpsertPipelineInput, UpsertStageInput, PipelineRow, StageRow } from './pipelines.js';

export { DEAL_STATUSES, isDealStatus, STAGE_OUTCOMES, isStageOutcome } from './enums.js';
export type { DealStatus, StageOutcome } from './enums.js';

export { QUOTE_CREATE_TOOL, buildQuoteInput, quoteIdOf } from './quoteSeam.js';
export type { QuoteSeed } from './quoteSeam.js';

export { DEALS_SCHEMA_SQL, DEALS_ADDITIVE_COLUMNS } from './schema.js';

export { setDealArchived, duplicateDeal, dealHistory, recordDealHistory, lostReasonList, refuseLostReason, chainOf, nextTaskOf, timelineOf, dealsCsv, contactLifecycle } from './dealsW3.js';
export type { DealChain, DealChange, NextTask, DealCsvRow } from './dealsW3.js';

export { deleteDeal, mergeDeals, activityTypes, dealSourceList, ensureLeadInbox, readLeadInbox, isUnweighted } from './dealsW5.js';
export type { ActivityType, DealMoreInput } from './dealsW5.js';
