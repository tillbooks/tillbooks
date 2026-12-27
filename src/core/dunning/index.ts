/**
 * A15, Mahnwesen: multi-level dunning over A16's open items, the reminder letter with its
 * per-invoice QR payment parts, and the optional booked Mahngebühr.
 */

export {
  getDunningConfig,
  setDunningConfig,
  dunningLevelsOf,
  DEFAULT_DUNNING_LEVELS,
  DUNNING_LEVELS,
  DUNNING_RUN_STATUSES,
  INTEREST_FLOOR_BP,
  DUNNING_REFREEZE_MODES,
  DUNNING_LETTER_DATES,
  validateRefreezeOverride,
} from './config.js';
export type { DunningLevelConfig, DunningRunStatus, SetDunningConfigInput } from './config.js';

export {
  proposeDunningRun,
  discardDunningRun,
  issueDunningRun,
  reverseDunningFee,
  sendDunningRun,
  interestNoteMinor,
  DUNNING_SOURCE,
} from './run.js';
export type { ProposeDunningRunInput, DiscardDunningRunInput, IssueDunningRunInput, DunningFeeReverseInput, SendDunningRunInput } from './run.js';

// D344 part 2 (US-A15.33): one reminder changed, or taken out, while the run is a proposal.
export { editDunningRun, excludeFromDunningRun } from './runEdit.js';
export { DUNNING_NET_CREDITS } from './credit.js';
export type { DunningCreditMark, DunningNetCredits } from './credit.js';

// D254 item 5: a letter sent by post is recorded as sent, with the day it went out.
export { markDunningLetterPosted, postingsOfRun, MARK_DUNNING_LETTER_POSTED } from './posted.js';
export type { MarkDunningLetterPostedInput } from './posted.js';

export { renderDunningPdf, letterTitle } from './pdf.js';
export type { RenderDunningPdfInput } from './pdf.js';

export { listDunningRuns, getDunningRun, DUNNING_RUN_LIST_CEILING } from './reads.js';
export type { ListDunningRunsInput, GetDunningRunInput } from './reads.js';

// THE shared "is this booked fee LIVE" predicate (critic C1/C2, A14's dunning-fee target): A14's
// settlement planner and A16's open-item read model both import this rather than each keeping its
// own definition of a live fee.
export { liveDunningFeeItemsAsOf, readLiveDunningFeeItem, dunningFeeLabel } from './reads.js';
export type { LiveDunningFeeItem } from './reads.js';

export { DUNNING_SCHEMA_SQL } from './schema.js';
