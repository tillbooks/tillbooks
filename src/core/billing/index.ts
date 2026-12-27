/**
 * B02, time -> billing: the barrel. The engine is `timeBilling.ts`; B02's own tables and columns are in
 * `schema.ts` (D239). Importing this barrel registers B02's hook into A10's draft-line seam
 * (`sales/draftLineHooks.ts`), so a cancelled or rewritten draft gives its hours back in A10's transaction.
 */

import { registerDraftLineHook } from '../sales/draftLineHooks.js';
import { registerCloseGuard, registerCloseNotice } from '../projects/index.js';
import { err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { openRebillItems, registerRebillSource } from './rebill.js';
import { goodsCameBack, stockGoodsSource } from './stockGoods.js';
import { cancelledHours, captureDraftHours, creditNoteIssuedHours, draftHoursGuard, duplicateHoursWarnings, invoiceIssuedPastCeiling, lineCarriesHours, rebilledSinceCredit, releaseDraftHours, repointDraftHours, unbilledOnClose } from './timeBilling.js';

registerDraftLineHook({
  name: 'b02-hours',
  guard: draftHoursGuard,
  capture: captureDraftHours,
  afterRewrite: repointDraftHours,
  carries: lineCarriesHours,
  beforeDelete: releaseDraftHours,
  onDuplicate: duplicateHoursWarnings,
  onIssued: creditNoteIssuedHours,
  beforeIssue: goodsCameBack,
  beforeCancel: rebilledSinceCredit,
  onCancelled: cancelledHours,
  onInvoiceIssued: invoiceIssuedPastCeiling,
});

// US-B02.36: goods taken from the store for a project.
registerRebillSource(stockGoodsSource);

// D239 pj-exp-close: under `billing.expense_close_guard = on` a project with open billable expenses does not close.
registerCloseGuard((ctx, project) => {
  if (getSetting<string>(ctx, 'billing.expense_close_guard') !== 'on') return undefined;
  const open = openRebillItems(ctx, { projectId: project.id });
  return open.length > 0 ? err('project_has_unbilled_expenses', { projectId: project.id, openExpenses: open.length }) : undefined;
});

// Approved hours are no reason to refuse a closing (B01's guard asks for open and submitted ones), but the answer names them.
registerCloseNotice('stillToBill', (ctx, project) => unbilledOnClose(ctx, project.id));

export {
  unbilledPreview,
  generateInvoice,
  releaseLines,
  releaseCreditedTime,
  generateFixedFee,
  generateMilestoneFee,
  entryBillingTrail,
  wipReport,
  ceilingStatus,
  PROJECT_CEILING_MODES,
  eligibleEntries,
  releaseEntriesOnLines,
  BILLING_GROUP_BY,
} from './timeBilling.js';
export type {
  BillingGroupBy,
  UnbilledPreviewInput,
  GenerateInvoiceInput,
  ReleaseLinesInput,
  ReleaseCreditedInput,
  FixedFeeInput,
  MilestoneFeeInput,
  WipReportInput,
} from './timeBilling.js';
export { BILLING_SCHEMA_SQL, BILLING_ADDITIVE_COLUMNS } from './schema.js';
export { registerRebillSource, unregisterRebillSource, openRebillItems, rebillPriceOf } from './rebill.js';
export type { RebillItem, RebillSource, RebillFilter } from './rebill.js';
export { linkCheck, LINK_FINDING_KINDS } from './linkCheck.js';
export type { LinkCheckInput, LinkFinding, LinkFindingKind } from './linkCheck.js';
