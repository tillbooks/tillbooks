/**
 * B01, time tracking: the barrel `src/api/` imports from.
 *
 * Importing this barrel also registers B01's rows in B00's close-guard and cost-source seams
 * (`./seams.js`, side-effecting at load, the `tick.ts` tick-source shape).
 */

import './seams.js';

export {
  timeStart,
  timeStop,
  timeLog,
  timeUpdate,
  timeDelete,
  timeSubmit,
  timeApprove,
  timeLock,
  timeReject,
  timeReopen,
  timeList,
  logEntryCore,
  readTimeEntry,
  mapTimeEntry,
  entryValueMinor,
} from './time.js';
export type { TimeEntryRow, TimeStartInput, TimeStopInput, TimeLogInput, TimeEntryPatch, TimeListFilter, TimePeriodInput, TimeApproveInput, TimeReturnInput } from './time.js';
// D239: the policy the picks added. `billedMinutesOf` is B02's contract: the value of an entry everywhere is
// `entryValueMinor(billedMinutesOf(ctx, row), rate_minor)`, the split then the rounding, once per entry.
export { billedMinutesOf, roundMinutes, parseDuration, periodDays, isoWeekOf, startedInDays, overlapPairs } from './policy.js';
export type { RoundingStep, RoundingMode, OverlapPair } from './policy.js';
export { timeHistory, recordTimeEvent } from './history.js';
export { timeImportPreview, timeImportCommit, timeExport } from './io.js';
export { TIME_ADDITIVE_COLUMNS } from './schema.js';
export {
  rateCardUpsert,
  rateCardEnd,
  rateCardList,
  resolveRate,
  timeResolveRate,
  mapRateCard,
  ratePrecedence,
  projectRateBasis,
  timeProjectRateBasisSet,
  RATE_BASES,
} from './rates.js';
export type { RateCardRow, RateCardUpsertInput, ResolveRateInput, ResolvedRate } from './rates.js';
export {
  TIME_STATUSES,
  TIME_TRANSITIONS,
  EDITABLE_TIME_STATUSES,
  RATE_CARD_SCOPES,
  RATE_CARD_UNITS,
  isTimeStatus,
  isLegalTimeTransition,
  isRateCardScope,
} from './enums.js';
export type { TimeStatus, RateCardScope, RateCardUnit } from './enums.js';
export { TIME_SCHEMA_SQL } from './schema.js';
