/**
 * THE ONE DOOR (G24 US-G24.46, slice K6b; rulings R17, R29, R33).
 *
 * Every event poster of the engine posts through one of three functions here, each the twin of the posting primitive
 * it called before K6b:
 *
 *   | Door function              | Hands over to              | Memo scope                                         |
 *   | `postEvent`                | `postEntry`                | the public one `postEntry` picks (`post_entry`, or `reverse_entry` by source) |
 *   | `postEventInternal`        | `postEntryInternal`        | `scope: InternalPostScope`, a typed parameter       |
 *   | `postEventInternalChecked` | `postEntryInternalChecked` | the same, with the read-back                        |
 *
 * In K6b every line is EXPLICIT: the account the poster chose, exactly a `postEntry` line of today. The door is a pure
 * pass-through: it hands the very input it received, under the very scope, to the very primitive the poster called
 * before; it writes nothing of its own, reads no account and reads no role, so no book can post differently (proven by
 * the golden journal and the golden key list, US-G24.39). Rules on role lines arrive with K9a; the door is the one place
 * they will act.
 *
 * `event` names an entry of `POSTING_EVENTS`, always as a string literal at the call; the caller census
 * (`test/ledger/posting-door.test.mjs`) reds an event whose declarations do not exist.
 *
 * No event poster passes `MANUAL_DOOR` (only the `post_entry` handler and `compose_entry` do), so the door has no
 * fourth function and `postEvent` takes no door argument.
 */
import type { WorkspaceContext } from '../../context.js';
import { ok } from '../../result.js';
import type { Result } from '../../result.js';
import { postEntryInternalChecked } from '../innerPosting.js';
import { postEntry, postEntryInternal } from '../postEntry.js';
import type { InternalPostScope, PostEntryInput, PostEntryOk } from '../postEntry.js';

/** The kind of a line a declared event posts. K6b posts only `explicit` lines (`role` from K9a, `copy` from K9a/K9b). */
export type PostingLineKind = 'explicit' | 'role' | 'copy';

/** One declared posting event: the door twin it uses, the declarations that post it, and what its lines are. */
export interface PostingEventDeclaration {
  /** The door function every call of this event goes through (the twin of the primitive the poster called before). */
  readonly door: 'postEvent' | 'postEventInternal' | 'postEventInternalChecked';
  /** The capability area, for the read (`posting_events_list`). */
  readonly area: string;
  /** `file#declaration` (relative to `src/core/`) of every declaration allowed to post this event. */
  readonly declarations: readonly string[];
  /** The kinds of the lines the event posts. In K6b every event is `explicit` only. */
  readonly lineKinds: readonly PostingLineKind[];
  /** The roles the event declares for a rule to target (none before K9a). */
  readonly roles: readonly string[];
  /** The dedicated events that correct this one (besides a reversal of the entry, which corrects every event). */
  readonly correctedBy: readonly string[];
}

/**
 * THE DECLARED POSTING EVENTS. Reviewed by a non-author on every change: a new key or a new declaration is a new way
 * to post, and the census compares every door call against this table.
 */
export const POSTING_EVENTS = Object.freeze({
  'provision posted': { door: 'postEventInternalChecked', area: 'accrual', declarations: ['accruals/provision.ts#provisionPost'], lineKinds: ['explicit'], roles: [], correctedBy: ['provision released'] },
  'provision released': { door: 'postEvent', area: 'accrual', declarations: ['accruals/provision.ts#releaseLocked'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'accrual posted': { door: 'postEventInternalChecked', area: 'accrual', declarations: ['accruals/accrual.ts#postPairWithin'], lineKinds: ['explicit'], roles: [], correctedBy: ['accrual reversed'] },
  'accrual reversed': { door: 'postEventInternalChecked', area: 'accrual', declarations: ['accruals/accrual.ts#reversePairWithin'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'vat settlement posted': { door: 'postEventInternalChecked', area: 'vat', declarations: ['accruals/vatSettlement.ts#settleLocked'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'cash transferred': { door: 'postEvent', area: 'cash', declarations: ['cash/admin/transfer.ts#transferCash'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'cash entry booked': { door: 'postEventInternalChecked', area: 'cash', declarations: ['cash/book/entries.ts#writePlannedEntry'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'cash count difference booked': { door: 'postEvent', area: 'cash', declarations: ['cash/count/count.ts#writeCashCount'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'container deposit kept': { door: 'postEventInternalChecked', area: 'sales', declarations: ['sales/containers.ts#keepContainers'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'voucher sold': { door: 'postEventInternalChecked', area: 'cash', declarations: ['cash/takings/vouchers.ts#sellVoucher'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'cash takings posted': { door: 'postEventInternalChecked', area: 'cash', declarations: ['cash/takings/takings.ts#postCashTakings'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'pos sale posted': { door: 'postEvent', area: 'cash', declarations: ['cash/pos/sale.ts#posSalePost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'pos refund posted': { door: 'postEvent', area: 'cash', declarations: ['cash/pos/sale.ts#posRefundPost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'invoice issued': { door: 'postEvent', area: 'sales', declarations: ['sales/invoice.ts#buildInvoicePosting'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'credit note issued': { door: 'postEvent', area: 'sales', declarations: ['sales/creditNote.ts#postCreditMirror'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'expense claim approved': { door: 'postEvent', area: 'hr', declarations: ['hr/claims.ts#approveClaim'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'expense claim settled to owner': { door: 'postEvent', area: 'hr', declarations: ['hr/claims.ts#settleToOwnerAccount'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'expense debt paid in': { door: 'postEvent', area: 'hr', declarations: ['hr/personDebts.ts#settleDebt'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'settlement event imported': { door: 'postEventInternalChecked', area: 'settlement', declarations: ['settlement/importSettlement.ts#performImport'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'payout plan side posted': { door: 'postEvent', area: 'settlement', declarations: ['settlement/payoutBreakdown.ts#postPlanSideEntries'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'settlement payout booked': { door: 'postEvent', area: 'settlement', declarations: ['settlement/payoutBreakdown.ts#bookSettlementPayout'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset private share posted': { door: 'postEvent', area: 'assets', declarations: ['assets/privateShare.ts#assetPrivateSharePost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset disposed': { door: 'postEvent', area: 'assets', declarations: ['assets/disposal.ts#assetDispose'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset acquired': { door: 'postEvent', area: 'assets', declarations: ['assets/acquisition.ts#verb'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset expensed below threshold': { door: 'postEvent', area: 'assets', declarations: ['assets/acquisition.ts#expenseBelowThreshold'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset extra depreciation posted': { door: 'postEvent', area: 'assets', declarations: ['assets/corrections.ts#assetExtraDepreciation'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset cost reduced': { door: 'postEvent', area: 'assets', declarations: ['assets/costReduction.ts#book'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset depreciation corrected after refund': { door: 'postEvent', area: 'assets', declarations: ['assets/costReduction.ts#book'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset split': { door: 'postEvent', area: 'assets', declarations: ['assets/corrections.ts#assetSplit'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset opening balance posted': { door: 'postEvent', area: 'assets', declarations: ['assets/ledger.ts#assetOpeningBalance'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'asset depreciation run posted': { door: 'postEventInternalChecked', area: 'assets', declarations: ['assets/depreciationRun.ts#assetDepreciationRunPost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'payroll settlement posted': { door: 'postEventInternalChecked', area: 'payroll', declarations: ['payroll/settlement.ts#payrollSettlementPost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'wage journal posted': { door: 'postEventInternalChecked', area: 'payroll', declarations: ['payroll/handoff.ts#wageJournalPost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'net pay run posted': { door: 'postEventInternalChecked', area: 'payroll', declarations: ['payroll/payout.ts#netPayRun', 'payroll/payout.ts#resendRun'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'net claim run posted': { door: 'postEventInternalChecked', area: 'payroll', declarations: ['payroll/payout.ts#claimOnlyRun'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'net claim settled': { door: 'postEventInternalChecked', area: 'payroll', declarations: ['payroll/netClaims.ts#payrollClaimSettle'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'payroll advance posted': { door: 'postEventInternalChecked', area: 'payroll', declarations: ['payroll/payout.ts#payrollAdvancePost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'fx revaluation posted': { door: 'postEventInternalChecked', area: 'fx', declarations: ['fx/revaluation.ts#revalueLocked'], lineKinds: ['explicit'], roles: [], correctedBy: ['fx revaluation reversed'] },
  'fx revaluation reversed': { door: 'postEventInternalChecked', area: 'fx', declarations: ['fx/revaluation.ts#reverseLocked'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'landed cost allocated': { door: 'postEventInternalChecked', area: 'purchase', declarations: ['procurement/landed_cost.ts#landedCostAllocateConfirm'], lineKinds: ['explicit'], roles: [], correctedBy: ['landed cost reversed'] },
  'landed cost reversed': { door: 'postEventInternalChecked', area: 'purchase', declarations: ['procurement/landed_cost.ts#reverseAllocatedInner'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'inventory valuation posted': { door: 'postEventInternalChecked', area: 'inventory', declarations: ['inventory/reconciliation.ts#inventoryValuationPost'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'inventory valuation opening posted': { door: 'postEventInternalChecked', area: 'inventory', declarations: ['inventory/reconciliation.ts#inventoryValuationOpening'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'bill retention released': { door: 'postEvent', area: 'purchase', declarations: ['purchase/billRetention.ts#releaseBillRetention'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'vendor credit posted': { door: 'postEvent', area: 'purchase', declarations: ['purchase/vendorCredit.ts#postVendorCredit'], lineKinds: ['explicit'], roles: [], correctedBy: ['vendor credit refunded'] },
  'vendor credit applied': { door: 'postEvent', area: 'purchase', declarations: ['purchase/vendorCredit.ts#applyVendorCredit'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'vendor credit refunded': { door: 'postEvent', area: 'purchase', declarations: ['purchase/vendorCredit.ts#refundVendorCredit'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'supplier prepayment paid': { door: 'postEvent', area: 'purchase', declarations: ['purchase/supplierPrepayment.ts#createSupplierPrepayment'], lineKinds: ['explicit'], roles: [], correctedBy: ['supplier prepayment applied', 'supplier prepayment refunded', 'supplier prepayment written off'] },
  'supplier prepayment applied': { door: 'postEvent', area: 'purchase', declarations: ['purchase/prepaymentSetOff.ts#bookSetOff'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'supplier prepayment refunded': { door: 'postEvent', area: 'purchase', declarations: ['purchase/supplierPrepayment.ts#refundSupplierPrepayment'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'supplier prepayment written off': { door: 'postEvent', area: 'purchase', declarations: ['purchase/supplierPrepayment.ts#writeOffSupplierPrepayment'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'supplier prepayment difference booked': { door: 'postEvent', area: 'purchase', declarations: ['purchase/prepaymentPosting.ts#bookDifference'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'vendor bill corrected': { door: 'postEvent', area: 'purchase', declarations: ['purchase/billCorrections.ts#postCorrection'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'vendor bill posted': { door: 'postEvent', area: 'purchase', declarations: ['purchase/vendorBill.ts#postBillRow'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'migrated vendor bill written off': { door: 'postEvent', area: 'purchase', declarations: ['purchase/vendorBill.ts#writeOffMigratedVendorBill'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'dunning fee charged': { door: 'postEventInternalChecked', area: 'sales', declarations: ['dunning/run.ts#issueUnit'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'dunning fee recovered': { door: 'postEventInternalChecked', area: 'sales', declarations: ['dunning/run.ts#recoverSkippedFee'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
  'payment received': { door: 'postEvent', area: 'payments', declarations: ['payments/payment.ts#recordPayment', 'payments/payment.ts#postCorrectionAlone'], lineKinds: ['explicit'], roles: [], correctedBy: [] },
} as const satisfies Record<string, PostingEventDeclaration>);

/** An event name the door accepts. */
export type PostingEvent = keyof typeof POSTING_EVENTS;

type DoorPrimitive = 'postEntry' | 'postEntryInternal' | 'postEntryInternalChecked';
type DoorObserver = (seen: {
  primitive: DoorPrimitive;
  event: PostingEvent;
  input: PostEntryInput;
  scope: InternalPostScope | null;
  /** The context and the primitive's answer, after the call, so a test can read back what was posted (critic K6B-L4). */
  ctx: WorkspaceContext;
  result: Result<PostEntryOk>;
}) => void;

let observer: DoorObserver | null = null;

/**
 * Test seam ONLY (the `resetEgressMonitorForTests` pattern): receive the primitive's name, the event, the input and the
 * scope at the one hand-over, with the context and the primitive's answer once it returned, so the pass-through test can
 * assert they are what the poster passed AND that the entry posted is that input (critic K6B-L4: an observation before
 * the call alone missed a hand-over that changed the input after it). Production code never calls it; a test asserts
 * that no file of `src/` does. Pass `null` to stop observing.
 */
export function observePostingDoorForTests(next: DoorObserver | null): void {
  observer = next;
}

/** The one module-internal hand-over. Nothing else in this file calls a primitive. */
function handOver(primitive: DoorPrimitive, event: PostingEvent, ctx: WorkspaceContext, input: PostEntryInput, scope: InternalPostScope | null): Result<PostEntryOk> {
  const result =
    primitive === 'postEntry'
      ? postEntry(ctx, input)
      : primitive === 'postEntryInternal'
        ? postEntryInternal(ctx, input, scope as InternalPostScope)
        : postEntryInternalChecked(ctx, input, scope as InternalPostScope);
  if (observer !== null) observer({ primitive, event, input, scope, ctx, result });
  return result;
}

/** The twin of `postEntry`: the public memo scope `postEntry` picks today. */
export function postEvent(ctx: WorkspaceContext, event: PostingEvent, input: PostEntryInput): Result<PostEntryOk> {
  return handOver('postEntry', event, ctx, input, null);
}

/** The twin of `postEntryInternal`: the engine-internal scope stays a typed parameter, never a field of the input. */
export function postEventInternal(ctx: WorkspaceContext, event: PostingEvent, input: PostEntryInput, scope: InternalPostScope): Result<PostEntryOk> {
  return handOver('postEntryInternal', event, ctx, input, scope);
}

/** The twin of `postEntryInternalChecked`: the internal scope, and the posted entry read back as the caller's own. */
export function postEventInternalChecked(ctx: WorkspaceContext, event: PostingEvent, input: PostEntryInput, scope: InternalPostScope): Result<PostEntryOk> {
  return handOver('postEntryInternalChecked', event, ctx, input, scope);
}

/**
 * `posting_events_list` (read): every declared event, in table order, with the door it goes through, its area, the
 * kind of each of its lines, the roles and amounts it declares (none before K9a) and its correcting events. Generated
 * from `POSTING_EVENTS`, so it cannot drift from what the door accepts. Reads no row and writes nothing: the table is
 * code, the same for every workspace.
 */
export function postingEventsList(_ctx: WorkspaceContext): Result {
  const events = Object.entries(POSTING_EVENTS).map(([event, d]: [string, PostingEventDeclaration]) => ({
    event,
    door: d.door,
    area: d.area,
    lineKinds: [...d.lineKinds],
    roles: [...d.roles],
    amounts: [] as string[],
    correctedBy: [...d.correctedBy],
  }));
  return ok({ events, total: events.length });
}
