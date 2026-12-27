/**
 * A12, recurring invoices (Serienrechnungen): the barrel `src/api/` imports from.
 */

export {
  createRecurringSchedule,
  updateRecurringSchedule,
  pauseRecurringSchedule,
  resumeRecurringSchedule,
  endRecurringSchedule,
  listRecurringSchedules,
  getRecurringSchedule,
  runDueRecurring,
  skipRecurringPeriod,
  previewRecurringInvoice,
  duplicateRecurringSchedule,
  deleteRecurringSchedule,
  billedPeriodEnd,
  endedUnbilledPeriods,
  periodsLeftForVat,
  seriesReaching,
  billingTimingOf,
} from './recurring.js';
export type {
  CreateRecurringScheduleInput,
  UpdateRecurringSchedulePatch,
  RecurringLineInput,
  UpdateRecurringScheduleInput,
  PendingChange,
  Indexation,
} from './recurring.js';
export {
  RECURRING_INTERVALS,
  RECURRING_STATUSES,
  RUN_OUTCOMES,
  SETTLED_OUTCOMES,
  CATCH_UP_CAP,
  isRecurringInterval,
  BILLING_TIMINGS,
  MONTHLY_RULES,
  RESUME_MISSED_VALUES,
  INDEXATION_KINDS,
} from './enums.js';
export type { RecurringInterval, RecurringStatus, RunOutcome } from './enums.js';
export { RECURRING_SCHEMA_SQL, RECURRING_ADDITIVE_COLUMNS } from './schema.js';
export {
  occurrenceAt,
  firstOccurrenceOnOrAfter,
  nextOccurrenceAfter,
  addDays,
  dayOf,
  isIsoDate,
  MAX_OCCURRENCE_STEPS,
  addMonths,
} from './dates.js';
export { recurringYearEndAccruals } from './yearEnd.js';
export type { YearEndAccrualProposal, YearEndAccrualsOk } from './yearEnd.js';
export { recurringSummary } from './summary.js';
export type { RecurringSummaryOk } from './summary.js';
