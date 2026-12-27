/**
 * A14, payments and matching: the settlement half of the money path.
 *
 * An issued invoice is revenue-in-waiting until the money arrives and is allocated to it. This
 * module records that movement, allocates it across open items with partial, over, Skonto and
 * write-off amounts, posts ONE balanced entry through A02 (P3: no second posting path), and stamps
 * the paid-portion VAT that A07's Ist branch counts in the payment period.
 *
 * FIVE RULES SHAPE EVERY LINE BELOW.
 *
 * 1. **The engine owns all money math.** `previewPayment` and `recordPayment` run the SAME planner,
 *    so the remainder a caller reads before the click is the figure the ledger books after it. This
 *    is the `vat_preview` precedent (A06) applied to settlement: one code path, never two, so a
 *    rounding disagreement between a client and the ledger has nowhere to come from.
 *
 * 2. **The cash invariant and the settlement invariant are DIFFERENT sums**, and conflating them is
 *    a spec defect this module fixes (filed as defect 3 in A14 §4). Only cash moves on the bank:
 *
 *        Σ allocation.amountMinor + onAccountMinor == payment.amountMinor
 *
 *    Skonto and a write-off are not cash. They close the rest of the DOCUMENT:
 *
 *        allocation.amountMinor + skontoMinor + skontoVatMinor + writeOffMinor <= document.openMinor
 *
 *    The spec's Σ formula added the non-cash parts into the cash total, which would have made the
 *    design's own worked example (CHF 1'080.00 against an open 1'081.00, the 1.00 written off)
 *    reject as an `allocation_mismatch`.
 *
 * 3. **Append-only, and derived where a mutation would otherwise be needed.** Allocating a parked
 *    credit later INSERTS rows and updates nothing; reversing a payment flips one status word and
 *    rewrites no allocation. A document's open amount and paid status are recomputed from the
 *    allocations of non-reversed payments, so they cannot drift from the ledger. There is no edit
 *    path on a posted payment anywhere in this file, and the DB triggers in `schema.ts` mean there
 *    is none anywhere else either.
 *
 * 4. **Idempotency keys are SCOPED, never derivable by a caller who should not own them.** A key is
 *    folded together with the payment's own identity before it reaches A02, so no caller can guess
 *    another operation's key and squat its slot with a CHF 0.01 entry. `recordPayment` then reads
 *    the entry it was handed back and refuses unless it is the one it asked for.
 *
 * 5. **Source-agnostic from day one.** D10 builds A14 BEFORE any bank feed, so `payment.source` is
 *    `manual` today and `camt`/`qr` when A20a/A21 land. The money side is an input either way and
 *    the allocation decision is identical, which is what keeps A20/A21 from growing a second
 *    settlement path.
 */

import { clearingScope } from './clearingScope.js';
import { inBatchSettlement, liveRunHoldingBill, liveRunOfBill, LIVE_RUN_HINT } from './batchSettlement.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalId, optionalDate } from '../ledger/inputGuards.js';
import { carryCostCentre, carryTaxCode, markDifferenceLine, markDocumentCode, previewPostingLines } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { reverseOwnedEntry, claimHolderOf, VENDOR_BILL_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { computeLineTax } from '../vat/applyVat.js';
import { keepMigratedRate, migratedRateOf } from '../fx/migratedRate.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { answerFits, measureGiveBack, VAT_REPORTED, vatReportedAnswerOf, vatReportedNeeded } from '../vat/measuredBack.js';
import type { VatReportedAnswer } from '../vat/measuredBack.js';
import { resolveFxRate, baseCurrencyOf as fxBaseCurrencyOf } from '../fx/rates.js';
import { convertMinor, parseRate, RATE_ONE } from '../fx/rateMath.js';
import { classifyReference, formatReference, buildQrrReference, buildScorReference } from './reference.js';
import type { ClassifiedReference, ReferenceKind } from './reference.js';
import { resolveDifferenceAccount } from './differenceAccounts.js';
import { resolveRole, resolveBankAccount, resolveFeeAccount, isRejection, vatRoleFor, ROLE_ACCOUNT_NUMBER } from './accounts.js';
import { getSetting } from '../settings/settings.js';
import type { ResolvedAccount, AccountRole } from './accounts.js';
// C00's ONE read-side contact resolver. A14 freezes `counterparty_id` on a posted payment with a DB
// immutability trigger, so a merge can never re-point it: every READ of it resolves the tombstone
// instead, and a NEW payment is refused a tombstone outright rather than minting a reference that
// could then never be corrected.
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { headOfficePaysFor } from '../sales/headOffice.js';
import { reasonText } from './reasonText.js';
import { lineSupplyDate } from '../sales/supplyDate.js';
import { isTakenOver, takenOverClasses } from '../sales/takenOverVat.js';
import type { TakenOverLine } from '../sales/takenOverVat.js';
import { DocumentStatusChanged, moveDocumentStatus } from '../sales/documentStatusWrite.js';
import { targetsStillHold, allocationSettledMinor } from './settlementTargets.js';
import { releasedDaySql, settlesNowSql } from './releasedAllocation.js';
// G00's saved-view seam. A leaf import: the customization module knows nothing about payments.
import { applySavedView } from '../customization/views.js';
// A17's ONE settlement-status rule, imported rather than restated. `purchase/enums.ts` is a pure leaf
// (it imports nothing at all), so this creates no cycle, and importing it is what stops A14 growing a
// second copy of "when is a bill paid" beside A17's.
import { settlementStatusFor, displayStatus, type VendorBillStatus } from '../purchase/enums.js';
import { readVendorBillRow } from '../purchase/reads.js';
import { heldRefusal, holdOfBill, holdReasonAsked, recordHoldOverride, saysNoReason, type BillHold } from '../purchase/billHold.js';
import { billCostCentreKey, effectiveBillCoding, liveSkontoMovesOfPayment } from '../purchase/billCorrections.js';
import type { EffectiveBillCoding } from '../purchase/billCorrections.js';
import { storedLines } from '../purchase/vendorBillLines.js';
import type { VendorBillRow } from '../purchase/reads.js';
import { skontoStepsOfBill } from '../liquidity/terms.js';
import type { SkontoStep } from '../liquidity/terms.js';
import { homePartIndex, shareByKey, spreadTransfers } from '../accounts/costCentreSpread.js';
import type { SpreadPart } from '../accounts/costCentreSpread.js';
import { creditAppliedToBill, creditBaseAppliedToBill, correctedAgainstBill } from '../purchase/vendorCredit.js';
import { prepaymentAppliedToBill, prepaymentBaseAppliedToBill } from '../purchase/prepaymentFacts.js';
import { heldByKeptVat, paymentStillNeeded } from '../purchase/prepaymentHolds.js';
import { markerOf } from '../purchase/prepaymentMarker.js';
// A15's ONE "is this booked fee LIVE" predicate, and its shared display label (critic C1/C2/N6 on
// this file's own `dunning_fee` target). Imported from the file directly, never the `dunning`
// barrel: the barrel re-exports `run.ts`, which imports `../debtors/index.js`, and `openItems.ts`
// imports these same two, so going through the barrel would close a cycle. `reads.ts` itself
// imports nothing from payments or debtors, so this edge is one-way.
import { readLiveDunningFeeItem, dunningFeeLabel } from '../dunning/reads.js';
// E02's ONE reimbursement-reversal seam. A reimbursement is an on-account SUPPLIER settlement that
// clears 2260 through the `payableAccountId` override and carries NO allocation to its claim, so the
// allocation-unwind below never touches it: reversing the payment reopens 2260 but would leave the
// claim reading `reimbursed`. This reverts the claim to `approved` in the SAME tx. Imported as a LEAF
// (never the `hr` barrel): `hr/claims.ts` imports this module, so this edge would close a cycle
// through the barrel; the leaf file imports nothing from payments, so the direct edge is one-way. The
// dunning import two lines up follows the identical rule for the identical reason.
import { revertReimbursedClaimsForPayment, claimsOffsettingAdvancePayment } from '../hr/reimbursementReversal.js';
// D178 E3: the VAT clearing of a received Anzahlung applied to an invoice. A LEAF module (it imports neither
// the payments nor the banking barrel), the same discipline as the two leaf edges above.
import { refundSeenAtRelease } from '../agent/approving.js';
import { dueExtensions, effectiveDueDay } from '../debtors/dueDay.js';
import { refundAnswerForReader, refundOverCredit } from '../debtors/refundCredit.js';
import type { RefundOverCredit, RefundOverCreditMode } from '../debtors/refundCredit.js';
import { clearAnzahlungVatOnAllocation, planAnzahlungVat, liveAnzahlungVatClearingsOfOwnEntry } from '../banking/anzahlungVat.js';
import { autobookAfterPaymentReversed } from '../banking/autobook.js';
// D192: a LEAF of the assets module (it imports nothing from payments or sales), so no cycle.
import { invoiceClearedByDisposal } from '../assets/invoiceClearing.js';
// D249 (D233 P0): the Entgeltskorrektur of a write-off and of its recovery. A leaf of this module.
import { planWriteOff, planRecovery, overrideAccount, overrideAccountIds, remainingInvoiceWeights, remainingNet, splitLargestRemainder, WRITE_OFF_VAT_MODES } from './vatCorrection.js';
import type { CorrectionPiece, WriteOffVatMode } from './vatCorrection.js';
import { planSkontoAccounts } from './skontoAccount.js';
import type { InvoiceClearedWarning } from '../assets/invoiceClearing.js';
import { afterPayment, guardSeenOpen, openAmountChanged, settledAfter } from './seenOpen.js';
import type { SeenOpen } from './seenOpen.js';
import { bookToday, workDayOf } from '../time/day.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { liveAllocation } from './allocationLive.js';
import { earlierLikePayments, readReasonFor, type PaymentCheck, type ReasonFor } from './duplicateCheck.js';
import { releaseRefusal, releaseRefusalSentence } from './releaseRules.js';
import { skontoShareWarning } from './skontoCheck.js';
import type { SkontoShareWarning } from './skontoCheck.js';
import { tieOrderSql } from '../ledger/tieOrder.js';

// --- Fixed §H-ENUM value lists this spec owns ---------------------------------------------------

/** `payment.direction`. A14 §6b fixes it: A16's derivation and A17/A18's flow both key off it. */
export const PAYMENT_DIRECTIONS = ['incoming', 'outgoing'] as const;
export type PaymentDirection = (typeof PAYMENT_DIRECTIONS)[number];

/**
 * `payment.status`. Exactly two words, matching the design's copy table (Gebucht, Storniert).
 *
 * A parked credit is NOT a third status: the payment that carries it is posted, and a status word
 * that said "Guthaben" would hide the settlement that same payment performed. The credit is a
 * derived amount (see `onAccountMinorOf`), surfaced beside the status, never instead of it.
 */
export const PAYMENT_STATUSES = ['posted', 'reversed'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** `payment.source`, as a caller may state it. A43 §2b writes `settlement` too, and only inside its scope (`clearingScope.ts`). */
export const PAYMENT_SOURCES = ['manual', 'camt', 'qr'] as const;

/**
 * The allocation target (Pattern OP3, polymorphic). Three members: `document` and `vendor_bill`
 * since A17, `dunning_fee` since this increment (A14 follow-up recorded against A15 §4 per D59).
 *
 * A `dunning_fee` target names the FEE, a `dunning_item` row, never the invoice it rides: the same
 * invoice can carry a level-1 AND a level-2 booked Mahngebühr, two distinct fees with two distinct
 * `dunning_item` ids, so naming the invoice would leave the engine to guess which one a partial
 * payment meant. It is receivable-side (books to 1100, exactly like a document), so the
 * settlement-side guard below groups it with `document` and never with `vendor_bill`.
 */
export const ALLOCATION_TARGET_KINDS = ['document', 'vendor_bill', 'dunning_fee'] as const;
export type AllocationTargetKind = (typeof ALLOCATION_TARGET_KINDS)[number];

/** The counterparty a payment belongs to. Spec defect 1's fix: a credit always has an owner. */
export const COUNTERPARTY_KINDS = ['customer', 'supplier'] as const;

/** US-A14.11 (D233 decision 16): what a parked remainder is. `guthaben` is the default (§H-ENUM, single point). */
export const ON_ACCOUNT_KINDS = ['guthaben', 'anzahlung'] as const;
export type OnAccountKind = (typeof ON_ACCOUNT_KINDS)[number];
export type CounterpartyKind = (typeof COUNTERPARTY_KINDS)[number];

/**
 * The default one-click write-off threshold (design decision P4, still with the owner).
 *
 * CHF 1.00, because real Swiss residuals (a bank charge deducted at source, a payer who dropped the
 * Rappen, a cash tender the customer could not make exact because 0.05 is the smallest coin)
 * cluster below it. It governs only whether a ONE-CLICK offer is safe to present: a larger write-off
 * is still permitted, it just has to be typed deliberately. It is NOT a statutory value, and
 * nothing here treats 5-Rappen rounding as a legal rule (design §8 PT10).
 */
export const DEFAULT_WRITE_OFF_THRESHOLD_MINOR = 100;

/**
 * The explicit intent every A14 write must carry (owner decision P9).
 *
 * The Studio shows a confirmation dialog before a payment posts, with a "nicht mehr anzeigen"
 * checkbox. That checkbox must NEVER be the thing that decides whether money moves, so the intent
 * lives HERE, on the wire, where both faces meet it:
 *
 *  - an agent has to name the exact token for the verb it is calling, so it cannot post as a side
 *    effect of a read, cannot reuse a token it copied from another call, and cannot arrive at a
 *    posting through a preview;
 *  - the human dialog is one PRESENTATION of that intent, and the Studio sends the token whether or
 *    not the dialog was shown;
 *  - suppressing the dialog changes what a person sees and nothing about the contract.
 *
 * The token is verb-specific on purpose: a single `confirm: true` would be satisfiable by any
 * boolean an agent happened to have lying around, and would make "I meant to allocate" and "I meant
 * to move money" the same statement.
 */
export const PAYMENT_INTENTS = {
  record: 'post_payment',
  allocate: 'allocate_payment',
  reverse: 'reverse_payment',
  release: 'release_allocation',
} as const;

/** Assert the caller stated the exact intent for this verb, or reject before anything is read. */
export function requireIntent(value: unknown, expected: string): Result | null {
  if (value === expected) return null;
  return err('intent_required', {
    field: 'intent',
    expected,
    reason: 'a payment moves money, so the caller states that deliberately on every call',
  });
}

/** The candidate tiers (design §3.2). A candidate that fits no tier carries NO word at all. */
export type MatchKind = 'exact_reference' | 'exact_amount_customer' | 'amount_tolerance';

/** Document statuses A14 may settle. A draft has no receivable and a cancelled one is undone. */
const SETTLEABLE_STATUSES = new Set(['issued', 'sent', 'partially_paid']);

/** The two statuses A14 itself writes, so an unwind can find the status it must restore. */
const PAYMENT_DERIVED_STATUSES = new Set(['partially_paid', 'settled']);

// --- Row shapes ---------------------------------------------------------------------------------

export interface PaymentRow {
  id: string;
  workspace_id: string;
  direction: PaymentDirection;
  date: string;
  amount_minor: number;
  currency: string;
  base_amount_minor: number;
  fx_rate: string | null;
  bank_account_id: string;
  counterparty_kind: CounterpartyKind | null;
  counterparty_id: string | null;
  reference_kind: string | null;
  reference_value: string | null;
  status: PaymentStatus;
  source: string;
  journal_entry_id: string | null;
  reversal_entry_id: string | null;
  reversed_at: string | null;
  idempotency_key: string | null;
  created_by: string | null;
  created_at: string;
  /** US-A14.29: why a payment that looks typed twice is right; NULL when nobody said. */
  duplicate_reason: string | null;
  /** US-A14.25: why a customer was paid back more than they had with us. */
  refund_reason: string | null;
}

interface AllocationRow {
  id: string;
  payment_id: string;
  target_kind: AllocationTargetKind;
  target_id: string;
  amount_minor: number;
  payment_amount_minor: number;
  base_amount_minor: number;
  skonto_minor: number;
  skonto_vat_minor: number;
  writeoff_minor: number;
  /** US-A14.13: the fee the payer's bank deducted, settled like a write-off and booked to the fee account. */
  fee_minor: number;
  tax_base_minor: number | null;
  tax_amount_minor: number | null;
  recognized_at: string | null;
  journal_entry_id: string | null;
  /** D249: the recovered cash and the correction's mode and reason. */
  recovery_minor?: number;
  /** D342 (bills-fee): our own bank's charge beside a supplier payment, part of the cash and never of the settlement. */
  bank_charge_minor?: number;
  writeoff_vat_mode?: string | null;
  writeoff_reason?: string | null;
  /** US-A14.28: the row this one takes back, by whom and why; NULL on every assignment. */
  releases_allocation_id: string | null;
  release_reason: string | null;
  released_by: string | null;
  created_at: string;
}

interface DocRow {
  id: string;
  type: string;
  number: string | null;
  status: string;
  contact_id: string | null;
  currency: string;
  subtotal_minor: number;
  tax_minor: number;
  total_minor: number;
  issue_date: string | null;
  due_date: string | null;
  /** D164: the document-level Leistungsdatum (null: the issue date). */
  supply_date: string | null;
  posted_entry_id: string | null;
  /** A13: the invoice a credit note offsets; null on every other row. D78 reads it to find which
   *  invoice a credit-note allocation (a refund payout) may have re-opened or re-settled. */
  credited_document_id: string | null;
  /** G21: `native` or `migrated` (D249 reads it: an Ist migrated item clears no 2200). */
  origin: string;
}

// --- Inputs -------------------------------------------------------------------------------------

export interface AllocationInput {
  /** Convenience alias for `targetId` when the target is a customer document. */
  documentId?: string;
  /**
   * Convenience alias for `targetId` when the target is an A17 vendor bill, and passing it IMPLIES
   * `targetKind: 'vendor_bill'`.
   *
   * The implication is the point. A caller who names a `vendorBillId` and forgets the kind would
   * otherwise be looking up a bill id in the `document` table and getting `not_found` for a bill that
   * exists, which is the single most likely way to use this wrong.
   */
  vendorBillId?: string;
  /**
   * Convenience alias for `targetId` when the target is a BOOKED A15 dunning fee (a `dunning_item`
   * row), and passing it IMPLIES `targetKind: 'dunning_fee'`.
   *
   * Names the FEE, never the invoice: `documentId` still settles the invoice's own open amount in
   * the SAME call when a caller wants to close invoice-then-fee in one payment (two allocation
   * rows, one against each target). The engine never infers a fee from an invoice id.
   */
  dunningItemId?: string;
  targetKind?: string;
  targetId?: string;
  /** What this settles ON THE DOCUMENT, in the DOCUMENT's currency. */
  amountMinor: number;
  /**
   * The cash this consumes from the payment, in the PAYMENT's currency. Defaults to `amountMinor`
   * and MUST equal it when the two currencies agree; it is REQUIRED when they differ, because the
   * conversion the payer's bank actually applied happened outside these books and cannot be
   * re-derived from a rate we hold.
   */
  paymentAmountMinor?: number;
  /** The NET cash discount granted (MWSTG Art. 41); the engine derives its proportional VAT. */
  skontoMinor?: number;
  /** D237 / A48: the reason a purchase Skonto is taken after its window closed (D172, the per-call override). */
  skontoReason?: string;
  /**
   * US-A14.30: the call's own answer to `skonto_account_needs_decision`: the one account the whole Skonto of this
   * allocation books on (a live class 3 account, in a Tätigkeit where the book attributes by account). Needs
   * `skontoReason`; audited (D172, the per-call override).
   */
  skontoAccountId?: string;
  writeOffMinor?: number;
  /**
   * US-A14.13 (D233 decision 5): a fee the payer's or an intermediary bank deducted from this customer
   * payment. It settles the invoice like a write-off (the settlement sum counts it) and books to the fee
   * account (`bank.fee_account`, else 6940, else 6900) with no VAT leg: bank charges are exempt (MWSTG
   * Art. 21 Abs. 2 Ziff. 19), so no input tax is claimed. Only on an incoming invoice allocation.
   */
  feeMinor?: number;
  /**
   * D342 (bills-fee, `payments.supplier_bank_charge`): what our own bank charged for paying this supplier bill, in
   * the PAYMENT's currency. It left the account with the payment (`paymentAmountMinor` counts it), it books to the
   * fee account without VAT, and it settles nothing: the supplier received `amountMinor`.
   */
  bankChargeMinor?: number;
  /**
   * D249: cash received on a WRITTEN-OFF amount (a recovery, e.g. a Verlustschein paid later). It settles
   * nothing (the receivable stays closed); it re-declares the VAT its write-off released, piece by piece.
   * `amountMinor` may then be 0. Same currency as the document only.
   */
  recoveryMinor?: number;
  /** D249 per-call override (D172): `none` books this correction without a VAT leg; `declare` (a recovery) re-declares a `none` write-off. */
  writeOffVat?: string;
  /** D249 per-call override: book the correction's net on this class-3 account. */
  writeOffNetAccountId?: string;
  /** D249: the audited reason, required with either override. */
  writeOffReason?: string;
  /** W23: how the VAT of an invoice taken over was reported before TILL (`VAT_REPORTED`), asked on its write-off. */
  vatReported?: string;
  vatReportedSaldoRateBp?: number;
}

export interface RecordPaymentInput {
  direction: string;
  date: string;
  amountMinor: number;
  currency?: string;
  /** The rate to convert this payment into base currency. Absent, the §H-FX store resolves it. */
  fxRate?: string;
  bankAccountId: string;
  counterpartyKind?: string;
  counterpartyId?: string;
  reference?: string | null;
  allocations?: AllocationInput[];
  /** The remainder parked as a Guthaben. Optional: the engine derives it and rejects a disagreement. */
  onAccountMinor?: number;
  /**
   * Settle the payable side against THIS liability account instead of 2000 Kreditoren (D95, E02
   * employee-payable). Honoured ONLY for an on-account SUPPLIER settlement (no allocations, supplier
   * side): a vendor bill forces its own 2000 counter through its allocation, so the override is
   * refused alongside allocations and on the receivable side. Absent, every existing caller resolves
   * the role account 2000 exactly as before, so this changes no shipped payment shape.
   */
  payableAccountId?: string;
  /**
   * US-A14.11 (D233 decision 16): what the remainder parked by an incoming customer payment IS. `guthaben` (the
   * default): money paid too much, no VAT on receipt. `anzahlung`: a prepayment; with `bank.anzahlung_vat` on,
   * the same receipt VAT the bank line books (`planAnzahlungVat`, the 1300 pair and the 2200 leg) rides this
   * payment's own entry and is cleared when `allocate_payment` applies the money to the invoice. Refused on an
   * outgoing payment, without a customer counterparty and beside a Skonto.
   */
  onAccountKind?: string;
  /** US-A14.25: why a customer is paid back more than they have with us. Kept on the payment. Outgoing to a customer only. */
  refundReason?: string;
  source?: string;
  /** US-A14.29: why this payment is right although it looks typed twice. Kept on the payment. */
  duplicateReason?: string;
  /** What the caller showed as open, per named document (`seenOpen.ts`). Absent, nothing is judged against it. */
  seenOpen?: SeenOpen[];
  /** `PAYMENT_INTENTS.record`. Required (P9): money never moves as a side effect of anything. */
  intent?: string;
  idempotencyKey: string;
}

// --- Small helpers --------------------------------------------------------------------------------

/** Round half away from zero in exact integer arithmetic (Pattern P2). No floats on this path. */
function roundHalfAwayFromZero(numer: number, denom: number): number {
  const sign = numer < 0 ? -1 : 1;
  const a = Math.abs(numer);
  return sign * Math.floor((a + Math.trunc(denom / 2)) / denom);
}

function isPositiveMinor(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isNonNegativeMinor(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** The workspace's ledger base currency (§H-FX owns the definition; A14 does not restate it). */
const baseCurrencyOf = fxBaseCurrencyOf;

/**
 * A proportional share of a document's BOOKED base value, rounded once (Pattern P2).
 *
 * A settlement releases part of a receivable, and the base value it releases is the base that
 * receivable was BOOKED at (the invoice-date rate), never a re-conversion at today's rate. For a
 * base-currency document the booked base equals the face amount and this is the identity.
 */
export function baseShare(bookedBaseMinor: number, partMinor: number, totalMinor: number): number {
  if (totalMinor === 0) return 0;
  if (bookedBaseMinor === totalMinor) return partMinor;
  return roundHalfAwayFromZero(bookedBaseMinor * partMinor, totalMinor);
}

/**
 * The base-currency value a document's receivable actually carries.
 *
 * Read off the document's OWN posted entry rather than recomputed, because that is the figure the
 * ledger holds and the one a settlement has to clear to zero. A base-currency document short-circuits
 * to its face amount, so nothing changes for the ordinary case.
 */
function documentBookedBase(ctx: WorkspaceContext, doc: DocRow): number {
  if (doc.currency === baseCurrencyOf(ctx)) return doc.total_minor;
  if (doc.posted_entry_id === null) return migratedBaseMinor(ctx, doc);
  const receivable = ROLE_NUMBER_RECEIVABLE;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.workspace_id = ? AND a.number = ?`,
    )
    .get(doc.posted_entry_id, ctx.workspaceId, receivable) as { net: number };
  return row.net === 0 ? doc.total_minor : Math.abs(row.net);
}

const ROLE_NUMBER_RECEIVABLE = '1100';

type MaybeMigrated = Pick<DocRow, 'id' | 'origin' | 'currency' | 'issue_date' | 'total_minor'>;

const isForeignMigrated = <T extends MaybeMigrated>(ctx: WorkspaceContext, doc: T): doc is T & { issue_date: string } =>
  doc.origin === 'migrated' && doc.issue_date !== null && doc.currency !== baseCurrencyOf(ctx);

/**
 * The base a migrated open item stands at on 1100, the figure A16 lists it at: its amount at the rate it was taken over at
 * (`fx/migratedRate.ts`). A document that is no migrated one keeps its face amount. An item whose rate nobody can tell is
 * listed at its face amount, where the control account shows the gap, and `migratedRateMissing` keeps a payment from
 * booking it.
 */
export function migratedBaseMinor(ctx: WorkspaceContext, doc: MaybeMigrated): number {
  const rate = isForeignMigrated(ctx, doc) ? migratedRateOf(ctx, doc) : null;
  const scaled = typeof rate === 'string' ? parseRate(rate) : null;
  return scaled === null ? doc.total_minor : convertMinor(doc.total_minor, scaled);
}

/** A payment clears an item at the francs it stands at, so one without a rate is refused, never cleared one to one. */
function migratedRateMissing(ctx: WorkspaceContext, doc: DocRow | null): { code: string; [key: string]: unknown } | null {
  if (doc === null || !isForeignMigrated(ctx, doc)) return null;
  const rate = migratedRateOf(ctx, doc);
  if (typeof rate === 'string') return null;
  const otherMethod = rate.error === 'fx_method_not_elected';
  return {
    code: 'needs_fx_rate',
    documentId: doc.id,
    number: doc.number,
    currency: doc.currency,
    baseCurrency: baseCurrencyOf(ctx),
    date: doc.issue_date,
    ...(otherMethod ? { rateId: rate.rateId, method: rate.method, electedMethod: rate.electedMethod } : {}),
    reason: otherMethod
      ? 'this open item came from the old system, and the rate on file for its issue date is on another basis than the one this year converts on: take that rate back with exchange_rate_correct, then record the one on the elected basis'
      : 'this open item came from the old system without a rate the book still knows: record the rate of its issue date',
  };
}

/** `ist` or `soll` (MWSTG Art. 39) on the day of the payment. A14 only READS this: changing it is an ESTV-permissioned act. */
function vatTimingOf(ctx: WorkspaceContext, day: string): string {
  return methodOn(ctx, day).timing;
}

/** The configured one-click write-off threshold, or the CHF 1.00 default. */
export function writeOffThresholdOf(ctx: WorkspaceContext): number {
  const row = ctx.store.db
    .prepare('SELECT write_off_threshold_minor FROM payment_config WHERE workspace_id = ?')
    .get(ctx.workspaceId) as { write_off_threshold_minor: number } | undefined;
  return row?.write_off_threshold_minor ?? DEFAULT_WRITE_OFF_THRESHOLD_MINOR;
}

/**
 * The polymorphic settlement target (Pattern OP3), and why A17 needed one rather than a second loop.
 *
 * A payment settles a customer DOCUMENT, an A17 VENDOR BILL, or a booked A15 DUNNING FEE, and the
 * arithmetic is identical: an open amount, a booked base, a due date, a currency and a status that
 * says whether it may be settled at all. What differs is the four facts below, so the planner reads
 * them once through this shape and everything after it, the cash invariant, the FX shares, the legs,
 * the blockers and the derived status, runs unchanged for all three. A separate creditor planner
 * would have been a second settlement path, which is precisely what A17 §4 forbids; a separate fee
 * planner would have been a third.
 *
 * `taxTotalMinor` is 0 for a vendor bill AND for a dunning fee, and neither is an omission. It feeds
 * the Ist timing stamp (`payment_allocation.tax_base_minor` / `tax_amount_minor`). For a vendor bill,
 * A07 currently REFUSES Ist outright while naming that column pair as the seam it will read: stamping
 * a purchase settlement into those columns today would leave the future implementer with rows
 * indistinguishable from output-side ones, and the first thing they would produce is Vorsteuer
 * counted as Umsatzsteuer on a filed return. For a dunning fee the seam simply does not apply: its
 * VAT was already recognised in full when the run booked it (D69), never deferred to the payment
 * date, so there is no paid-portion split left to stamp. Both leave `doc: null`, which is what
 * actually suppresses the stamp in `planPayment` (the field here documents WHY, not what enforces it).
 */
interface SettlementTarget {
  kind: AllocationTargetKind;
  id: string;
  /** The document number, a vendor bill's own reference, or a fee's `dunningFeeLabel`. What a human recognises the row by. */
  number: string | null;
  currency: string;
  dueDate: string | null;
  /** The face amount a settlement clears: a document's total, a bill's payable. */
  totalMinor: number;
  /** The base-currency value the position was BOOKED at, never a re-conversion at today's rate. */
  bookedBaseMinor: number;
  status: string;
  settleable: boolean;
  contactId: string | null;
  /** The document's own booked VAT, for the Ist split. Zero for a vendor bill: see above. */
  taxTotalMinor: number;
  /** The document row, for the paths that genuinely need it (Skonto, status writing). Null for a bill. */
  doc: DocRow | null;
}

/** A17's own statuses a payment may settle: only a POSTED bill carries a payable. */
const SETTLEABLE_BILL_STATUSES = new Set(['posted']);

/** The id field name a rejection payload names its target by, so an error says which thing it means. */
function idFieldFor(kind: AllocationTargetKind): string {
  if (kind === 'vendor_bill') return 'vendorBillId';
  if (kind === 'dunning_fee') return 'dunningItemId';
  return 'documentId';
}

/**
 * The status word a preview reports for a target after this settlement.
 *
 * The two kinds answer from different vocabularies on purpose. A DOCUMENT's word is A10's, and A14
 * writes it to `document.status` after the post. A VENDOR BILL's word is A17's DERIVED settlement
 * status, computed here through A17's own pure rule and written nowhere at all: there is no column,
 * which is what makes "A14 never writes a bill's paid state" true by construction rather than by
 * convention.
 */
function resultingStatusFor(
  ctx: WorkspaceContext,
  target: SettlementTarget,
  paidMinor: number,
  settlementMinor: number,
  resultingOpenMinor: number,
): string {
  // KAIZEN K-1: a settlement larger than the target's open amount drives `resultingOpenMinor`
  // negative, and every rule below would then read that overshoot as fully paid (`settled` for a
  // document, `paid` for a bill): the same lie the N7 guard blocks for a zeroed dunning fee. The
  // write refuses this exact row with `allocation_exceeds_open`, so the preview answers what the
  // write will answer: nothing changes, the target keeps its current word. The negative open itself
  // stays on the row untouched, because it is the arithmetic the blocker names, not a claim.
  if (resultingOpenMinor < 0) {
    if (target.kind === 'vendor_bill') {
      // K-26 applies here too: the bill's REAL status, not the literal 'posted', or a DRAFT
      // bill's over-allocated row would wear 'posted' again the moment this branch fires first.
      return displayStatus(target.status as VendorBillStatus, settlementStatusFor(target.totalMinor, paidMinor));
    }
    return target.status;
  }
  if (target.kind === 'vendor_bill') {
    // K-26: the bill's REAL lifecycle status, never the literal 'posted'. `displayStatus` refines
    // only a posted bill with the settlement word and returns anything else verbatim, so a DRAFT
    // (or void) bill's row answers its own state word instead of wearing 'posted' / 'partly_paid'
    // / 'paid', states it cannot hold, while the blocker beside it says `vendor_bill_not_settleable
    // status:'draft'`. Same discipline as CRITIC N7 below: a preview must say what the write will
    // actually answer.
    return displayStatus(target.status as VendorBillStatus, settlementStatusFor(target.totalMinor, paidMinor + settlementMinor));
  }
  // CRITIC N7: a dunning fee that is NOT settleable (not yet booked, or its own booking entry
  // reversed) carries `totalMinor: 0`, because there is nothing real left to settle. That same zero
  // drives `resultingOpenMinor` negative the instant ANY amount is proposed against it, and the
  // generic `<= 0` rule two lines down would then report `settled`: exactly the lie a PREVIEW must
  // never tell when the write behind it refuses with `dunning_fee_not_settleable`. Say what the
  // write will actually answer, the target's own state word, instead of deriving one from an open
  // amount that was already zeroed out for this exact reason.
  if (target.kind === 'dunning_fee' && !target.settleable) return target.status;
  if (resultingOpenMinor <= 0) return 'settled';
  if (paidMinor + settlementMinor > 0) {
    // D78: a remainder fully offset by issued credit notes is settled, and the PREVIEW says so
    // too, because a preview that promises `partially_paid` where the write derives `settled`
    // teaches the operator to distrust exactly the read that exists to be trusted.
    if (resultingOpenMinor <= creditCoverMinor(ctx, target.id)) return 'settled';
    return 'partially_paid';
  }
  return target.status;
}

/**
 * Read one settlement target of either kind, §H-TENANT on both lookups.
 *
 * The vendor-bill branch reads `payable_minor` and NOT `gross_minor`, which is the whole reason A17
 * stores the two separately: Bezugsteuer credits the net to 2000 and Einfuhrsteuer credits the
 * assessed tax, so paying a Bezugsteuer bill "in full" against its gross would over-allocate by the
 * tax the ESTV is owed rather than the supplier.
 */
function readTarget(ctx: WorkspaceContext, kind: AllocationTargetKind, id: string): SettlementTarget | undefined {
  if (kind === 'document') {
    const doc = readDocRow(ctx, id);
    if (doc === undefined) return undefined;
    return {
      kind,
      id: doc.id,
      number: doc.number,
      currency: doc.currency,
      dueDate: effectiveDueDay(dueExtensions(ctx), doc.id, doc.due_date),
      totalMinor: doc.total_minor,
      bookedBaseMinor: documentBookedBase(ctx, doc),
      status: doc.status,
      settleable: SETTLEABLE_STATUSES.has(doc.status),
      contactId: doc.contact_id,
      taxTotalMinor: doc.tax_minor,
      doc,
    };
  }
  if (kind === 'dunning_fee') {
    const item = ctx.store.db
      .prepare(
        `SELECT id, document_id, debtor_id, number, due_date, level, fee_minor, fee_booked
           FROM dunning_item WHERE workspace_id = ? AND id = ?`,
      )
      .get(ctx.workspaceId, id) as
      | {
          id: string;
          document_id: string;
          debtor_id: string;
          number: string | null;
          due_date: string | null;
          level: number;
          fee_minor: number;
          fee_booked: number;
        }
      | undefined;
    if (item === undefined) return undefined;
    // THE SHARED LIVENESS PREDICATE (critic C1): `fee_booked = 1` alone is NOT "this fee is live".
    // It is A15's own attribution flag, set once at issue and never rewritten by a later
    // `reverse_entry` on the fee's own entry, so a REVERSED fee still reads `fee_booked = 1` here.
    // `readLiveDunningFeeItem` is the exact predicate `openItems.ts`'s `dunningFeesAsOf` nets a
    // settlement against, so the allocator can no longer call settleable what the read model has
    // already written off.
    //
    // `asOf` is TODAY (the clock), never `input.date`: a document or a vendor bill is judged on its
    // CURRENT status, not on the payment's own (possibly backdated) date, and a fee target follows
    // the same rule so this fix does not invent a second kind of date-scoping A14 has never had. A16
    // takes the REPORT's own `asOf` for the exact opposite reason (a Treuhänder reviewing a past
    // cut-off needs the picture that was true then): the shared predicate is generic on `asOf`
    // precisely so each caller can supply the semantics its own decision needs.
    // D254 (critic r1 on the time-zone unit, coordinator call 08.12.2026): TODAY is the book's calendar day in its
    // own `time.zone` (D172), the day `dunning_fee_reverse` dates its mirror on. A UTC today let a fee reversed
    // just after local midnight (mirror dated the new local day) still read live until UTC midnight, and a payment
    // against it posted a 1100 credit nothing backs.
    const today = workDayOf(ctx, ctx.clock.now());
    const live = readLiveDunningFeeItem(ctx, id, today) !== undefined;
    // Three words, three states, because `dunning_fee_not_settleable` has to say WHICH one refused:
    // `not_booked` (a period lock deferred it, C8: a demand with no receivable behind it yet, same
    // as a draft document), `reversed` (it WAS live and no longer is), `booked` (settleable).
    const status = item.fee_booked === 0 ? 'not_booked' : live ? 'booked' : 'reversed';
    return {
      kind,
      id: item.id,
      number: dunningFeeLabel(item.number, item.level),
      // A15 books every Mahngebühr in the BASE currency only (see A16's own docblock); a payment in
      // another currency settles it exactly as it settles a foreign document, through the
      // cross-currency `paymentAmountMinor` branch below.
      currency: baseCurrencyOf(ctx),
      dueDate: item.due_date,
      // Zero on anything but a LIVE fee: neither an unbooked demand nor a reversed claim has a real
      // amount left to settle, and a non-zero figure here is exactly what let a reversed fee preview
      // `openMinor: <fee>, resultingStatus: 'settled'` before this fix.
      totalMinor: live ? item.fee_minor : 0,
      bookedBaseMinor: live ? item.fee_minor : 0,
      status,
      settleable: live,
      contactId: item.debtor_id,
      // No Ist re-split on a fee settlement: the fee's own VAT was already recognised in full when
      // the dunning run booked it (D69, unconditionally, never deferred to payment). `doc: null`
      // below is what actually suppresses the stamp (the same mechanism a vendor bill uses); this
      // is 0 for the same reason a vendor bill's is (see `SettlementTarget`'s own docblock).
      taxTotalMinor: 0,
      doc: null,
    };
  }
  const bill = ctx.store.db
    .prepare(
      `SELECT id, contact_id, vendor_reference, currency, due_date, payable_minor, base_payable_minor, status
         FROM vendor_bill WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, id) as
    | {
        id: string;
        contact_id: string;
        vendor_reference: string | null;
        currency: string;
        due_date: string | null;
        payable_minor: number;
        base_payable_minor: number | null;
        status: string;
      }
    | undefined;
  if (bill === undefined) return undefined;
  return {
    kind,
    id: bill.id,
    number: bill.vendor_reference,
    currency: bill.currency,
    dueDate: bill.due_date,
    totalMinor: bill.payable_minor,
    // The base A17 read off the bill's OWN posted entry. A draft has none, and a draft is not
    // settleable, so the fallback is only ever reached on a row this planner has already blocked.
    bookedBaseMinor: bill.base_payable_minor ?? bill.payable_minor,
    status: bill.status,
    settleable: SETTLEABLE_BILL_STATUSES.has(bill.status),
    contactId: bill.contact_id,
    taxTotalMinor: 0,
    doc: null,
  };
}

function readDocRow(ctx: WorkspaceContext, id: string): DocRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, type, number, status, contact_id, currency, subtotal_minor, tax_minor, total_minor,
              issue_date, due_date, supply_date, posted_entry_id, credited_document_id, origin
         FROM document WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, id) as DocRow | undefined;
}

/**
 * What has already been settled against a target, in Rappen.
 *
 * §H-TENANT on BOTH sides of the join: the allocation rows and the payments they belong to are each
 * filtered to this workspace, so a foreign payment can never reduce a local invoice's open amount.
 * Allocations of a REVERSED payment are excluded, which is exactly how a reversal re-opens the
 * documents it touched without rewriting a single allocation row.
 */
function settledMinor(ctx: WorkspaceContext, targetKind: string, targetId: string, excludePaymentId?: string): number {
  const paid = allocationSettledMinor(ctx, targetKind, targetId, excludePaymentId);
  // D237 / A49 (kr-cr-apply): a credit set off against a vendor bill settles it with no payment.
  return targetKind === 'vendor_bill' ? paid + creditAppliedToBill(ctx, targetId) + prepaymentAppliedToBill(ctx, targetId) : paid;
}

/**
 * The base-currency value ALREADY released off the control account by prior posted payments, in
 * Rappen: the whole of it, not just the cash side.
 *
 * The BASE-side mirror of `settledMinor`, under the SAME §H-TENANT join and the SAME reversed-payment
 * exclusion, so a reversed prior payment restores the receivable here exactly as it restores the open
 * amount there. `planPayment` reads it to clear a foreign-currency position to EXACTLY its booked base
 * on the settling allocation (K-34): the per-payment cash base is an independently rounded share of
 * the whole booked base, and those shares need not sum back to it, so the closing allocation trues the
 * cash base up to the base STILL on the receivable rather than rounding a further independent share.
 *
 * Every prior allocation released `settlementBaseMinor = cash + Skonto + Skonto VAT + write-off` off
 * 1100 (`buildLegs`), so this counts ALL of it. A NON-closing partial may carry Skonto or a write-off
 * (nothing forces either onto the settling allocation: the only guard is `Skonto <= open`), and the
 * first K-34 fix summed only the stored cash base `base_amount_minor` and MISSED that non-cash base,
 * so the closing true-up over-credited the receivable and mis-stated realised FX by it. The stored
 * cash base IS exact. The non-cash base is not stored, so it is recomputed here from the stored
 * transaction-currency figures by the SAME `baseShare`/`skontoVatFor` the plan used, over the SAME
 * booked base and face total and the SAME document-derived tax code: those are pure and were already
 * validated when the allocation posted, so the reconstruction reproduces the Rappen that left 1100.
 * The settling allocation's OWN non-cash base is subtracted separately at the call site.
 */
function releasedBaseMinor(
  ctx: WorkspaceContext,
  targetKind: string,
  targetId: string,
  bookedBaseMinor: number,
  totalMinor: number,
  doc: DocRow | null,
  excludePaymentId?: string,
): number | Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT a.id AS allocationId, a.base_amount_minor AS cashBase, a.skonto_minor AS skonto, a.skonto_vat_minor AS skontoVat, a.writeoff_minor AS writeOff, a.fee_minor AS fee, a.skonto_parts AS parts, p.journal_entry_id AS entryId, p.date AS date
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = ?
        WHERE a.workspace_id = ? AND a.target_kind = ? AND a.target_id = ?
          AND p.status = 'posted'
          AND (? IS NULL OR a.payment_id <> ?)`,
    )
    .all(
      ctx.workspaceId,
      ctx.workspaceId,
      targetKind,
      targetId,
      excludePaymentId ?? null,
      excludePaymentId ?? null,
    ) as { allocationId: string; cashBase: number; skonto: number; skontoVat: number; writeOff: number; fee: number; parts: string | null; entryId: string | null; date: string }[];

  let total = 0;
  for (const r of rows) {
    // The cash base is stored exactly as it was credited to 1100; the rest is recomputed as the plan booked it.
    const nonCash = nonCashBaseMinor(ctx, targetKind, targetId, bookedBaseMinor, totalMinor, doc, r);
    if (typeof nonCash !== 'number') return nonCash;
    total += r.cashBase + nonCash;
  }
  // D341 (bills-credit), A47: a credit or an Anzahlung in the bill's currency set off against it released the francs its row says.
  if (targetKind === 'vendor_bill') total += creditBaseAppliedToBill(ctx, targetId) + prepaymentBaseAppliedToBill(ctx, targetId);
  return total;
}

/** The non-cash part one allocation released off the control account, share by share as the plan booked it. */
function nonCashBaseMinor(
  ctx: WorkspaceContext,
  targetKind: string,
  targetId: string,
  bookedBaseMinor: number,
  totalMinor: number,
  doc: DocRow | null,
  r: { skonto: number; skontoVat: number; writeOff: number; fee: number; parts: string | null; entryId: string | null; date?: string | null; allocationId?: string | null },
): number | Result {
  let total = 0;
  // The write-off base, recomputed exactly as the plan booked it (a pure share, no VAT side).
  if (r.writeOff !== 0) total += baseShare(bookedBaseMinor, r.writeOff, totalMinor);
  // US-A14.13: the fee base, the same pure share the plan booked.
  if (r.fee !== 0) total += baseShare(bookedBaseMinor, r.fee, totalMinor);
  // The Skonto base plus its VAT base. Skonto only ever sits on an incoming-invoice document, so a
  // prior allocation carrying it always has a `doc`. `skontoVatFor(base Skonto)` reproduces the
  // plan-time Skonto VAT base to the Rappen in every branch (it is zero on a tax-free document).
  if (r.skonto !== 0 && doc !== null) {
    const skontoBase = baseShare(bookedBaseMinor, r.skonto, totalMinor);
    total += skontoBase;
    // US-A14.30: a Skonto booked since stores its parts and is READ, never worked out again. One from before has no
    // parts and was always whole on the discount account: `skontoVatFor` reproduces it.
    const stored = storedSkontoTaxBase(ctx, r.allocationId);
    if (stored !== null) total += stored;
    else {
      const vat = skontoVatFor(ctx, doc, skontoBase);
      if ('ok' in vat) return vat;
      total += vat.taxMinor;
    }
  }
  // D237 / A48: a purchase Skonto is recomputed the same way, with the Vorsteuer the payment wrote down when it booked:
  // a code corrected since books its own entry and moves nothing on 2000.
  if (r.skonto !== 0 && targetKind === 'vendor_bill') {
    const skontoBase = baseShare(bookedBaseMinor, r.skonto, totalMinor);
    const parts = bookedSkontoParts(ctx, targetId, r);
    if (!Array.isArray(parts)) return parts;
    total += skontoBase + parts.reduce((n, p) => n + p.taxMinor, 0);
  }
  return total;
}

/**
 * D330 (A22 §4a.1): the francs one allocation really released off 1100 or 2000, for the open-item reads. The stored cash
 * base plus the separately rounded shares its entry booked; one share of the whole would be a Rappen off. A tax code
 * that cannot be priced any more falls back to the share of the stored Skonto VAT.
 */
export function releasedByAllocation(
  ctx: WorkspaceContext,
  target: { kind: 'document' | 'vendor_bill'; id: string; currency: string; bookedBaseMinor: number; totalMinor: number },
  a: { id?: string; payment_id: string; base_amount_minor: number; skonto_minor: number; skonto_vat_minor: number; writeoff_minor: number; fee_minor: number },
): number {
  const nonCash = a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor;
  if (nonCash === 0) return a.base_amount_minor;
  if (target.currency === baseCurrencyOf(ctx)) return a.base_amount_minor + nonCash;
  const doc = target.kind === 'document' ? (readDocRow(ctx, target.id) ?? null) : null;
  const allocationId = a.id ?? allocationIdOf(ctx, a.payment_id, target);
  const payment = ctx.store.db
    .prepare('SELECT p.journal_entry_id AS entryId, p.date, a.skonto_parts AS parts FROM payment p LEFT JOIN payment_allocation a ON a.payment_id = p.id AND a.workspace_id = p.workspace_id AND a.id = ? WHERE p.workspace_id = ? AND p.id = ?')
    .get(allocationId, ctx.workspaceId, a.payment_id) as { entryId: string | null; date: string; parts: string | null } | undefined;
  const booked = nonCashBaseMinor(ctx, target.kind, target.id, target.bookedBaseMinor, target.totalMinor, doc, {
    skonto: a.skonto_minor,
    skontoVat: a.skonto_vat_minor,
    writeOff: a.writeoff_minor,
    fee: a.fee_minor,
    parts: payment?.parts ?? null,
    entryId: payment?.entryId ?? null,
    date: payment?.date ?? null,
    allocationId,
  });
  if (typeof booked === 'number') return a.base_amount_minor + booked;
  const share = (part: number): number => baseShare(target.bookedBaseMinor, part, target.totalMinor);
  return a.base_amount_minor + share(a.writeoff_minor) + share(a.fee_minor) + share(a.skonto_minor) + share(a.skonto_vat_minor);
}

/** The one allocation of a payment on a target, for a reader whose row carries no id (null when there are several). */
function allocationIdOf(ctx: WorkspaceContext, paymentId: string, target: { kind: string; id: string }): string | null {
  const rows = ctx.store.db
    .prepare('SELECT id FROM payment_allocation WHERE workspace_id = ? AND payment_id = ? AND target_kind = ? AND target_id = ? LIMIT 2')
    .all(ctx.workspaceId, paymentId, target.kind, target.id) as { id: string }[];
  return rows.length === 1 ? (rows[0] as { id: string }).id : null;
}

/**
 * Which side of the books a payment's entry actually settled: 'receivable' when the entry moved
 * 1100, 'payable' when it moved 2000, 'mixed' when it somehow moved both (no shipped payment shape
 * produces that, and an allocation against it must refuse rather than pick), and null when it moved
 * neither. The JOURNAL is the fact consulted (A17-C1): `counterparty_kind` is a caller-supplied
 * label this module already decided not to trust when the leg side moved to following the target.
 */
function entrySettlementSide(
  ctx: WorkspaceContext,
  entryId: string | null,
): 'receivable' | 'payable' | 'mixed' | null {
  if (entryId === null) return null;
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT a.number AS number
         FROM journal_line l
         JOIN account a ON a.id = l.account_id
        WHERE l.entry_id = ? AND a.workspace_id = ? AND a.number IN (?, ?)`,
    )
    .all(entryId, ctx.workspaceId, ROLE_ACCOUNT_NUMBER.receivable, ROLE_ACCOUNT_NUMBER.payable) as {
    number: string;
  }[];
  const numbers = new Set(rows.map((r) => r.number));
  const receivable = numbers.has(ROLE_ACCOUNT_NUMBER.receivable);
  const payable = numbers.has(ROLE_ACCOUNT_NUMBER.payable);
  if (receivable && payable) return 'mixed';
  if (receivable) return 'receivable';
  if (payable) return 'payable';
  return null;
}

/**
 * The unallocated remainder of a payment: derived, never stored (see schema.ts). What lies on a document that was
 * cancelled since settles nothing and counts as unallocated (US-A14.26).
 */
export function onAccountMinorOf(ctx: WorkspaceContext, payment: PaymentRow): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.payment_amount_minor), 0) AS total FROM payment_allocation a
        WHERE a.workspace_id = ? AND a.payment_id = ? AND ${settlesNowSql('a')}`,
    )
    .get(ctx.workspaceId, payment.id) as { total: number };
  return payment.amount_minor - row.total - refundNettedMinorOf(ctx, payment.id);
}

/**
 * D178 E3: the cash a payment has netted in refunds (as the Guthaben handed back, or as the refund that
 * handed it back), counted only while the OTHER payment of the pair is still posted. Derived, never stored.
 */
export function refundNettedMinorOf(ctx: WorkspaceContext, paymentId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(n.amount_minor), 0) AS total
         FROM payment_refund_netting n
         JOIN payment o ON o.workspace_id = n.workspace_id
                       AND o.id = CASE WHEN n.guthaben_payment_id = ? THEN n.refund_payment_id ELSE n.guthaben_payment_id END
        WHERE n.workspace_id = ? AND (n.guthaben_payment_id = ? OR n.refund_payment_id = ?) AND o.status = 'posted'`,
    )
    .get(paymentId, ctx.workspaceId, paymentId, paymentId) as { total: number };
  return row.total;
}

/**
 * D178 E3: a contact's open Guthaben in one direction (incoming for a customer, outgoing for a supplier),
 * oldest first, each with the cash it still holds. Base currency only: a foreign Guthaben is not netted.
 *
 * Over the merge IDENTITY (US-C00.8, K1 critic finding 2): `payment.counterparty_id` is frozen by
 * `payment_no_money_update`, so a duplicate's Guthaben keeps naming the tombstone, and a read keyed to
 * one id split the survivor's credit in two. The id is resolved to its survivor, and every row of that
 * survivor's identity counts.
 */
export function openGuthabenOf(
  ctx: WorkspaceContext,
  contactId: string,
  direction: PaymentDirection,
): { paymentId: string; amountMinor: number; openMinor: number }[] {
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM payment WHERE workspace_id = ? AND counterparty_id IN (${identity.map(() => '?').join(', ')})
         AND direction = ? AND status = 'posted' AND currency = ? ORDER BY date, rowid`,
    )
    .all(ctx.workspaceId, ...identity, direction, baseCurrencyOf(ctx)) as PaymentRow[];
  return rows
    .map((p) => ({ paymentId: p.id, amountMinor: p.amount_minor, openMinor: onAccountMinorOf(ctx, p) }))
    .filter((g) => g.openMinor > 0);
}

/**
 * K1 (critic 23.11.2026): every posted payment over the given contact rows that still holds an unapplied
 * amount, in BOTH directions and in ANY currency. A Guthaben (money we hold for a customer) and an
 * Anzahlung (an advance either way) are both this shape, so this is the one read an erasure guard asks:
 * "does the book still owe this person money, or hold money of theirs?". `openGuthabenOf` above stays
 * base-currency and one-direction because the refund flow it serves is.
 */
export function openOnAccountPaymentsOf(
  ctx: WorkspaceContext,
  contactRows: readonly string[],
): { paymentId: string; direction: string; currency: string; openMinor: number }[] {
  if (contactRows.length === 0) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM payment WHERE workspace_id = ? AND counterparty_id IN (${contactRows.map(() => '?').join(', ')})
         AND status = 'posted' ORDER BY date, rowid`,
    )
    .all(ctx.workspaceId, ...contactRows) as PaymentRow[];
  return rows
    .map((p) => ({ paymentId: p.id, direction: p.direction, currency: p.currency, openMinor: onAccountMinorOf(ctx, p) }))
    .filter((g) => g.openMinor !== 0);
}

/** D178 E3: record a refund payment netting against Guthaben payments. Append-only rows, one per pair. */
export function recordRefundNetting(ctx: WorkspaceContext, refundPaymentId: string, nettings: readonly { paymentId: string; cashMinor: number; vatKeptMinor: number }[]): void {
  const insert = ctx.store.db.prepare(
    `INSERT INTO payment_refund_netting (refund_payment_id, guthaben_payment_id, workspace_id, amount_minor, vat_kept_minor, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const n of nettings) {
    if (n.cashMinor > 0) insert.run(refundPaymentId, n.paymentId, ctx.workspaceId, n.cashMinor, n.vatKeptMinor, ctx.actor, ctx.clock.now());
  }
}

/**
 * The status a document must return to when A14 unwinds every settlement on it.
 *
 * Derived from the status trail rather than stored: the last entry that is NOT one of A14's own
 * derived words is where the document was before any money arrived. Storing a "previous status"
 * column would be a second source of truth for a fact the trail already records.
 */
function preSettlementStatus(ctx: WorkspaceContext, documentId: string): string {
  const rows = ctx.store.db
    .prepare(
      'SELECT to_status FROM document_status_history WHERE workspace_id = ? AND document_id = ? ORDER BY at DESC, rowid DESC',
    )
    .all(ctx.workspaceId, documentId) as { to_status: string }[];
  for (const r of rows) {
    if (!PAYMENT_DERIVED_STATUSES.has(r.to_status)) return r.to_status;
  }
  return 'issued';
}

/** Write a document's derived payment status plus its trail row. Never a `transitionDocument` edge. */
function writeDocumentStatus(ctx: WorkspaceContext, doc: { id: string; status: string }, to: string): void {
  if (doc.status === to) return;
  // K0 fix-transition-race: the one guarded status write (`... AND status = ?` on the status read in this same
  // transaction); a row that moved under it throws `status_changed` and the whole write rolls back.
  // K6: A14's derived payment status, admitted by the A10 family's derived edges (into or out of a derived word).
  moveDocumentStatus(ctx, { documentId: doc.id, from: doc.status, to, derived: true });
  ctx.store.db
    .prepare(
      `INSERT INTO document_status_history (id, document_id, workspace_id, from_status, to_status, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('dhist'), doc.id, ctx.workspaceId, doc.status, to, ctx.actor, ctx.clock.now());
}

/**
 * The GROSS still offset by issued, non-cancelled credit notes linked to an invoice: each credit's
 * face total minus the refund payouts already allocated against it (an A14 outgoing allocation on
 * the credit note pays the relief out in cash, so that slice no longer offsets the invoice). This
 * is the same netting A16's `creditedOpenMinor` and A21's `principalMinor` derive, restated over
 * A14's own `settledMinor`, so the three reads and this write cannot disagree on when an invoice
 * has nothing left to chase. §H-TENANT on the query. D191: `counts` keeps only some credit notes (assets).
 */
export function creditCoverMinor(ctx: WorkspaceContext, invoiceId: string, counts?: (creditNoteId: string) => boolean): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, total_minor FROM document
        WHERE workspace_id = ? AND type = 'credit_note' AND credited_document_id = ?
          AND status NOT IN ('draft', 'cancelled')`,
    )
    .all(ctx.workspaceId, invoiceId) as { id: string; total_minor: number }[];
  let cover = 0;
  for (const row of rows.filter((r) => counts === undefined || counts(r.id))) {
    cover += Math.max(0, row.total_minor - settledMinor(ctx, 'document', row.id));
  }
  return cover;
}

/**
 * The derived payment status of a document: settled, partly paid, or back where it started.
 *
 * D78 (the A21 critic's O1): an invoice whose payments PLUS issued credit notes cover it exactly
 * is fully relieved, so it leaves `partially_paid` for the terminal `settled` instead of sitting
 * in lists, dunning and matching as active forever. The credit-aware branch fires only while some
 * payment is on the document (`settled > 0`): a credit note ALONE never moves the lifecycle
 * column, which keeps the A13 law that crediting an unpaid invoice leaves its status untouched.
 * The row model does not move; only this status word does, and cancelling a credit walks the same
 * derivation back out (`partially_paid` again while payments remain, the pre-settlement status
 * once they are unwound too).
 */
function derivedStatus(ctx: WorkspaceContext, documentId: string, settled: number, total: number): string {
  if (settled <= 0) return preSettlementStatus(ctx, documentId);
  if (settled >= total) return 'settled';
  if (settled + creditCoverMinor(ctx, documentId) >= total) return 'settled';
  return 'partially_paid';
}

/**
 * Re-derive one invoice's settlement status after a credit-note event (D78): issue, cancel, or a
 * refund payout against a linked credit. The ONE rule above is re-run at every choke point rather
 * than restated, so the write path cannot fork. A document that never carried a payment is left
 * alone entirely (the A13 law), unless A14's own derived word is already on it and must unwind.
 */
export function refreshSettledByCredit(ctx: WorkspaceContext, documentId: string): void {
  const doc = readDocRow(ctx, documentId);
  if (doc === undefined || doc.type !== 'invoice') return;
  const settled = settledMinor(ctx, 'document', documentId);
  if (settled <= 0 && !PAYMENT_DERIVED_STATUSES.has(doc.status)) return;
  writeDocumentStatus(ctx, doc, derivedStatus(ctx, documentId, settled, doc.total_minor));
}

/**
 * The references an issued document may carry, derived from its number the way A11 derives them on
 * the issuing side. A14 NEVER invents a reference: it only recognises the one the payer quoted.
 *
 * BOTH regimes are derived, because which one an invoice carries is decided by the creditor's IBAN
 * (a QR-IBAN yields QRR, a plain IBAN yields SCOR) and that IBAN can change between the issuing and
 * the paying. Recognising both costs one string comparison and means a workspace that switched
 * IBANs still settles its older bills on the reference the payer actually quoted.
 */
export function documentReferences(doc: DocRow): { kind: 'qrr' | 'scor'; value: string }[] {
  if (doc.number === null) return [];
  return [
    { kind: 'qrr', value: buildQrrReference(doc.number) },
    { kind: 'scor', value: buildScorReference(doc.number) },
  ];
}

// --- The planner: one code path behind preview and record ---------------------------------------

export interface PlannedRow {
  targetKind: AllocationTargetKind;
  targetId: string;
  number: string | null;
  currency: string;
  dueDate: string | null;
  grossMinor: number;
  paidMinor: number;
  openMinor: number;
  allocatedMinor: number;
  /** The cash consumed, in the PAYMENT's currency (equal to `allocatedMinor` when they agree). */
  paymentAmountMinor: number;
  /** The base value the document's receivable carries, and each component's share of it. */
  bookedBaseMinor: number;
  cashBaseMinor: number;
  skontoBaseMinor: number;
  skontoVatBaseMinor: number;
  writeOffBaseMinor: number;
  /** US-A14.13: the fee's share of the booked base. */
  feeBaseMinor: number;
  settlementBaseMinor: number;
  skontoMinor: number;
  skontoVatMinor: number;
  writeOffMinor: number;
  /** US-A14.13: the fee the payer's bank deducted, in the document's currency. */
  feeMinor: number;
  settlementMinor: number;
  resultingOpenMinor: number;
  resultingStatus: string;
  /**
   * K0 re-critic R2-H1: the target's own status word when the plan read it (a document's or a bill's status, a fee's
   * liveness word), the status `targetsStillHold` judges it on again under the write lock.
   */
  plannedStatus: string;
  /** The residual this row would leave, offered as a one-click write-off when within the threshold. */
  writeOffOfferedMinor: number;
  taxBaseMinor: number | null;
  taxAmountMinor: number | null;
  recognizedAt: string | null;
  skontoTaxCode: string | null;
  skontoSupplyDate: string | null;
  /** The VAT account the Skonto's own tax code designates. Null when the Skonto bears no tax. */
  skontoVatRole: AccountRole | null;
  /** D237 / A48: the account a PURCHASE Skonto reduces (`bills.skonto_account`); null takes the role (4900). */
  skontoAccount?: ResolvedAccount | null;
  /** A purchase Skonto per VAT code (A48 US-A48.3), in the base currency; absent, the one code above. */
  skontoParts?: SkontoPart[];
  /** US-A14.30: a customer's Skonto as stored when it books (`payment_skonto_part`): the parts in the document's currency. */
  salesSkontoStored?: { parts: SkontoPart[]; givenReason: string | null } | null;
  /** ERP error 7: a high Skonto on a bill without terms (`payments.skonto_check_percent`). */
  skontoWarning?: Record<string, unknown> | null;
  /** D285 wo-skonto (F3): the corrected bill's cost-centre key; the Skonto reduces each cost centre by it. */
  skontoCostCentres?: SpreadPart[];
  doc: DocRow | null;
  /** D249: the write-off's pieces (null: a write-off outside D249's scope, booked gross as before). */
  writeOffPieces: CorrectionPiece[] | null;
  writeOffVatMode: 'auto' | 'none' | null;
  writeOffReason: string | null;
  writeOffNetAccountId: string | null;
  /** D249: the recovered cash, its pieces and their base (credited back to the write-off pieces' accounts). */
  recoveryMinor: number;
  /** D342: our bank's charge beside this bill, in the payment's currency and at its rate. */
  bankChargeMinor: number;
  bankChargeBaseMinor: number;
  recoveryPieces: CorrectionPiece[];
  recoveryBaseMinor: number;
  /** D249: preview notes for this row (never a blocker). */
  correctionWarnings: string[];
  /** W23, W25: on a write-off or a Skonto of an invoice taken over, how its VAT was reported before TILL and what goes back. */
  takenOverVat?: VatReportedAnswer & { givesBackMinor: number };
  /** US-C00.H1: the item is `contactId`'s and the payer their head office. Asked again under the write lock. */
  paidByHeadOffice?: { payerId: string; contactId: string };
}

export interface PaymentLeg {
  accountId: string;
  accountNumber: string;
  accountLabel: string;
  debitMinor: number;
  creditMinor: number;
  taxCode?: string;
  supplyDate?: string;
  /** D249: the gross-split VAT of a correction piece, passed to A02 as its hint (the fixed point it accepts). */
  taxAmount?: number;
  /** D249: which correction piece this base line books (row index, kind, piece index), for its journal line id. */
  piece?: { row: number; kind: 'write_off' | 'recovery'; index: number };
  /** US-A14.30: the part of a customer's Skonto this leg books (`payment_skonto_part` reads its journal line by it). */
  skontoPart?: { row: number; index: number };
  /** D285 wo-skonto (F3): the cost centre a purchase Skonto leg reduces, the corrected bill's. */
  costCenter?: string;
  /**
   * D285 KR2 (US-A01.K31, KR-7): a leg the engine composed as a DIFFERENCE (a write-off or a recovery of the
   * receivable's residue, the realised FX difference plug). Its journal line carries the engine's difference mark, so
   * an account rule `required` never refuses or lists it. Never read from a payload: the plan sets it here only.
   */
  difference?: true;
}

export interface PaymentPlan {
  direction: PaymentDirection;
  date: string;
  amountMinor: number;
  currency: string;
  bank: ResolvedAccount;
  counterpartyKind: CounterpartyKind | null;
  counterpartyId: string | null;
  counterpartyName: string | null;
  reference: ClassifiedReference & { display: string | null };
  rows: PlannedRow[];
  onAccountMinor: number;
  onAccountBaseMinor: number;
  allocatedMinor: number;
  remainderMinor: number;
  baseAmountMinor: number;
  fx: {
    currency: string;
    baseCurrency: string;
    rate: string;
    rateAsOf: string | null;
    rateSource: string;
    rateMethod: string | null;
    baseAmountMinor: number;
    realisedDiffMinor: number;
  } | null;
  legs: PaymentLeg[];
  istVat: { baseMinor: number; taxMinor: number; recognizedAt: string } | null;
  writeOffThresholdMinor: number;
  /** US-A14.11: the receipt VAT of an `anzahlung` remainder, when `bank.anzahlung_vat` asks for it. */
  anzahlungVat: { taxCode: string; grossMinor: number; taxMinor: number } | null;
  /** A domain condition that blocks POSTING but not previewing. Null when the plan is postable. */
  blocker: Record<string, unknown> | null;
}

type PlanResult = { ok: true; plan: PaymentPlan } | { ok: false; error: Result };

/** Guard the scalar shape of a payment input. Everything here is a caller error, never a blocker. */
function guardScalars(input: RecordPaymentInput): Result | null {
  const guard =
    requireString(input.direction, 'direction') ??
    requireDate(input.date, 'date') ??
    requireString(input.bankAccountId, 'bankAccountId') ??
    optionalId(input.counterpartyId, 'counterpartyId');
  if (guard) return guard;
  if (!(PAYMENT_DIRECTIONS as readonly string[]).includes(input.direction)) {
    return err('invalid_input', { field: 'direction', allowed: [...PAYMENT_DIRECTIONS] });
  }
  if (!isPositiveMinor(input.amountMinor)) return err('invalid_input', { field: 'amountMinor' });
  const seenErr = guardSeenOpen(input.seenOpen, input.direction);
  if (seenErr) return seenErr;
  if (input.currency !== undefined && typeof input.currency !== 'string') {
    return err('invalid_input', { field: 'currency' });
  }
  if (input.counterpartyKind !== undefined && !(COUNTERPARTY_KINDS as readonly string[]).includes(input.counterpartyKind)) {
    return err('invalid_input', { field: 'counterpartyKind', allowed: [...COUNTERPARTY_KINDS] });
  }
  if (input.source !== undefined && !(PAYMENT_SOURCES as readonly string[]).includes(input.source) && !(input.source === 'settlement' && clearingScope() !== null)) {
    return err('invalid_input', { field: 'source', allowed: [...PAYMENT_SOURCES] });
  }
  if (input.onAccountMinor !== undefined && !isNonNegativeMinor(input.onAccountMinor)) {
    return err('invalid_input', { field: 'onAccountMinor' });
  }
  if (input.onAccountKind !== undefined && !(ON_ACCOUNT_KINDS as readonly string[]).includes(input.onAccountKind)) {
    return err('invalid_input', { field: 'onAccountKind', allowed: [...ON_ACCOUNT_KINDS] });
  }
  if (input.allocations !== undefined && !Array.isArray(input.allocations)) {
    return err('invalid_input', { field: 'allocations' });
  }
  for (const [i, a] of (input.allocations ?? []).entries()) {
    if (a === null || typeof a !== 'object') return err('invalid_input', { field: `allocations[${i}]` });
    if (a.recoveryMinor !== undefined && !isNonNegativeMinor(a.recoveryMinor)) {
      return err('invalid_input', { field: `allocations[${i}].recoveryMinor` });
    }
    // D249: a pure recovery settles nothing, so its `amountMinor` may be 0; something must move.
    const recovering = (a.recoveryMinor ?? 0) > 0;
    if (!(isPositiveMinor(a.amountMinor) || (recovering && a.amountMinor === 0))) {
      return err('invalid_input', { field: `allocations[${i}].amountMinor` });
    }
    if (a.writeOffVat !== undefined && !(WRITE_OFF_VAT_MODES as readonly string[]).includes(a.writeOffVat)) {
      return err('invalid_input', { field: `allocations[${i}].writeOffVat`, allowed: [...WRITE_OFF_VAT_MODES] });
    }
    if (a.writeOffNetAccountId !== undefined && (typeof a.writeOffNetAccountId !== 'string' || a.writeOffNetAccountId.length === 0)) {
      return err('invalid_input', { field: `allocations[${i}].writeOffNetAccountId` });
    }
    if (a.writeOffReason !== undefined && (typeof a.writeOffReason !== 'string' || a.writeOffReason.length > 500)) {
      return err('invalid_input', { field: `allocations[${i}].writeOffReason` });
    }
    const overriding = (a.writeOffVat !== undefined && a.writeOffVat !== 'auto') || a.writeOffNetAccountId !== undefined;
    if (overriding && (typeof a.writeOffReason !== 'string' || a.writeOffReason.trim() === '')) {
      // D172: a per-call override always carries its audited reason.
      return err('invalid_input', { field: `allocations[${i}].writeOffReason`, reason: 'override_needs_reason' });
    }
    if (overriding && (a.writeOffMinor ?? 0) === 0 && !recovering) {
      return err('invalid_input', { field: `allocations[${i}].writeOffVat`, reason: 'override_needs_a_write_off_or_recovery' });
    }
    if (a.writeOffVat === 'declare' && !recovering) {
      return err('invalid_input', { field: `allocations[${i}].writeOffVat`, reason: 'declare_only_on_a_recovery' });
    }
    const answer = vatReportedAnswerOf(a, `allocations[${i}].`);
    if (answer !== null && 'invalid' in answer) return answer.invalid;
    if (a.skontoMinor !== undefined && !isNonNegativeMinor(a.skontoMinor)) {
      return err('invalid_input', { field: `allocations[${i}].skontoMinor` });
    }
    if (a.writeOffMinor !== undefined && !isNonNegativeMinor(a.writeOffMinor)) {
      return err('invalid_input', { field: `allocations[${i}].writeOffMinor` });
    }
    if (a.skontoReason !== undefined && (typeof a.skontoReason !== 'string' || a.skontoReason.length > 500)) {
      return err('invalid_input', { field: `allocations[${i}].skontoReason` });
    }
    if (a.skontoAccountId !== undefined) {
      if (typeof a.skontoAccountId !== 'string' || a.skontoAccountId.length === 0) return err('invalid_input', { field: `allocations[${i}].skontoAccountId` });
      // D172: a per-call override always carries its audited reason.
      if (typeof a.skontoReason !== 'string' || a.skontoReason.trim() === '') return err('invalid_input', { field: `allocations[${i}].skontoReason`, reason: 'override_needs_reason' });
      if ((a.skontoMinor ?? 0) === 0) return err('invalid_input', { field: `allocations[${i}].skontoAccountId`, reason: 'override_needs_a_skonto' });
    }
    if (a.feeMinor !== undefined && !isNonNegativeMinor(a.feeMinor)) {
      return err('invalid_input', { field: `allocations[${i}].feeMinor` });
    }
    if (a.bankChargeMinor !== undefined && !isNonNegativeMinor(a.bankChargeMinor)) {
      return err('invalid_input', { field: `allocations[${i}].bankChargeMinor` });
    }
  }
  return null;
}

/**
 * The proportional Skonto VAT (MWSTG Art. 41), computed through the SAME `computeLineTax` A06 uses.
 *
 * The rate is the one the ORIGINAL supply was taxed at, so the supply date governs it (a 2023
 * straddle reverses at 7.7%, not at today's 8.1%). The DATING is separate and is the payment date:
 * Art. 41 makes the correction "im Zeitpunkt, in dem die Korrektur verbucht oder das korrigierte
 * Entgelt vereinnahmt wird", which is what puts it in A07's payment period and never reopens the
 * invoice period.
 *
 * A document whose lines carry more than one tax code is REFUSED rather than split on an averaged
 * rate: an averaged VAT reversal is a figure no line of the invoice supports.
 */
export function skontoVatFor(
  ctx: WorkspaceContext,
  doc: DocRow,
  skontoNetMinor: number,
):
  | { taxMinor: number; taxCode: string | null; supplyDate: string | null; vatRole: AccountRole | null }
  | Result {
  const lines = ctx.store.db
    // The first line is the first POSITION, stated: the date the correction is priced at is never left to the order the
    // store happens to answer in.
    .prepare('SELECT tax_code, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, id')
    .all(ctx.workspaceId, doc.id) as { tax_code: string | null; supply_date: string | null }[];
  const codes = new Set(lines.map((l) => l.tax_code ?? 'none'));
  if (codes.size > 1) {
    return err('unsupported', {
      field: 'skontoMinor',
      reason: 'skonto_mixed_tax_codes',
      documentId: doc.id,
      hint: 'A cash discount on a document mixing tax codes needs a per-rate split A14 does not model yet.',
    });
  }
  const taxCode = lines[0]?.tax_code ?? null;
  // D164: the date the document's line posted at, by the one rule, else the issue date.
  const supplyDate = (lines[0] !== undefined ? lineSupplyDate(lines[0], doc) : null) ?? doc.issue_date ?? null;
  if (taxCode === null || taxCode === 'none') {
    return { taxMinor: 0, taxCode: null, supplyDate: null, vatRole: null };
  }
  const computed = computeLineTax(ctx, {
    amountMinor: skontoNetMinor,
    amountIsGross: false,
    taxCode,
    supplyDate,
  });
  if (!computed.ok) return computed;
  const taxMinor = computed.taxMinor as number;
  const vatRole = vatRoleFor(
    computed.kind as string,
    (computed.formLine as string | null) ?? null,
    computed.deductible as boolean,
  );
  if (taxMinor !== 0 && vatRole === null) {
    return err('unsupported', {
      field: 'skontoMinor',
      reason: 'skonto_on_this_tax_code_not_modelled',
      taxCode,
      kind: computed.kind as string,
      hint: 'Bezugsteuer, Einfuhrsteuer and non-deductible input codes correct across more than one leg.',
    });
  }
  return { taxMinor, taxCode, supplyDate, vatRole };
}

/**
 * D342 (bills-skonto): a term has one or two steps. The payment earns the highest step whose day it meets; a stated reason
 * (the supplier granted it anyway) opens every step, as it opened the one window before. Every step closed: the refusal.
 *
 * `aboveTerms` judges a Skonto (gross) on `baseMinor`: what the bill asks, or, in a payment run that counts credit notes
 * (A18 US-A18.24), that less the credits that name the bill. Null: within the terms, or none are recorded.
 */
function purchaseSkontoWindow(
  ctx: WorkspaceContext,
  bill: VendorBillRow,
  paymentDate: string,
  reason: string | undefined,
): { steps: SkontoStep[]; aboveTerms: (grossMinor: number, baseMinor: number) => Result | null } | Result {
  const steps = skontoStepsOfBill(ctx, { id: bill.id, vendorId: resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id, billDate: bill.bill_date });
  // One Rappen of room, because the net and its Vorsteuer are each rounded.
  const maxOf = (some: readonly SkontoStep[], baseMinor: number): number => Math.round((baseMinor * Math.max(...some.map((s) => s.rateBp))) / 10000) + 1;
  // Critic 2511-07 F2: a run's Skonto window is decided when the run is created (`create_payment_batch` checks it
  // at the execution date, and the item row is that frozen decision). Its settlement (`mark_batch_paid`, the bank
  // inbox booking the run's line) is dated by the bank's value date, which may fall after the window: re-deciding
  // it there left a run that could never be marked paid. Every other payment is decided here, at its own date.
  const granted = inBatchSettlement() || (typeof reason === 'string' && reason.trim() !== '');
  const inTime = granted ? steps : steps.filter((s) => paymentDate <= s.untilDate);
  const closed = (step: SkontoStep): Result =>
    err('skonto_window_closed', {
      field: 'skontoMinor',
      vendorBillId: bill.id,
      untilDate: step.untilDate,
      paymentDate,
      hint: 'the Skonto window has closed: pay in full, or state skontoReason if the supplier granted it anyway',
    });
  const last = steps[steps.length - 1];
  if (last !== undefined && inTime.length === 0) return closed(last);
  return {
    steps,
    /** Above the step the day still earns and within a step that closed: the closed step is the cause. */
    aboveTerms: (grossMinor, baseMinor) => {
      if (inTime.length === 0) return null;
      const maxGrossMinor = maxOf(inTime, baseMinor);
      if (grossMinor <= maxGrossMinor) return null;
      const missed = steps.find((s) => !inTime.includes(s) && grossMinor <= maxOf([s], baseMinor));
      return missed !== undefined ? closed(missed) : err('invalid_input', { reason: 'skonto_above_terms', skontoGrossMinor: grossMinor, termsMaxMinor: maxGrossMinor });
    },
  };
}

/** A18 US-A18.24: whether a payment run may take this Skonto (gross) on `baseMinor`, or the refusal, named for the bill. */
export function runSkontoRefusal(ctx: WorkspaceContext, vendorBillId: string, grossMinor: number, baseMinor: number, date: string, reason: string | undefined): Result | null {
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId });
  const window = purchaseSkontoWindow(ctx, bill, date, reason);
  if ('ok' in window) return window;
  const refused = window.aboveTerms(grossMinor, baseMinor);
  return refused === null || refused.ok || refused.error !== 'invalid_input' ? refused : { ...refused, field: 'items.skontoMinor', vendorBillId, baseMinor };
}

/**
 * D237 / A48 (kr-pay-skonto, kr-acct-skonto-vat): the purchase Skonto of one vendor bill.
 *
 * The VAT part is computed on the NET discount at the bill's EFFECTIVE code (a corrected code counts) and its
 * supply date, through the same `computeLineTax` the bill was priced with; it lands on the bill's own Vorsteuer
 * account (1170 for Ziffer 400, 1171 for 405) in the PAYMENT's period (Art. 41: the correction is dated when the
 * reduced Entgelt is paid), which is where `buildLegs` dates every leg. A non-deductible code (Saldo, Art. 37)
 * corrects no Vorsteuer: the whole discount reduces the cost. A Bezugsteuer or import code corrects across more
 * than one leg and is refused, as on the sales side. A bill on several codes corrects each (`skontoParts`). The window comes from A40's `skonto_term` (the bill's own
 * term, else the supplier's default from the bill date); past it the Skonto is refused `skonto_window_closed`
 * unless the call states why (D172).
 */
function purchaseSkonto(
  ctx: WorkspaceContext,
  vendorBillId: string,
  skontoNetMinor: number,
  paymentDate: string,
  reason: string | undefined,
):
  | { taxMinor: number; parts: SkontoPart[]; account: ResolvedAccount | null; aboveTerms: (grossMinor: number) => Result | null; costCentres: SpreadPart[]; withoutTerms: boolean }
  | Result {
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId });
  const coding = effectiveBillCoding(ctx, bill);
  // D285 wo-skonto (F3, 17.12.2026): the Skonto reduces the cost centres the bill booked, by the bill's own key.
  const costCentres = billCostCentreKey(ctx, bill);

  const window = purchaseSkontoWindow(ctx, bill, paymentDate, reason);
  if ('ok' in window) return window;
  const { steps } = window;
  const aboveTerms = (grossMinor: number): Result | null => window.aboveTerms(grossMinor, bill.payable_minor);

  let account: ResolvedAccount | null = null;
  if (getSetting<string>(ctx, 'bills.skonto_account') !== '4900') {
    const row = ctx.store.db
      .prepare('SELECT id, number, name FROM account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, coding.expenseAccountId) as { id: string; number: string; name: string } | undefined;
    if (row !== undefined) account = { id: row.id, number: row.number, label: row.name };
  }

  const parts = skontoParts(ctx, bill, coding, skontoNetMinor);
  if (!Array.isArray(parts)) return parts;
  return { taxMinor: parts.reduce((n, p) => n + p.taxMinor, 0), parts, account, aboveTerms, costCentres, withoutTerms: steps.length === 0 };
}

/** What a payment that stands booked as Skonto on one bill. `parts` is what it wrote down; NULL on a row from before. */
export interface BookedSkonto {
  entryId: string | null;
  /** Net and Vorsteuer in the bill's currency. */
  skonto: number;
  skontoVat: number;
  parts: string | null;
}

/** One code's part of a booked Skonto, in francs, as `payment_allocation.skonto_parts` keeps it. */
export interface BookedSkontoPart {
  taxCode: string | null;
  netMinor: number;
  taxMinor: number;
}

/**
 * A booked Skonto on a bill, in francs per VAT code. The payment wrote its parts down, so nothing that changed since (the
 * VAT method, a rate, a rounding) is asked. A row from before is priced again as closely as its entry allows.
 */
export function bookedSkontoParts(ctx: WorkspaceContext, vendorBillId: string, booked: BookedSkonto): BookedSkontoPart[] | Result {
  if (booked.parts !== null) return JSON.parse(booked.parts) as BookedSkontoPart[];
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId });
  const coding = effectiveBillCoding(ctx, bill, booked.entryId);
  const net = baseShare(bill.base_payable_minor ?? bill.payable_minor, booked.skonto, bill.payable_minor);
  return partsOver(ctx, bill, coding, net, booked.entryId === null ? null : codesDeducted(ctx, bill, coding, booked, booked.entryId), true);
}

/** One VAT code's share of a purchase Skonto: its net, its Vorsteuer part and where that goes. */
export interface SkontoPart {
  netMinor: number;
  taxMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
  vatRole: AccountRole | null;
  /** A customer's Skonto: the account this part books on (`payments.skonto_account`); absent, the row's one account. */
  account?: ResolvedAccount;
  /** A customer's Skonto: the positions of the invoice's lines this part was weighed from. */
  positions?: number[];
}

/** The parts of a row's Skonto in the currency of the books, as they are booked, stored and measured: the one reading of them. */
const partsOfRow = (row: PlannedRow): SkontoPart[] =>
  row.skontoParts ?? [{ netMinor: row.skontoBaseMinor, taxMinor: row.skontoVatBaseMinor, taxCode: row.skontoTaxCode, supplyDate: row.skontoSupplyDate, vatRole: row.skontoVatRole }];

/** One rate era of an invoice whose lines carry one tax code and Leistungsdaten under different rates. */
interface SkontoRateEra {
  /** The Leistungsdatum of its first line: what the part is priced at. */
  supplyDate: string | null;
  positions: Set<number>;
  /** The net still standing on its lines. */
  netMinor: number;
}

/**
 * N41 (VAT benchmark of 26.12.2026): the rate eras a customer's Skonto lies in, in the order of the invoice's lines. Null
 * when every line was taxed at one rate, whatever their days: the Skonto is then priced once, as ever. `unattributed`: a
 * live credit note names no line, so what is left of each era is not known.
 */
function skontoRateEras(ctx: WorkspaceContext, doc: DocRow): { eras: SkontoRateEra[]; unattributed: boolean } | null | Result {
  const left = remainingInvoiceWeights(ctx, 'document', doc.id, doc);
  if (new Set(left.weights.map((l) => l.supplyDate)).size < 2) return null;
  const eras = new Map<string, SkontoRateEra & { invoicedMinor: number }>();
  for (const l of left.weights) {
    const priced = computeLineTax(ctx, { amountMinor: 10_000, amountIsGross: false, taxCode: l.taxCode, supplyDate: l.supplyDate });
    if (!priced.ok) return priced;
    // The Ziffer counts beside the rate: two rates of one code are two boxes of the return.
    const key = `${String(priced.rateBp)}|${String(priced.formLine)}`;
    const era = eras.get(key) ?? { supplyDate: l.supplyDate, positions: new Set<number>(), netMinor: 0, invoicedMinor: 0 };
    era.positions.add(l.position);
    era.netMinor += remainingNet(l);
    era.invoicedMinor += l.netMinor;
    eras.set(key, era);
  }
  if (eras.size < 2) return null;
  const all = [...eras.values()];
  const standing = all.filter((e) => e.netMinor > 0);
  return {
    // Nothing left on any line: weighed as invoiced, and the bound on the open amount says what is wrong with the Skonto.
    eras: standing.length > 0 ? standing : all.map((e) => ({ ...e, netMinor: Math.max(0, e.invoicedMinor) })),
    unattributed: left.why.includes('credit_unattributed'),
  };
}

/** The most net (in Rappen) a Skonto over several accounts moves between two of them to keep one rounding of its VAT. */
const SKONTO_SHIFT_MAX_MINOR = 50;

/**
 * A customer's Skonto of `netMinor` on `date`: its VAT (`skontoVatFor`) and, where it does not book whole on the discount
 * account, its parts per account (`payments.skonto_account`, `skontoAccount.ts`). One account keeps the one rounding of
 * the tax; several are each taxed alone, as A02's gate recomputes every tagged line, and their taxes sum to the figure.
 * Lines in two rate eras (`payments.skonto_rate_eras`): the Skonto is shared over the eras first, each at its own rate.
 * Every reader of a customer Skonto's VAT (booking, preview, proposal, the base of an earlier payment) calls this.
 */
export function salesSkonto(
  ctx: WorkspaceContext,
  doc: DocRow,
  netMinor: number,
  date: string,
  /** The call's own account for the whole Skonto (`skontoAccountId`, already checked). */
  given: ResolvedAccount | null = null,
): SalesSkonto | Result {
  const vat = skontoVatFor(ctx, doc, netMinor);
  if ('ok' in vat) return vat;
  const discount = resolveRole(ctx, 'salesSkonto');
  if (isRejection(discount)) return discount;
  const split = vat.taxCode === null ? null : skontoRateEras(ctx, doc);
  if (split === null) return skontoAtOneRate(ctx, doc, netMinor, date, given, vat, discount, null);
  if ('ok' in split) return split;
  // N41: the lines lie in two rate eras. Never the first line's rate for all: each era's part is taxed at its own.
  if (split.eras.length > 1 && getSetting<string>(ctx, 'payments.skonto_rate_eras') === 'refuse') {
    return err('unsupported', {
      field: 'skontoMinor',
      reason: 'skonto_mixed_rate_eras',
      documentId: doc.id,
      setting: 'payments.skonto_rate_eras',
      hint: 'The lines of this invoice were taxed at different VAT rates. payments.skonto_rate_eras = split shares the Skonto over them.',
    });
  }
  const nets = splitLargestRemainder(netMinor, split.eras.map((e) => e.netMinor));
  const parts: SkontoPart[] = [];
  const why: string[] = [];
  const regime: string[] = split.unattributed && split.eras.length > 1 ? ['credit_unattributed'] : [];
  for (const [i, era] of split.eras.entries()) {
    const net = nets[i] as number;
    if (net <= 0) continue;
    const computed = computeLineTax(ctx, { amountMinor: net, amountIsGross: false, taxCode: vat.taxCode, supplyDate: era.supplyDate });
    if (!computed.ok) return computed;
    const taxMinor = computed.taxMinor as number;
    const role = vatRoleFor(computed.kind as string, (computed.formLine as string | null) ?? null, computed.deductible as boolean);
    const own = { taxMinor, taxCode: vat.taxCode, supplyDate: era.supplyDate, vatRole: role };
    const booked = skontoAtOneRate(ctx, doc, net, date, given, own, discount, era.positions);
    if ('ok' in booked) return booked;
    // Always as parts, one on the discount account too: a later reader takes the stored rows, not the first line's rate.
    parts.push(...(booked.parts ?? [{ netMinor: net, ...own, vatRole: taxMinor === 0 ? null : role, account: discount, positions: [...era.positions] }]));
    for (const w of booked.why) if (!why.includes(w)) why.push(w);
    for (const r of booked.regime) if (!regime.includes(r)) regime.push(r);
  }
  return { ...vat, supplyDate: parts[0]?.supplyDate ?? vat.supplyDate, taxMinor: parts.reduce((n, p) => n + p.taxMinor, 0), parts, why, regime };
}

interface SalesSkonto {
  taxMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
  vatRole: AccountRole | null;
  parts: SkontoPart[] | undefined;
  why: string[];
  regime: string[];
}

/** A Skonto (or its part in one rate era, `only` its lines) taxed at the one rate of `vat`, over the accounts it books on. */
function skontoAtOneRate(
  ctx: WorkspaceContext,
  doc: DocRow,
  netMinor: number,
  date: string,
  given: ResolvedAccount | null,
  vat: { taxMinor: number; taxCode: string | null; supplyDate: string | null; vatRole: AccountRole | null },
  discount: ResolvedAccount,
  only: ReadonlySet<number> | null,
): SalesSkonto | Result {
  const plan = planSkontoAccounts(ctx, doc, netMinor, date, discount, vat, given, only);
  const whole = plan.parts.length === 1;
  if (whole && (plan.parts[0] as { account: ResolvedAccount }).account.id === discount.id) return { ...vat, parts: undefined, why: plan.why, regime: plan.regime };
  const seen = new Map<number, number | Result>();
  const taxOf = (net: number): number | Result => {
    if (vat.taxCode === null || net === 0) return 0;
    const known = seen.get(net);
    if (known !== undefined) return known;
    const computed = computeLineTax(ctx, { amountMinor: net, amountIsGross: false, taxCode: vat.taxCode, supplyDate: vat.supplyDate });
    const tax = computed.ok ? (computed.taxMinor as number) : computed;
    seen.set(net, tax);
    return tax;
  };
  const nets = plan.parts.map((p) => p.netMinor);
  const taxes: number[] = [];
  for (const net of nets) {
    const t = whole ? vat.taxMinor : taxOf(net);
    if (typeof t !== 'number') return t;
    taxes.push(t);
  }
  // ONE FUNCTION FOR EVERY READER. Each part is taxed alone (A02's gate recomputes every tagged line, so a part's tax
  // cannot be bent), and the VAT of the Skonto IS the sum of its parts: the proposal (`skontoNetForGross`), the preview
  // and the booking read it here; the open amount and the base of an earlier payment (`nonCashBaseMinor`) read the
  // parts the booking stored (`payment_skonto_part`). None of them can be a Rappen apart from the booking.
  //
  // Two parts of 5.00 carry 0.41 each where 10.00 carries 0.81, and a customer deducts 10.81. So where the parts' own
  // roundings miss the one rounding of the whole, net moves between two parts, as little as does it and at most
  // SKONTO_SHIFT_MAX_MINOR, in a fixed order (the same split every time it is worked out again). The parts still sum to
  // the Skonto. Where no such move exists (a Skonto of a few Rappen), the sum of the parts stands and is what everybody reads.
  for (let round = 0; round < plan.parts.length && !whole; round += 1) {
    const diff = taxes.reduce((n, t) => n + t, 0) - vat.taxMinor;
    if (diff === 0) break;
    let moved = false;
    search: for (let k = 1; k <= SKONTO_SHIFT_MAX_MINOR; k += 1) {
      for (let from = 0; from < nets.length; from += 1) {
        if ((nets[from] as number) - k <= 0) continue;
        for (let to = 0; to < nets.length; to += 1) {
          if (from === to) continue;
          // A part never takes more net than is left of its account's lines (an activity must not go below zero).
          const cap = (plan.parts[to] as { leftMinor?: number }).leftMinor;
          if (cap !== undefined && (nets[to] as number) + k > cap) continue;
          const a = taxOf((nets[from] as number) - k);
          const b = taxOf((nets[to] as number) + k);
          if (typeof a !== 'number' || typeof b !== 'number') continue;
          if (a + b - (taxes[from] as number) - (taxes[to] as number) !== -Math.sign(diff)) continue;
          nets[from] = (nets[from] as number) - k;
          nets[to] = (nets[to] as number) + k;
          taxes[from] = a;
          taxes[to] = b;
          moved = true;
          break search;
        }
      }
    }
    if (!moved) break;
  }
  const parts: SkontoPart[] = plan.parts.map((p, i) => ({
    netMinor: nets[i] as number,
    taxMinor: taxes[i] as number,
    taxCode: vat.taxCode,
    supplyDate: vat.supplyDate,
    vatRole: (taxes[i] as number) === 0 ? null : vat.vatRole,
    account: p.account,
    positions: p.positions,
  }));
  return { ...vat, taxMinor: parts.reduce((n, p) => n + p.taxMinor, 0), parts, why: plan.why, regime: plan.regime };
}

/**
 * A row from before `skonto_parts`: the codes its payment deducted VAT on for this bill, read off the entry. That names the
 * codes of all its bills, so the allocation's own VAT says whether this bill was among them, unless the Skonto is too
 * small to carry any in the bill's currency. VAT there means the whole bill deducted.
 */
function codesDeducted(ctx: WorkspaceContext, bill: VendorBillRow, coding: EffectiveBillCoding, booked: BookedSkonto, entryId: string): ReadonlySet<string> {
  const tagged = ctx.store.db
    .prepare('SELECT DISTINCT l.tax_code AS code FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.id = ? AND l.tax_code IS NOT NULL')
    .all(ctx.workspaceId, entryId) as { code: string }[];
  const codes = new Set(tagged.map((l) => l.code));
  if (codes.size === 0) return codes;
  // The bill deducted, so all its codes did: one whose share rounded to nothing left no line to read it off.
  if (booked.skontoVat !== 0) return new Set([...codes, coding.taxCode ?? 'none', ...storedLines(ctx, bill.id).map((l) => l.tax_code)]);
  const inItsCurrency = partsOver(ctx, bill, coding, booked.skonto, codes, true);
  return Array.isArray(inItsCurrency) && inItsCurrency.every((p) => p.taxMinor === 0) ? codes : new Set();
}

/**
 * The net Skonto over the bill's VAT codes (A48 US-A48.3). A bill on one code is one part; a bill whose lines carry
 * several is shared by what each code booked as cost (`shareByKey`), ONE rounding of the tax per code. Lines without a
 * deductible VAT weigh with their gross, because that is their cost.
 */
function skontoParts(ctx: WorkspaceContext, bill: VendorBillRow, coding: EffectiveBillCoding, netMinor: number): SkontoPart[] | Result {
  return partsOver(ctx, bill, coding, netMinor, null, false);
}

/** `skontoParts` with the codes that deduct given (`null`: today's VAT method says it). */
function partsOver(ctx: WorkspaceContext, bill: VendorBillRow, coding: EffectiveBillCoding, netMinor: number, deducted: ReadonlySet<string> | null, stands: boolean): SkontoPart[] | Result {
  const supplyDate = bill.supply_date ?? bill.bill_date;
  const price = (code: string | null, minor: number): SkontoPart | Result => {
    const untaxed: SkontoPart = { netMinor: minor, taxMinor: 0, taxCode: null, supplyDate: null, vatRole: null };
    if (code === null || code === 'none') return untaxed;
    const computed = computeLineTax(ctx, { amountMinor: minor, amountIsGross: false, taxCode: code, supplyDate });
    if (!computed.ok) return computed;
    const kind = computed.kind as string;
    const deducts = deducted === null ? computed.deductible === true : deducted.has(code);
    if (kind === 'input' && !deducts) return untaxed;
    const vatRole = vatRoleFor(kind, (computed.formLine as string | null) ?? null, deducts);
    if (vatRole === null || (vatRole !== 'inputVat' && vatRole !== 'inputVatInvestment')) {
      return err('unsupported', {
        field: 'skontoMinor',
        reason: 'skonto_on_this_tax_code_not_modelled',
        taxCode: code,
        kind,
        hint: 'Bezugsteuer and Einfuhrsteuer correct across more than one leg: book the reduction as a supplier credit note',
      });
    }
    return { netMinor: minor, taxMinor: computed.taxMinor as number, taxCode: code, supplyDate, vatRole };
  };
  if (coding.taxCode !== 'mixed') {
    const one = price(coding.taxCode, netMinor);
    return 'ok' in one ? one : [one];
  }
  // A credit note already took part of a code back, and a Skonto stores one sum for all codes: together they could give a
  // code more than it booked (critic on 87624a1e7, S1). So such a bill takes one or the other, never both.
  // `stands`: a payment that stands is priced again, and a credit written since changes nothing about it.
  const credit = stands
    ? undefined
    : (ctx.store.db
        .prepare("SELECT id FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status = 'posted' LIMIT 1")
        .get(ctx.workspaceId, bill.id) as { id: string } | undefined);
  if (credit !== undefined) {
    return err('unsupported', { field: 'skontoMinor', reason: 'credit_on_several_codes', vendorBillId: bill.id, vendorCreditId: credit.id, hint: 'this bill has several VAT codes and a credit note: book the Skonto as a supplier credit note per code' });
  }
  const weights = new Map<string, number>();
  for (const line of storedLines(ctx, bill.id)) {
    const code = line.tax_code;
    const probe = price(code, 10_000);
    if ('ok' in probe) return probe;
    weights.set(code, (weights.get(code) ?? 0) + (probe.taxCode === null ? line.gross_minor : line.net_minor));
  }
  // A code whose discount lines outweigh its goods has no cost left to reduce, and guessing one would move VAT.
  if ([...weights.values()].some((w) => w < 0) || ![...weights.values()].some((w) => w > 0)) {
    return err('unsupported', { field: 'skontoMinor', reason: 'skonto_on_mixed_codes', vendorBillId: bill.id, hint: 'one VAT code of this bill has no cost left: book the Skonto as a supplier credit note per code' });
  }
  const shares = shareByKey(netMinor, [...weights.values()]);
  const parts: SkontoPart[] = [];
  for (const [i, code] of [...weights.keys()].entries()) {
    const share = shares[i] as number;
    if (share === 0) continue;
    const part = price(code, share);
    if ('ok' in part) return part;
    parts.push(part);
  }
  return parts;
}

/**
 * D237 / A48 (kr-pay-skonto in a run): the Vorsteuer part of a purchase Skonto, for A18 to size the transfer
 * (open amount less the net discount less this) before it plans the item. The same function the payment uses.
 */
export function purchaseSkontoVatMinor(
  ctx: WorkspaceContext,
  vendorBillId: string,
  skontoNetMinor: number,
  paymentDate: string,
  reason?: string,
): number | Result {
  const bought = purchaseSkonto(ctx, vendorBillId, skontoNetMinor, paymentDate, reason);
  return 'ok' in bought ? bought : bought.taxMinor;
}

/**
 * What a Skonto of `skontoNetMinor` takes off the bill's Vorsteuer, whatever day it is and however many codes the bill
 * has: the figure its settlement will book. For a planned run item, whose Skonto was already allowed (A49 over_credit).
 */
export function plannedSkontoVatMinor(ctx: WorkspaceContext, vendorBillId: string, skontoNetMinor: number): number {
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return 0;
  const parts = skontoParts(ctx, bill, effectiveBillCoding(ctx, bill), skontoNetMinor);
  return Array.isArray(parts) ? parts.reduce((n, p) => n + p.taxMinor, 0) : 0;
}

/**
 * The plan of a payment that is made on a later day (a payment run). The rate of that day does not exist yet, so a rate
 * missing only for that reason is no refusal: today's stands in for it here, and the booking takes that day's own.
 */
function planAhead(ctx: WorkspaceContext, input: RecordPaymentInput): PlanResult {
  const planned = planPayment(ctx, input);
  const today = bookToday(ctx);
  if (planned.ok || planned.error.ok || planned.error.error !== 'needs_fx_rate' || (input.date as string) <= today) return planned;
  const now = resolveFxRate(ctx, { currency: input.currency ?? baseCurrencyOf(ctx), date: today });
  return now.ok ? planPayment(ctx, { ...input, fxRate: now.resolved.rate }) : planned;
}

/** A plan's refusal (a caller error or a blocker) as the Result `record_payment` would answer, or null. */
export function planRefusal(ctx: WorkspaceContext, input: RecordPaymentInput): Result | null {
  const planned = planAhead(ctx, input);
  if (!planned.ok) return planned.error;
  if (planned.plan.blocker !== null) return err(String(planned.plan.blocker.code), planned.plan.blocker);
  return null;
}

/**
 * Everything that would refuse this payment, or null: its plan, then its POSTING, asked with the lines the payment
 * would book and without writing. A plan alone is not enough where money leaves before the payment is booked (a payment
 * run): a VAT code switched off or a cost centre rule refuses only at the posting, when the bank has already paid.
 */
export function settlementRefusal(ctx: WorkspaceContext, input: RecordPaymentInput): Result | null {
  const planned = planAhead(ctx, input);
  if (!planned.ok) return planned.error;
  if (planned.plan.blocker !== null) return err(String(planned.plan.blocker.code), planned.plan.blocker);
  const posting = previewPostingLines(ctx, { date: planned.plan.date, source: 'payment', lines: toLineInputs(planned.plan.legs) });
  return posting.ok ? null : posting.error;
}

/**
 * The paid-portion VAT stamp (US-A14.5, MWSTG Art. 39 Ist timing).
 *
 * ONE round, on the tax, taken proportionally from the document's own booked VAT rather than
 * recomputed from a rate: A07 reads the STORED figure, so the split must reconcile to the document
 * it came from, and the base is then the remainder of the cash so that base + tax == the cash
 * received exactly. Half of a gross 1'081.00 is 540.50, and 540.50 splits into base 500.00 and tax
 * 40.50 with nothing lost.
 */
function istVatSplit(doc: DocRow, cashMinor: number): { baseMinor: number; taxMinor: number } {
  if (doc.total_minor <= 0 || doc.tax_minor === 0) return { baseMinor: cashMinor, taxMinor: 0 };
  const taxMinor = roundHalfAwayFromZero(doc.tax_minor * cashMinor, doc.total_minor);
  return { baseMinor: cashMinor - taxMinor, taxMinor };
}

/** D249: the blocker that names why a correction is not automatic, beside the booking it would make. */
function needsDecision(
  ctx: WorkspaceContext,
  target: Pick<SettlementTarget, 'kind' | 'id' | 'number'>,
  kind: 'write_off' | 'skonto' | 'recovery',
  why: string[],
  date: string,
  more: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    code: 'write_off_vat_needs_decision',
    [idFieldFor(target.kind)]: target.id,
    number: target.number,
    correction: kind,
    why,
    // The accounts `writeOffNetAccountId` accepts on this date, so a surface offers no dead end (code critic F6).
    acceptedAccountIds: overrideAccountIds(ctx, date),
    hint: "state writeOffVat 'none' or writeOffNetAccountId, each with writeOffReason, or correct the cause the why names",
    ...more,
  };
}

/** How the VAT of invoices taken over was reported before TILL: asked on each, one answer for all, or not asked. */
export const TAKEN_OVER_VAT_REPORTED_KEY = 'payments.taken_over_vat_reported';

/** Ends the trial of a correction; its transaction never commits. */
class TrialDone {
  constructor(public readonly result: ReturnType<typeof measureGiveBack>) {}
}

/** What the write-off and the Skonto of `row` would give back: its legs posted for a trial, TILL's own return read, everything thrown away. */
function trialOfCorrection(ctx: WorkspaceContext, parts: readonly TaggedPart[], date: string): ReturnType<typeof measureGiveBack> {
  try {
    ctx.store.discardingChanges(() =>
      ctx.store.tx(() => {
        throw new TrialDone(measureGiveBack(ctx, date, () => postCorrectionAlone(ctx, parts, date)));
      }),
    );
  } catch (e) {
    if (e instanceof TrialDone) return e.result;
    throw e;
  }
  return { refused: err('internal_error', { reason: 'the trial posting answered nothing' }) };
}

/** The corrections by themselves: each part that carries a code, and its VAT, against the receivable. */
function postCorrectionAlone(ctx: WorkspaceContext, parts: readonly TaggedPart[], date: string): Result {
  const receivable = resolveRole(ctx, 'receivable');
  if (isRejection(receivable)) return receivable;
  const lines: LineInput[] = [];
  let gross = 0;
  const skonto = resolveRole(ctx, 'salesSkonto');
  if (isRejection(skonto)) return skonto;
  for (const p of parts) {
    const side = p.owed ? 'credit' : 'debit';
    const net: LineInput = { account: p.account?.id ?? skonto.id, [side]: p.baseNetMinor, taxCode: p.taxCode, taxAmount: p.baseTaxMinor };
    if (p.supplyDate !== null) net.supplyDate = p.supplyDate;
    carryTaxCode(net);
    markDifferenceLine(net);
    lines.push(net);
    if (p.baseTaxMinor > 0 && p.vatRole !== null) {
      const vat = resolveRole(ctx, p.vatRole);
      if (isRejection(vat)) return vat;
      lines.push({ account: vat.id, [side]: p.baseTaxMinor });
    }
    gross += (p.owed ? -1 : 1) * (p.baseNetMinor + p.baseTaxMinor);
  }
  if (gross !== 0) lines.push({ account: receivable.id, ...(gross > 0 ? { credit: gross } : { debit: -gross }) });
  return postEvent(ctx, 'payment received', {
    date,
    source: 'payment',
    description: 'Entgeltsminderung, Probe',
    idempotencyKey: JSON.stringify(['write_off_trial', ctx.ids.next('trial')]),
    lines,
  });
}

/** The invoice's lines, each with the day its supply counts for. */
const takenOverLinesOf = (ctx: WorkspaceContext, doc: DocRow): TakenOverLine[] =>
  (ctx.store.db
    .prepare('SELECT position, line_total_minor, tax_code, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? AND COALESCE(optional, 0) = 0 ORDER BY position')
    .all(ctx.workspaceId, doc.id) as { position: number; line_total_minor: number; tax_code: string | null; supply_date: string | null }[]
  ).map((l) => ({ position: l.position, netMinor: l.line_total_minor, taxCode: l.tax_code, supplyDate: lineSupplyDate(l, doc) ?? doc.issue_date }));

/** A part of a correction that a VAT return reads. `account` null: the role's Skonto account. `owed`: a recovery, its VAT is owed again. */
type TaggedPart = Pick<CorrectionPiece, 'supplyDate' | 'vatRole' | 'baseNetMinor' | 'baseTaxMinor'> & { account: ResolvedAccount | null; taxCode: string; owed: boolean; skonto?: true };

/**
 * The write-off's pieces and the customer's Skonto, as far as they carry a tax code. A recovery only where it `declare`s VAT
 * that its write-off left out: any other mirrors a write-off that was asked itself.
 */
function taggedParts(row: PlannedRow, declares: boolean): TaggedPart[] {
  const tagged = (pieces: readonly CorrectionPiece[], owed: boolean): TaggedPart[] => pieces.filter((p) => p.vatBooked && p.baseNetMinor > 0).map((p) => ({ ...p, taxCode: p.taxCode as string, owed }));
  const parts = [...tagged(row.writeOffPieces ?? [], false), ...(declares ? tagged(row.recoveryPieces, true) : [])];
  // The Skonto as `buildLegs` books it: one part per account and rate era where it is split, else the one on the role's account.
  if (row.skontoBaseMinor > 0) {
    for (const s of partsOfRow(row)) {
      if (s.taxCode === null || s.netMinor === 0) continue;
      parts.push({ account: s.account ?? row.skontoAccount ?? null, taxCode: s.taxCode, supplyDate: s.supplyDate, vatRole: s.vatRole, baseNetMinor: s.netMinor, baseTaxMinor: s.taxMinor, owed: false, skonto: true });
    }
  }
  return parts;
}

/** Who said how the VAT was reported: the call, else the company (`payments.taken_over_vat_reported`). */
function correctionAnswer(ctx: WorkspaceContext, stated: AllocationInput | undefined): VatReportedAnswer | null | 'not_asked' {
  const own = vatReportedAnswerOf(stated ?? {});
  if (own !== null) return own as VatReportedAnswer;
  const mode = getSetting<string>(ctx, TAKEN_OVER_VAT_REPORTED_KEY);
  return mode === 'as_invoiced' ? { how: 'as_invoiced', saldoRateBp: null } : mode === 'not_asked' ? 'not_asked' : null;
}

/**
 * W23, W25: the write-off or the Skonto of an invoice TAKEN OVER gives VAT back that was reported before TILL, by a method TILL does not know.
 * So the person says how it was reported, and the VAT goes back only when that is the amount TILL's own return would take
 * off. A difference up to the company's own small-difference limit asks nothing, and neither does a correction without VAT.
 * Under received consideration nobody is asked: TILL has no such return yet, so there is nothing to measure against.
 */
function takenOverVatBlocker(ctx: WorkspaceContext, input: RecordPaymentInput, rows: readonly PlannedRow[]): Record<string, unknown> | null {
  for (const [index, row] of rows.entries()) {
    const { doc } = row;
    if (doc === null || row.targetKind !== 'document' || !isTakenOver(doc)) continue;
    const stated = input.allocations?.[index];
    const declares = stated?.writeOffVat === 'declare' && row.recoveryPieces.length > 0;
    const parts = taggedParts(row, declares);
    if (parts.length === 0 || methodOn(ctx, input.date).timing === 'ist') continue;
    const answer = correctionAnswer(ctx, stated);
    if (answer === 'not_asked') continue;
    // The limit holds for the company's one answer too: the bank books such a difference by itself and could not answer.
    if (stated?.vatReported === undefined && ((stated?.writeOffVat === 'none' ? 0 : row.writeOffMinor) + row.skontoMinor + row.skontoVatMinor + (declares ? row.recoveryMinor : 0) <= writeOffThresholdOf(ctx) || !vatReportedNeeded(ctx))) continue;
    // A Skonto is named first: its way out is another one, and it stays when the write-off beside it goes without VAT.
    const what = declares ? 'recovery' : parts.some((p) => p.skonto === true) ? 'skonto' : 'write_off';
    const blocked = (why: string, hint: string, more: Record<string, unknown> = {}) =>
      needsDecision(ctx, { kind: row.targetKind, id: row.targetId, number: row.number }, what, [why], input.date, { hint, acceptedAccountIds: [], ...more });
    // A Skonto has no booking without VAT; the same amount written off has one.
    const withoutVat = declares ? "Or leave writeOffVat out: the recovery books without VAT, and the VAT is corrected with the ESTV the way it was reported." : `Or book it without VAT (${row.skontoMinor > 0 ? 'the Skonto with its VAT as writeOffMinor, with ' : ''}writeOffVat 'none' and writeOffReason) and correct the VAT with the ESTV the way it was reported.`;
    const classes = takenOverClasses(ctx, doc, takenOverLinesOf(ctx, doc));
    if ('refusal' in classes) {
      const { invoiceVatMinor, computedVatMinor } = classes.refusal as { invoiceVatMinor?: number; computedVatMinor?: number };
      return blocked('vat_not_clear', `the VAT on the invoice is not what its lines give. ${withoutVat}`, { ...(invoiceVatMinor === undefined ? {} : { invoiceVatMinor, computedVatMinor }) });
    }
    const ask = () =>
      blocked(
        'vat_reported_needed',
        `how was the VAT of this invoice reported to the ESTV before TILL? as_invoiced: the VAT that stands on it. none: it was not reported. saldo: its amount with VAT at a Saldo rate, with vatReportedSaldoRateBp. Ask the person or read the old VAT return, never guess. ${withoutVat} One answer for every invoice taken over: the setting ${TAKEN_OVER_VAT_REPORTED_KEY}.`,
        { field: 'vatReported', allowed: [...VAT_REPORTED], settingKey: TAKEN_OVER_VAT_REPORTED_KEY },
      );
    const invoicedVatMinor = parts.reduce((n, p) => n + (p.owed ? -1 : 1) * p.baseTaxMinor, 0);
    // Asked before anything is tried out: a person who may only read sees the question too.
    if (answer === null && invoicedVatMinor !== 0) return ask();
    const trial = trialOfCorrection(ctx, parts, input.date);
    if ('refused' in trial) return { ...trial.refused, code: (trial.refused as { error?: string }).error };
    if ('stop' in trial) return blocked(trial.stop, `TILL cannot say what its own VAT return would take off. ${withoutVat}`, trial.cause === undefined ? {} : { cause: trial.cause });
    if (invoicedVatMinor === 0 && trial.measure.givesBackMinor === 0) continue;
    if (answer === null) return ask();
    // The refusal names neither TILL's amount nor its rate: an answer picked because it fits would give back tax never reported.
    if (!answerFits(answer, trial.measure, invoicedVatMinor)) {
      return blocked('vat_reported_differs', `reported that way, the VAT is not what TILL's own return would take off. Do not try another answer to make it fit. ${withoutVat}`, { vatReported: answer.how });
    }
    row.takenOverVat = { how: answer.how, saldoRateBp: answer.saldoRateBp, givesBackMinor: trial.measure.givesBackMinor };
  }
  return null;
}

/** D249: the invoice a booked Mahngebühr chases (its D69 weights come from that invoice's lines). */
function feeInvoiceOf(ctx: WorkspaceContext, dunningItemId: string): DocRow | null {
  const row = ctx.store.db
    .prepare('SELECT document_id FROM dunning_item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, dunningItemId) as { document_id: string } | undefined;
  return row === undefined ? null : readDocRow(ctx, row.document_id) ?? null;
}

/**
 * Build the plan. `excludePaymentId` lets `allocatePayment` re-plan a payment that already exists
 * without counting its own earlier allocations twice.
 * `withoutTrial` leaves out the question about an invoice taken over, whose answer is measured by a trial posting: a list
 * that only reads takes no lock and needs no right to post.
 */
export function planPayment(
  ctx: WorkspaceContext,
  input: RecordPaymentInput,
  options: { excludePaymentId?: string; existingAllocatedMinor?: number; withoutTrial?: boolean } = {},
): PlanResult {
  const scalarErr = guardScalars(input);
  if (scalarErr) return { ok: false, error: scalarErr };

  const direction = input.direction as PaymentDirection;
  const base = baseCurrencyOf(ctx);
  const currency = input.currency ?? base;

  // §H-FX: the rate comes from the ONE rate surface (`resolveFxRate`), never from a second
  // mechanism of A14's own. A base-currency payment resolves to 1 without a lookup, so nothing
  // about a CHF payment in a CHF workspace changes. A foreign payment with no admissible rate is
  // REFUSED with `needs_fx_rate` naming the pair and the date, never converted at a guess.
  const rateResult = resolveFxRate(ctx, {
    currency,
    date: input.date,
    ...(input.fxRate !== undefined ? { explicitRate: input.fxRate } : {}),
  });
  if (!rateResult.ok) return { ok: false, error: rateResult };
  const fx = rateResult.resolved;

  const bank = resolveBankAccount(ctx, input.bankAccountId);
  if (isRejection(bank)) return { ok: false, error: bank };

  // The counterparty (spec defect 1's fix). Validated in THIS workspace: a foreign contact and a
  // nonexistent one get the same rejection, so no id is probeable across tenants (§H-TENANT).
  let counterpartyKind: CounterpartyKind | null =
    (input.counterpartyKind as CounterpartyKind | undefined) ?? null;
  let counterpartyId: string | null = input.counterpartyId ?? null;
  let counterpartyName: string | null = null;
  if (counterpartyId !== null) {
    const contact = ctx.store.db
      .prepare('SELECT id, name, party_role, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, counterpartyId) as
      | { id: string; name: string; party_role: string; merged_into_id: string | null }
      | undefined;
    if (contact === undefined) {
      return { ok: false, error: err('invalid_reference', { field: 'counterpartyId' }) };
    }
    // A MERGE TOMBSTONE IS REFUSED, not silently redirected, and it is the one contact read in this
    // module that must not resolve. A14 freezes `counterparty_id` the moment the payment posts, so a
    // reference written here is unfixable for the life of the row: accepting a retired id would mint
    // the very split the read-side resolver then has to paper over forever. Naming the survivor lets
    // the caller retry against the id that is actually live, and `preview_payment` refuses identically
    // so the preview cannot promise a booking the record then declines.
    if (contact.merged_into_id !== null) {
      return {
        ok: false,
        error: err('counterparty_merged', {
          field: 'counterpartyId',
          counterpartyId,
          survivorId: resolveContactRef(ctx, counterpartyId)?.id ?? contact.merged_into_id,
        }),
      };
    }
    counterpartyName = contact.name;
    if (counterpartyKind === null) {
      counterpartyKind = contact.party_role === 'vendor' ? 'supplier' : 'customer';
    }
  }

  const reference = classifyReference(input.reference);
  const thresholdMinor = writeOffThresholdOf(ctx);
  const timing = vatTimingOf(ctx, input.date);

  const rows: PlannedRow[] = [];
  let allocatedMinor = 0;
  let blocker: Record<string, unknown> | null = null;
  const seen = new Set<string>();
  // The SIDE (receivable 1100 vs payable 2000) the first allocation put this payment on. X1 below
  // compares counterparties only WITHIN one side; a row that flips the side is a mixed-target call,
  // diagnosed by `mixed_allocation_targets` after the loop, and X1 must not preempt that.
  let establishedSide: 'receivable' | 'payable' | null = null;

  for (const [i, a] of (input.allocations ?? []).entries()) {
    // Naming a `vendorBillId` or a `dunningItemId` IMPLIES the kind, so the two cannot disagree; an
    // explicit `targetKind` that contradicts the field it was passed with is refused rather than
    // silently preferred.
    const impliedKind =
      a.vendorBillId !== undefined ? 'vendor_bill' : a.dunningItemId !== undefined ? 'dunning_fee' : 'document';
    const targetKind = (a.targetKind ?? impliedKind) as AllocationTargetKind;
    if (!(ALLOCATION_TARGET_KINDS as readonly string[]).includes(targetKind)) {
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].targetKind` }) };
    }
    if (a.vendorBillId !== undefined && targetKind !== 'vendor_bill') {
      return {
        ok: false,
        error: err('invalid_input', {
          field: `allocations[${i}].targetKind`,
          reason: 'vendor_bill_id_with_document_kind',
        }),
      };
    }
    if (a.dunningItemId !== undefined && targetKind !== 'dunning_fee') {
      return {
        ok: false,
        error: err('invalid_input', {
          field: `allocations[${i}].targetKind`,
          reason: 'dunning_item_id_with_document_kind',
        }),
      };
    }
    const targetId = a.targetId ?? a.documentId ?? a.vendorBillId ?? a.dunningItemId;
    if (typeof targetId !== 'string' || targetId.length === 0) {
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].documentId` }) };
    }
    if (seen.has(`${targetKind}:${targetId}`)) {
      return {
        ok: false,
        error: err('invalid_input', { field: `allocations[${i}].documentId`, reason: 'duplicate_target' }),
      };
    }
    seen.add(`${targetKind}:${targetId}`);

    const target = readTarget(ctx, targetKind, targetId);
    if (target === undefined) {
      return { ok: false, error: err('not_found', { [idFieldFor(targetKind)]: targetId }) };
    }
    const doc = target.doc;

    // D237 (kr-pay-double, Fehler): a bill that sits in a live (draft or generated) payment run is paid BY
    // that run. A payment or an allocation beside it paid the bill twice, once by hand and once by the
    // bank executing the file. Refused naming the run; only the run's own settlement passes
    // (`runAsBatchSettlement`, entered by `mark_batch_paid`).
    if (targetKind === 'vendor_bill' && !inBatchSettlement()) {
      const run = liveRunOfBill(ctx, targetId);
      if (run !== null) {
        return {
          ok: false,
          error: err('bill_in_payment_run', {
            field: `allocations[${i}].vendorBillId`,
            vendorBillId: targetId,
            batchId: run,
            hint: 'this bill is paid by its payment run: mark the run paid, or take the bill out of the run (remove_payment_batch_item) or discard the run first',
          }),
        };
      }
    }

    // The side this row books to. The first row anchors the payment's side; a later row on the OTHER
    // side is a mixed receivable/payable call, and that structural target-type mismatch is the more
    // specific diagnosis than "two counterparties" (a mixed call trivially has two, one per side). So
    // X1 declines to fire on a side-flipping row and lets `mixed_allocation_targets` (after the loop)
    // own the refusal. Within ONE side, X1 is unweakened: same side, different debtor still refuses
    // here. Nothing is written either way, so deferring the code is safe (P7).
    const rowSide: 'receivable' | 'payable' = targetKind === 'vendor_bill' ? 'payable' : 'receivable';
    const mixesSide = establishedSide !== null && rowSide !== establishedSide;
    if (establishedSide === null) {
      establishedSide = rowSide;
    }

    // X1 (D80, remediated per the guards critic's F2, docs/critique/a14-guards-critic.md on branch
    // claude/a14-guards-critic, commit c108986): ONE INCOMING PAYMENT MAY SETTLE ONLY ONE DEBTOR'S
    // POSITIONS, checked against the counterparty IN FORCE rather than only one the caller happened
    // to state. `counterpartyId` starts as whatever the caller passed (possibly null) and the
    // derivation at the foot of this loop sets it from the FIRST row that carries a contact when the
    // caller left it out; every row, including that first one, is checked against whatever is in
    // force AT THAT POINT. The first round of this guard compared only a CALLER-stated id, which the
    // critic's G1 probes proved was no guard at all: omitting `counterpartyId` reached the identical
    // cross-debtor settlement (a payment for A silently clearing B's invoice too, filed under A, with
    // a Guthaben remainder parked under A though B's cash funded part of it) with the refusal's own
    // remediation sentence spelling out the omission. Both ids are resolved through C00's merge chain
    // before comparing, so a target whose OWN contact was later merged does not read as a mismatch (a
    // stated tombstone is refused earlier, at the counterparty lookup itself, so `counterpartyId` here
    // is always either null or already live).
    //
    // SCOPED TO THE RECEIVABLE SIDE (the A14/A20 seam). The hazard the guards critic proved was a
    // RECEIVABLE one: an incoming customer payment silently clearing a SECOND debtor's invoice, its
    // remainder parked under the wrong customer. Every G1/G2/G3 probe that must still refuse names a
    // `documentId` or a credit note (1100 Debitoren): scoping X1 to the receivable side leaves all of
    // them refused. The PAYABLE side is the opposite case and NOT misallocation: one A18 pain.001
    // creditor batch executes as a SINGLE bank debit that legitimately settles many vendors' bills at
    // once, and A20's `confirmCamtMatch` splits that debit per bill (US-A20.5). Blocking it here broke
    // that batch with `allocation_counterparty_mismatch` (vendor B's bill against vendor A in force),
    // refusing a lawful multi-vendor settlement the whole creditor-payment flow is built to produce.
    // All vendor-bill rows book to the one 2000 Kreditoren counter account, so `buildLegs` resolves a
    // single coherent entry regardless of how many distinct vendors the batch spans. P7's mixed
    // vendor-bill + dunning-fee call is untouched: its second row flips the side, so `mixesSide` skips
    // X1 there exactly as before and `mixed_allocation_targets` owns that refusal after the loop.
    //
    // THE ONE EXCEPTION (US-C00.H1, D344): the caller STATED the payer (never the party derived from the first row), money comes
    // in, and a person has said that the payer is the head office that pays for this customer. The rest is the payer's.
    let paidByHeadOffice: PlannedRow['paidByHeadOffice'];
    if (!mixesSide && rowSide === 'receivable' && target.contactId !== null) {
      const targetContact = resolveContactRef(ctx, target.contactId);
      const targetContactId = targetContact !== null ? targetContact.id : target.contactId;
      if (counterpartyId !== null) {
        const inForce = resolveContactRef(ctx, counterpartyId);
        const inForceId = inForce !== null ? inForce.id : counterpartyId;
        if (targetContactId !== inForceId && direction === 'incoming' && typeof input.counterpartyId === 'string' && headOfficePaysFor(ctx, inForceId, targetContactId)) {
          paidByHeadOffice = { payerId: inForceId, contactId: targetContactId };
        } else if (targetContactId !== inForceId) {
          return {
            ok: false,
            error: err('allocation_counterparty_mismatch', {
              field: `allocations[${i}].${idFieldFor(targetKind)}`,
              [idFieldFor(targetKind)]: target.id,
              effectiveCounterpartyId: inForceId,
              targetContactId,
              reason: "a payment may settle only ONE counterparty's positions: record separate payments, one per counterparty",
            }),
          };
        }
      }
    }

    const amountMinor = a.amountMinor;
    const skontoMinor = a.skontoMinor ?? 0;
    const writeOffMinor = a.writeOffMinor ?? 0;
    const feeMinor = a.feeMinor ?? 0;
    const recoveryMinor = a.recoveryMinor ?? 0;
    const settlesSomething = amountMinor + skontoMinor + writeOffMinor + feeMinor > 0;

    // D249: a recovery re-declares what a write-off of an incoming INVOICE (or its booked Mahngebühr)
    // released; it is cash received, in the document's own currency.
    if (recoveryMinor > 0) {
      const recoverable = direction === 'incoming' && (targetKind === 'dunning_fee' || (doc !== null && doc.type === 'invoice'));
      if (!recoverable) {
        return { ok: false, error: err('unsupported', { field: `allocations[${i}].recoveryMinor`, reason: 'recovery_only_on_incoming_invoice_payments' }) };
      }
    }

    // US-A14.13: a deducted bank fee settles only a customer INVOICE paid in (a supplier's fee is A17's, a
    // credit note's refund and a dunning fee carry none). Refused before anything is planned.
    if (feeMinor > 0 && (targetKind !== 'document' || direction !== 'incoming' || doc === null || doc.type !== 'invoice')) {
      return {
        ok: false,
        error: err('invalid_input', {
          field: `allocations[${i}].feeMinor`,
          reason: 'fee_only_on_incoming_invoice_payments',
          ...(targetKind === 'vendor_bill' ? { hint: 'our own bank charge beside a supplier payment is bankChargeMinor' } : {}),
        }),
      };
    }

    // D342 (bills-fee): our own bank's charge, beside a supplier bill we pay and nowhere else.
    const bankChargeMinor = a.bankChargeMinor ?? 0;
    if (bankChargeMinor > 0) {
      if (targetKind !== 'vendor_bill' || direction !== 'outgoing') {
        return { ok: false, error: err('invalid_input', { field: `allocations[${i}].bankChargeMinor`, reason: 'bank_charge_only_on_supplier_payments' }) };
      }
      if (getSetting<string>(ctx, 'payments.supplier_bank_charge') !== 'book') {
        return {
          ok: false,
          error: err('bank_charge_off', { field: `allocations[${i}].bankChargeMinor`, setting: 'payments.supplier_bank_charge', hint: 'switch the setting to book, or book the charge as an entry of its own' }),
        };
      }
    }

    if (writeOffMinor > 0 && targetKind === 'vendor_bill') {
      // A PURCHASE-SIDE WRITE-OFF IS REFUSED, for exactly the reason the Skonto branch below refuses
      // a purchase-side Skonto: a supplier waiving part of the consideration is an
      // Einkaufspreisminderung, and MWSTG Art. 41 Abs. 2 obliges a Vorsteuer correction on it.
      // That correction leg does not exist yet, and guessing it moves a filed figure. Booking the
      // waiver anyway would also credit 3805 (Verluste aus FORDERUNGEN, the receivable-loss
      // account), netting supplier income against customer bad debt. Until a `purchaseWriteOff`
      // role and its input-tax correction exist, the answer is the same partial payment the Skonto
      // refusal points at: book the bill at the amount actually owed, or void and re-capture.
      // `writeOffOfferedMinor` is likewise ZERO on a vendor-bill row below, so no surface renders
      // a one-click chip for a path this refuses.
      return {
        ok: false,
        error: err('unsupported', {
          field: `allocations[${i}].writeOffMinor`,
          reason: 'write_off_only_on_incoming_invoice_payments',
        }),
      };
    }

    // Owner decision P10: a payment in one currency MAY settle a document in another. What it may
    // not do is have the engine invent the conversion the payer's bank already performed, so the
    // caller states the cash it consumed and the engine states the base-currency consequence.
    const crossCurrency = target.currency !== currency;
    if (recoveryMinor > 0 && crossCurrency) {
      return {
        ok: false,
        error: err('unsupported', { field: `allocations[${i}].recoveryMinor`, reason: 'recovery_needs_document_currency', docCurrency: target.currency, payCurrency: currency }),
      };
    }
    const paymentAmountMinor = a.paymentAmountMinor ?? amountMinor + recoveryMinor + bankChargeMinor;
    if (!isPositiveMinor(paymentAmountMinor) || paymentAmountMinor <= bankChargeMinor) {
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].paymentAmountMinor` }) };
    }
    if (crossCurrency && a.paymentAmountMinor === undefined) {
      return {
        ok: false,
        error: err('needs_payment_amount', {
          field: `allocations[${i}].paymentAmountMinor`,
          [idFieldFor(targetKind)]: target.id,
          number: target.number,
          payCurrency: currency,
          docCurrency: target.currency,
          reason: 'a cross-currency settlement states the cash consumed as well as the amount settled',
        }),
      };
    }
    if (!crossCurrency && paymentAmountMinor !== amountMinor + recoveryMinor + bankChargeMinor) {
      return {
        ok: false,
        error: err('invalid_input', {
          field: `allocations[${i}].paymentAmountMinor`,
          reason: 'same_currency_amounts_must_agree',
        }),
      };
    }
    const alreadySettledBlocker = () => ({
      code:
        target.kind === 'vendor_bill'
          ? 'vendor_bill_not_settleable'
          : target.kind === 'dunning_fee'
            ? 'dunning_fee_not_settleable'
            : target.status === 'cancelled' // US-A14: nobody paid it, so "settled" would be a false reason
              ? 'document_cancelled'
              : 'document_already_settled',
      [idFieldFor(target.kind)]: target.id,
      number: target.number,
      status: target.status,
    });
    // D249: a pure recovery settles nothing, so a settled (written-off) target is exactly what it targets.
    if (!target.settleable && settlesSomething) blocker ??= alreadySettledBlocker();

    const paidMinor = settledMinor(ctx, targetKind, targetId, options.excludePaymentId);
    const openMinor = target.totalMinor - paidMinor;
    if (openMinor <= 0 && settlesSomething) blocker ??= alreadySettledBlocker();
    if (settlesSomething) blocker ??= migratedRateMissing(ctx, target.doc);

    const bookedBase = target.bookedBaseMinor;
    let skontoVatMinor = 0;
    let skontoTaxCode: string | null = null;
    let skontoSupplyDate: string | null = null;
    let skontoVatRole: AccountRole | null = null;
    let skontoAccount: ResolvedAccount | null = null;
    let skontoCostCentres: SpreadPart[] = [];
    /** A purchase Skonto's parts per VAT code, in the base currency once that is known. */
    let skontoBase: SkontoPart[] | undefined;
    /** A customer's Skonto per account (`payments.skonto_account`); absent, whole on the discount account. */
    let salesSkontoParts: SkontoPart[] | undefined;
    /** The same in the document's currency (null: whole on the discount account), and the call's own account. */
    let salesSkontoDocParts: SkontoPart[] | null | undefined;
    let skontoGiven: ResolvedAccount | null = null;
    let skontoWarning: Record<string, unknown> | null = null;
    if (a.skontoAccountId !== undefined && !(direction === 'incoming' && doc !== null && doc.type === 'invoice')) {
      // The answer for a CUSTOMER's Skonto only; elsewhere it would be dropped without a word.
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].skontoAccountId`, reason: 'only_for_a_customer_skonto' }) };
    }
    if (skontoMinor > 0 && targetKind === 'vendor_bill' && direction === 'outgoing') {
      // D237 / A48 (kr-pay-skonto, kr-acct-skonto-vat): the purchase Skonto, an Einkaufspreisminderung that
      // corrects the INPUT tax (MWSTG Art. 41) on the bill's own code and Ziffer, dated by the payment. The
      // refusal below stays for every other non-invoice target.
      if (markerOf(ctx, targetId) !== undefined) {
        // A47 (M7): what is paid of an Anzahlung is money that a refund or a loss is measured on, so nothing else settles it.
        return { ok: false, error: err('unsupported', { field: `allocations[${i}].skontoMinor`, reason: 'skonto_on_prepayment_invoice', vendorBillId: targetId, hint: 'a deduction on an Anzahlungsrechnung is a credit note on it (create_vendor_credit with correctsBillId)' }) };
      }
      const bought = purchaseSkonto(ctx, targetId, skontoMinor, input.date, a.skontoReason);
      if ('ok' in bought) return { ok: false, error: bought };
      skontoVatMinor = bought.taxMinor;
      skontoBase = bought.parts;
      skontoAccount = bought.account;
      skontoCostCentres = bought.costCentres;
      if (skontoMinor + skontoVatMinor > openMinor) {
        blocker ??= { code: 'skonto_exceeds_open', vendorBillId: targetId, number: target.number, skontoMinor: skontoMinor + skontoVatMinor, openMinor };
      }
      // Critic 2511-07 F1 (class sweep): the Skonto is a correction by reference like a supplier credit naming the
      // bill; with the live credits and earlier Skonti it never exceeds the bill's gross, or 1170 drops by more than
      // the bill claimed. A credit still open (not set off) does not lower the open amount, so the check above
      // cannot see it.
      const billRow = readVendorBillRow(ctx, targetId);
      if (billRow !== undefined) {
        // Critic 2511 rc67 S1: a run's own settlement books the Skonto its run planned; the cap leaves planned runs
        // out there (a bill sits in one live run at most), so a run created within the cap is never re-refused.
        const corrected = correctedAgainstBill(ctx, targetId, {
          ...(options.excludePaymentId !== undefined ? { paymentId: options.excludePaymentId } : {}),
          excludePlannedRuns: inBatchSettlement(),
        });
        if (skontoMinor + skontoVatMinor + corrected.totalMinor > billRow.gross_minor) {
          return {
            ok: false,
            error: err('over_credit', {
              field: `allocations[${i}].skontoMinor`,
              vendorBillId: targetId,
              skontoGrossMinor: skontoMinor + skontoVatMinor,
              grossMinor: billRow.gross_minor,
              creditedMinor: corrected.totalMinor,
              availableMinor: Math.max(0, billRow.gross_minor - corrected.totalMinor),
              hint: 'the supplier credits on this bill and the Skonto together exceed its gross: void a credit, or pay without the Skonto',
            }),
          };
        }
      }
      const above = bought.aboveTerms(skontoMinor + skontoVatMinor);
      if (above !== null) return { ok: false, error: above.ok ? above : { ...above, field: `allocations[${i}].skontoMinor` } };
      // ERP error 7: a bill without terms has no maximum to hold a mistyped Skonto against, so a high one is named.
      const from = getSetting<number>(ctx, 'payments.skonto_check_percent');
      if (from > 0 && bought.withoutTerms && billRow !== undefined && (skontoMinor + skontoVatMinor) * 100 > billRow.payable_minor * from) {
        skontoWarning = { code: 'skonto_high_without_terms', vendorBillId: targetId, number: target.number, skontoGrossMinor: skontoMinor + skontoVatMinor, billMinor: billRow.payable_minor, percent: from };
      }
      if (
        getSetting<string>(ctx, 'bills.skonto_part_payment') !== 'pro_rata' &&
        openMinor - (amountMinor + skontoMinor + skontoVatMinor + writeOffMinor + feeMinor) !== 0
      ) {
        return {
          ok: false,
          error: err('invalid_input', {
            field: `allocations[${i}].skontoMinor`,
            reason: 'skonto_needs_full_settlement',
            hint: 'a Skonto closes the bill: pay the open amount less the discount (bills.skonto_part_payment = pro_rata allows a part)',
          }),
        };
      }
    } else if (skontoMinor > 0) {
      if (direction !== 'incoming' || doc === null || doc.type !== 'invoice') {
        // PURCHASE-SIDE SKONTO IS REFUSED, and the reason has been corrected rather than the refusal
        // relaxed. It used to read "A17 does not exist yet"; A17 exists now and this still refuses,
        // because an Einkaufspreisminderung reverses INPUT tax under MWSTG Art. 41 Abs. 2 (keyed on
        // the corrected Entgelt being bezahlt), which corrects a different ESTV Ziffer on a
        // different event from the sales case in Abs. 1 (the Umsatzsteuerschuld, keyed on it being
        // vereinnahmt); `accounts.ts` states the same split over the role map. The
        // legs are wired (`buildLegs` resolves 4900/4906 whenever the settlement clears a payable);
        // what is missing is the Vorsteuer correction, and guessing it moves a filed figure. A17 §3
        // OUT records this with the workaround: book the bill at the amount actually paid.
        return {
          ok: false,
          error: err('unsupported', {
            field: `allocations[${i}].skontoMinor`,
            reason: 'skonto_only_on_incoming_invoice_payments',
          }),
        };
      }
      if (a.skontoAccountId !== undefined) {
        const acc = overrideAccount(ctx, a.skontoAccountId, input.date, `allocations[${i}].skontoAccountId`);
        if ('ok' in acc) return { ok: false, error: acc };
        skontoGiven = acc;
      }
      const vat = salesSkonto(ctx, doc, skontoMinor, input.date, skontoGiven);
      if ('ok' in vat) return { ok: false, error: vat };
      salesSkontoDocParts = vat.parts ?? null;
      skontoVatMinor = vat.taxMinor;
      skontoTaxCode = vat.taxCode;
      skontoSupplyDate = vat.supplyDate;
      skontoVatRole = vat.vatRole;
      salesSkontoParts = vat.parts;
      if (vat.why.length > 0) {
        // V1 (VAT benchmark, 26.12.2026): never a Skonto taxed at the rate of another Tätigkeit than its sale's.
        blocker ??= {
          code: 'skonto_account_needs_decision',
          documentId: doc.id,
          number: doc.number,
          why: vat.why,
          settingKey: 'payments.skonto_account',
          overrideField: `allocations[${i}].skontoAccountId`,
          hint: 'the Skonto must lower the Tätigkeit of its sale: map the account the why names to that Tätigkeit (vat_configure), or take the payment without the Skonto and book the reduction by hand with its tax code',
        };
      }
      if (vat.regime.length > 0) {
        // N3 (same benchmark): a Skonto on a sale from under another method, approval or rate era asks, as a write-off does.
        blocker ??= {
          code: 'skonto_vat_needs_decision',
          documentId: doc.id,
          number: doc.number,
          why: vat.regime,
          hint: vat.regime.includes('credit_unattributed')
            ? 'a credit note on this invoice names no line, and its lines lie in several rate eras, so nobody can say at which rate the Skonto lowers the VAT: take the payment without the Skonto and book the reduction by hand with its tax code'
            : 'the sale was taxed under another MWST method, Saldosteuersatz approval or rate era than this payment, and TILL does not guess the VAT its Skonto takes back: take the payment without the Skonto and book the reduction by hand as your Treuhänder says',
        };
      }
      // N40 (VAT benchmark of 26.12.2026): what live credit notes took is no part of the sale any more, so no Skonto lies on it
      // (the write-off's principal, `write_off_exceeds_principal`). Without a credit note this is the open amount.
      const creditedMinor = creditCoverMinor(ctx, doc.id);
      if (skontoMinor + skontoVatMinor > openMinor - creditedMinor) {
        // Its OWN code, never the generic mismatch: the two causes must never share a sentence.
        blocker ??= {
          code: 'skonto_exceeds_open',
          documentId: doc.id,
          number: doc.number,
          skontoMinor: skontoMinor + skontoVatMinor,
          openMinor: Math.max(0, openMinor - creditedMinor),
          ...(creditedMinor > 0 ? { creditCoverMinor: creditedMinor } : {}),
        };
      }
    }

    const settlementMinor = amountMinor + skontoMinor + skontoVatMinor + writeOffMinor + feeMinor;
    if (settlementMinor > openMinor && blocker === null) {
      blocker = {
        code: 'allocation_exceeds_open',
        [idFieldFor(target.kind)]: target.id,
        number: target.number,
        amountMinor: settlementMinor,
        openMinor,
      };
    }

    const resultingOpen = openMinor - settlementMinor;
    const residual = openMinor - (amountMinor + skontoMinor + skontoVatMinor + feeMinor);
    // The Ist stamp is a DOCUMENT-side seam only, for the reason on `SettlementTarget`. It is computed below with
    // the D249 correction (`stamp`): a bank fee the payer's bank kept is consideration paid (US-A14.13), a
    // write-off is none, and a recovery is (MWSTG Art. 40 Abs. 2).

    // The base-currency legs. Each component takes its proportional share of the document's BOOKED
    // base, so the receivable clears at exactly the value it was booked at, and the Skonto VAT is
    // recomputed from the BASE Skonto rather than converted from the transaction-currency figure:
    // A02's post-boundary gate recomputes the trace from the booked base amount, so deriving it any
    // other way would leave the two a Rappen apart and fail `vat_trace_unreconciled`.
    let cashBaseMinor = baseShare(bookedBase, amountMinor, target.totalMinor);
    const skontoBaseMinor = baseShare(bookedBase, skontoMinor, target.totalMinor);
    const writeOffBaseMinor = baseShare(bookedBase, writeOffMinor, target.totalMinor);
    const feeBaseMinor = baseShare(bookedBase, feeMinor, target.totalMinor);
    let skontoVatBaseMinor = skontoVatMinor;
    if (skontoBase !== undefined && skontoBaseMinor !== skontoMinor) {
      const again = purchaseSkonto(ctx, targetId, skontoBaseMinor, '9999-12-31', 'recomputed');
      if ('ok' in again) return { ok: false, error: again };
      skontoBase = again.parts;
      skontoVatBaseMinor = again.taxMinor;
    }
    if (salesSkontoParts !== undefined && skontoBaseMinor !== skontoMinor && doc !== null) {
      const again = salesSkonto(ctx, doc, skontoBaseMinor, input.date, skontoGiven);
      if ('ok' in again) return { ok: false, error: again };
      salesSkontoParts = again.parts;
      skontoVatBaseMinor = again.taxMinor;
    } else if (skontoBaseMinor !== skontoMinor && skontoTaxCode !== null) {
      const baseVat = computeLineTax(ctx, {
        amountMinor: skontoBaseMinor,
        amountIsGross: false,
        taxCode: skontoTaxCode,
        supplyDate: skontoSupplyDate,
      });
      if (!baseVat.ok) return { ok: false, error: baseVat };
      skontoVatBaseMinor = baseVat.taxMinor as number;
    }

    // K-34, the FINAL-SETTLEMENT base true-up. Each partial payment's cash base is an INDEPENDENTLY
    // rounded proportional share of the WHOLE booked base (`baseShare` above), and `Σ round(share_i)`
    // is not `round(Σ share_i)`: a EUR 100.00 invoice booked at CHF 95.01 (base 9501) settled 33.33 /
    // 33.33 / 33.34 rounds to 3167 / 3167 / 3168 = 9502, a Rappen MORE than the 9501 the receivable
    // was booked at, so a FULLY paid invoice would leave a permanent 1-Rappen stub on 1100 and the
    // realised FX on 3806/4906 would be wrong by the same Rappen. When THIS allocation CLOSES the
    // position (`resultingOpen === 0`) and the booked base differs from the face total (a foreign
    // position, the only case where the rounding split exists at all), the cash base is set to the
    // base STILL on the receivable, `bookedBase` minus the base prior settlements already released and
    // minus the non-cash base this same allocation releases, so the position clears to EXACTLY its
    // booked base and the residual rounding drift flows into the FX difference plug (`buildLegs`),
    // the one account whose whole job is to hold a difference. A base-currency position has
    // `bookedBase === totalMinor` and never enters here, so a CHF settlement books precisely what it
    // always did. A single full payment released nothing prior and settles the whole face, so the
    // true-up returns the identical figure the independent share did (a no-op, measured), which is
    // why the correct single-full-payment path is untouched.
    if (resultingOpen === 0 && bookedBase !== target.totalMinor) {
      const priorReleasedBase = releasedBaseMinor(
        ctx,
        targetKind,
        targetId,
        bookedBase,
        target.totalMinor,
        doc,
        options.excludePaymentId,
      );
      if (typeof priorReleasedBase !== 'number') return { ok: false, error: priorReleasedBase };
      cashBaseMinor = bookedBase - priorReleasedBase - skontoBaseMinor - skontoVatBaseMinor - writeOffBaseMinor - feeBaseMinor;
    }

    // --- D249 (D233 P0): the Entgeltskorrektur (docs/planning/p0-writeoff-vat-design.md) -----------------
    if (recoveryMinor > 0) {
      const live =
        targetKind === 'dunning_fee' ? target.settleable : doc !== null && ['issued', 'sent', 'partially_paid', 'settled'].includes(doc.status);
      if (!live) {
        return { ok: false, error: err('unsupported', { field: `allocations[${i}].recoveryMinor`, reason: 'recovery_target_not_live', status: target.status }) };
      }
    }
    const correctionTarget = direction === 'incoming' && (targetKind === 'dunning_fee' || (doc !== null && doc.type === 'invoice'));
    const correctionDoc: DocRow | null =
      targetKind === 'dunning_fee' ? feeInvoiceOf(ctx, targetId) : correctionTarget ? doc : null;
    const vatMode = (a.writeOffVat ?? 'auto') as WriteOffVatMode;
    if (((a.writeOffVat !== undefined && a.writeOffVat !== 'auto') || a.writeOffNetAccountId !== undefined) && !correctionTarget) {
      // An override applies to an Entgeltskorrektur only; elsewhere it would be stored and do nothing.
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].writeOffVat`, reason: 'override_outside_correction' }) };
    }
    let netAccount: ResolvedAccount | null = null;
    if (a.writeOffNetAccountId !== undefined) {
      const acc = overrideAccount(ctx, a.writeOffNetAccountId, input.date, `allocations[${i}].writeOffNetAccountId`);
      if ('ok' in acc) return { ok: false, error: acc };
      netAccount = acc;
    }
    if (a.vatReported !== undefined && !(((writeOffMinor > 0 && vatMode === 'auto') || skontoMinor > 0 || (recoveryMinor > 0 && vatMode === 'declare')) && targetKind === 'document' && doc !== null && doc.type === 'invoice' && isTakenOver(doc))) {
      // An answer nobody asked for would be stored and do nothing.
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].vatReported`, reason: 'only_on_a_correction_of_an_invoice_taken_over' }) };
    }
    if (writeOffMinor > 0 && vatMode === 'declare') {
      return { ok: false, error: err('invalid_input', { field: `allocations[${i}].writeOffVat`, reason: 'declare_only_on_a_recovery' }) };
    }
    // Guard 1 (round 1 P3): beside a live credit note a write-off never settles past the principal, or 1100
    // is over-credited and the same VAT released twice (by the credit and by the write-off).
    const coverMinor = targetKind === 'document' && doc !== null && doc.type === 'invoice' ? creditCoverMinor(ctx, targetId) : 0;
    if (writeOffMinor > 0 && coverMinor > 0 && settlementMinor > openMinor - coverMinor && blocker === null) {
      blocker = {
        code: 'write_off_exceeds_principal',
        [idFieldFor(target.kind)]: target.id,
        number: target.number,
        settlementMinor,
        openMinor,
        creditCoverMinor: coverMinor,
        principalMinor: Math.max(0, openMinor - coverMinor),
      };
    }
    let writeOffPieces: CorrectionPiece[] | null = null;
    const correctionWarnings: string[] = [];
    if (writeOffMinor > 0 && correctionTarget && correctionDoc !== null) {
      const planned = planWriteOff(ctx, {
        targetKind: targetKind === 'dunning_fee' ? 'dunning_fee' : 'document',
        targetId,
        doc: correctionDoc,
        // A booked Mahngebühr is native whatever the invoice it chases: its own entry credited 2200 (D69).
        origin: targetKind === 'dunning_fee' ? 'native' : correctionDoc.origin,
        grossMinor: writeOffMinor,
        baseMinor: writeOffBaseMinor,
        date: input.date,
        mode: vatMode === 'none' ? 'none' : 'auto',
        netAccount,
      });
      if ('ok' in planned) return { ok: false, error: planned };
      writeOffPieces = planned.pieces;
      if (planned.why.length > 0) blocker ??= needsDecision(ctx, target, 'write_off', planned.why, input.date);
    }
    let recoveryPieces: CorrectionPiece[] = [];
    let recoveryStampTax = 0;
    if (recoveryMinor > 0) {
      const planned = planRecovery(ctx, {
        targetKind: targetKind === 'dunning_fee' ? 'dunning_fee' : 'document',
        targetId,
        doc: targetKind === 'document' ? doc : null,
        grossMinor: recoveryMinor,
        date: input.date,
        mode: vatMode,
        netAccount,
        legacyBase: (w) => baseShare(bookedBase, w, target.totalMinor),
      });
      if ('ok' in planned) {
        if (planned.error === 'recovery_exceeds_write_off') {
          blocker ??= { ...planned, code: 'recovery_exceeds_write_off', [idFieldFor(target.kind)]: target.id, number: target.number };
        } else {
          return { ok: false, error: planned };
        }
      } else {
        recoveryPieces = planned.pieces;
        recoveryStampTax = planned.stampTaxMinor;
        correctionWarnings.push(...planned.warnings);
        if (planned.why.length > 0) blocker ??= needsDecision(ctx, target, 'recovery', planned.why, input.date);
      }
    }
    const recoveryBaseMinor = recoveryPieces.reduce((n, p) => n + p.baseGrossMinor, 0);
    // The Ist stamp (round 2 P6, round 3 R6): the settling part's paid-portion VAT plus the recovery pieces'.
    const stamp =
      timing === 'ist' && doc !== null
        ? (() => {
            const settling = istVatSplit(doc, amountMinor + feeMinor);
            const tax = settling.taxMinor + recoveryStampTax;
            return { baseMinor: amountMinor + feeMinor + recoveryMinor - tax, taxMinor: tax };
          })()
        : null;

    allocatedMinor += paymentAmountMinor;
    rows.push({
      targetKind,
      targetId,
      number: target.number,
      currency: target.currency,
      dueDate: target.dueDate,
      grossMinor: target.totalMinor,
      paidMinor,
      openMinor,
      allocatedMinor: amountMinor,
      paymentAmountMinor,
      bookedBaseMinor: bookedBase,
      cashBaseMinor,
      skontoBaseMinor,
      skontoVatBaseMinor,
      writeOffBaseMinor,
      feeBaseMinor,
      settlementBaseMinor: cashBaseMinor + skontoBaseMinor + skontoVatBaseMinor + writeOffBaseMinor + feeBaseMinor,
      skontoMinor,
      skontoVatMinor,
      writeOffMinor,
      feeMinor,
      settlementMinor,
      resultingOpenMinor: resultingOpen,
      // The word the PREVIEW shows. For a document it is A10's own status vocabulary, which A14 then
      // writes; for a vendor bill it is A17's derived settlement word, which nothing writes anywhere.
      resultingStatus: resultingStatusFor(ctx, target, paidMinor, settlementMinor, resultingOpen),
      plannedStatus: target.status,
      // The one-click offer, inclusive at the boundary (P10). Beyond the threshold it is ZERO, so
      // the surface shows no chip and the honest default stays a partial payment (P11). ZERO on a
      // vendor-bill row too, always: the write-off is refused on a payable (Art. 41 Abs. 2, the
      // refusal above), and a chip that renders an offer the engine then rejects is an advertised
      // dead end.
      // D249 guard 1: the offer is made on the principal (open less the live credit cover), never beyond it.
      writeOffOfferedMinor:
        target.kind !== 'vendor_bill' && writeOffMinor === 0 && residual - coverMinor > 0 && residual - coverMinor <= thresholdMinor
          ? residual - coverMinor
          : 0,
      taxBaseMinor: stamp === null ? null : stamp.baseMinor,
      taxAmountMinor: stamp === null ? null : stamp.taxMinor,
      recognizedAt: stamp === null ? null : input.date,
      skontoTaxCode,
      skontoSupplyDate,
      skontoVatRole,
      ...(skontoBase !== undefined ? { skontoParts: skontoBase } : salesSkontoParts !== undefined ? { skontoParts: salesSkontoParts } : {}),
      salesSkontoStored:
        salesSkontoDocParts === undefined
          ? null
          : {
              parts: salesSkontoDocParts ?? [{ netMinor: skontoMinor, taxMinor: skontoVatMinor, taxCode: skontoTaxCode, supplyDate: skontoSupplyDate, vatRole: skontoVatRole }],
              givenReason: skontoGiven === null ? null : (a.skontoReason ?? '').trim(),
            },
      skontoWarning,
      skontoAccount,
      skontoCostCentres,
      doc,
      writeOffPieces,
      writeOffVatMode: writeOffPieces === null ? null : vatMode === 'none' ? 'none' : 'auto',
      writeOffReason: a.writeOffReason ?? null,
      writeOffNetAccountId: netAccount === null ? null : netAccount.id,
      recoveryMinor,
      bankChargeMinor,
      bankChargeBaseMinor: convertMinor(bankChargeMinor, fx.rateScaled),
      recoveryPieces,
      recoveryBaseMinor,
      correctionWarnings,
      ...(paidByHeadOffice === undefined ? {} : { paidByHeadOffice }),
    });

    if (counterpartyId === null && target.contactId !== null) {
      // K1 (code critic finding 9): a posted bill keeps naming a merged-away vendor, so the derived
      // counterparty is the SURVIVOR, never the tombstone a new payment row would freeze for good.
      const contact = ctx.store.db
        .prepare('SELECT id, name FROM contact WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, resolveContactRef(ctx, target.contactId)?.id ?? target.contactId) as { id: string; name: string } | undefined;
      if (contact !== undefined) {
        counterpartyId = contact.id;
        counterpartyName = contact.name;
        // The kind FOLLOWS THE TARGET, not the contact's own role. A contact tagged `both` settles
        // invoices as a customer and bills as a supplier, and the kind is what `buildLegs` used to
        // choose 1100 against 2000 from before this branch existed.
        counterpartyKind ??= target.kind === 'vendor_bill' ? 'supplier' : 'customer';
      }
    }
  }

  // ONE PAYMENT MAY NOT MIX A RECEIVABLE AND A PAYABLE, and this is the guard that makes the leg
  // choice below safe. A single balanced entry clearing both 1100 and 2000 from one cash movement is
  // not a settlement, it is two settlements sharing a bank leg, and `buildLegs` resolves exactly ONE
  // counter account per entry. Refused before anything is planned rather than blocked, because there
  // is no coherent preview to render for it.
  //
  // Grouped by SIDE, not by kind (this increment's extension): `document` and `dunning_fee` both
  // book to 1100 Debitoren, so a payment MAY mix the two, which is the whole point, one payment
  // settling an invoice AND its own booked Mahngebühr. `vendor_bill` is the only payable-side kind,
  // and mixing it with either receivable-side kind is refused exactly as before.
  const sideOf = (kind: AllocationTargetKind): 'receivable' | 'payable' => (kind === 'vendor_bill' ? 'payable' : 'receivable');
  const targetKinds = new Set(rows.map((r) => r.targetKind));
  const targetSides = new Set(rows.map((r) => sideOf(r.targetKind)));
  if (targetSides.size > 1) {
    return {
      ok: false,
      error: err('mixed_allocation_targets', {
        field: 'allocations',
        kinds: [...targetKinds],
        reason: 'one payment settles receivables or payables, never both: record two payments',
      }),
    };
  }

  // A TARGET'S SIDE MUST AGREE WITH THE COUNTER ACCOUNT THIS PLAN WILL RESOLVE (A17-R1). `buildLegs`
  // picks the payable side when any row is a vendor bill OR when the caller said `supplier`, so a
  // caller-stated `supplier` beside a RECEIVABLE-SIDE row (a document OR a dunning fee) would clear
  // those rows against 2000 Kreditoren while 1100 still carries them: an invoice reading `settled`
  // with the receivable untouched, and both reconciliations false at once. `counterpartyKind` is
  // exactly the label the C1 guard decided not to trust, so it may never outvote a target: refused
  // here, beside the mixed-target guard, before anything is planned further. The OTHER pairing (a
  // stated `customer` beside a vendor-bill row) is deliberately NOT a contradiction: the vendor-bill
  // target FORCES the payable side in `buildLegs` precisely because the derived label resolves a
  // `both`-tagged vendor to `customer`, so there the target wins and the entry is correct (measured,
  // F5).
  const receivableSideRow = rows.find((r) => sideOf(r.targetKind) === 'receivable');
  if (counterpartyKind === 'supplier' && receivableSideRow !== undefined) {
    return {
      ok: false,
      error: err('allocation_target_side_mismatch', {
        field: 'allocations',
        counterpartyKind: 'supplier',
        targetKind: receivableSideRow.targetKind,
        reason:
          'a supplier settlement books against 2000 Kreditoren and a customer document or dunning fee sits on 1100 Debitoren: name the vendor bill being settled, or drop counterpartyKind and let the target choose the side',
      }),
    };
  }

  // X2 (D80, baseline B4 in the A14 fee-target critic's report: branch claude/a14-fee-critic, commit
  // 259bb7e, docs/critique/a14-fee-critic.md, which does not exist on this branch): THE DIRECTION
  // MUST AGREE WITH THE TARGET'S OWN SIDE, checked here, after the two guards above, so a case those
  // already refuse (R1's mismatched `supplier` label) keeps ITS OWN sentence rather than this one's.
  // The payee question is X1's alone (above, inside the loop): a mixed call refunding TWO different
  // debtors' credit notes in one outgoing entry is caught there, because both rows are checked
  // against the counterparty in force before either reaches this direction check (the guards
  // critic's F3, docs/critique/a14-guards-critic.md on branch claude/a14-guards-critic, commit
  // c108986, which falls out of F2's fix rather than needing a check of its own).
  //
  // A document that is NOT a credit note sits on 1100 Debitoren, and only an INCOMING payment may
  // clear it: `buildLegs` flips every leg for `outgoing`, so the credit that would normally reduce
  // 1100 becomes a DEBIT, and the "settlement" GROWS the receivable it claims to close (measured:
  // 108100 to 216200 on an ordinary invoice, doubling it rather than clearing it). A credit note is
  // the one document that legitimately settles OUTGOING: A13's poster already credited 1100 for it
  // at issuance (`buildCreditNotePosting`), so a cash refund payout re-debits that same account to
  // reopen the invoice it had covered, which is the whole point of the flow (settled-by-credit S10).
  // A vendor bill sits on 2000 Kreditoren and is the mirror: A17 has no vendor-credit concept yet,
  // so only OUTGOING clears it and nothing today needs the opposite pairing.
  for (const row of rows) {
    const isCreditNoteRow = row.targetKind === 'document' && row.doc !== null && row.doc.type === 'credit_note';
    const expectedDirection: PaymentDirection =
      row.targetKind === 'vendor_bill' || isCreditNoteRow ? 'outgoing' : 'incoming';
    if (direction !== expectedDirection) {
      return {
        ok: false,
        error: err('allocation_direction_mismatch', {
          field: 'direction',
          [idFieldFor(row.targetKind)]: row.targetId,
          direction,
          expectedDirection,
          targetKind: row.targetKind,
          reason:
            expectedDirection === 'incoming'
              ? 'an outgoing payment cannot settle a receivable: it grows 1100 Debitoren instead of ' +
                'reducing it, the opposite of what a settlement means'
              : row.targetKind === 'vendor_bill'
                ? 'an incoming payment cannot settle a payable: it grows 2000 Kreditoren instead of reducing it'
                : 'a credit note settles as a refund payout, outgoing only: an incoming payment against it has no ledger meaning',
        }),
      };
    }
  }

  const existingAllocated = options.existingAllocatedMinor ?? 0;
  const onAccountMinor = input.amountMinor - existingAllocated - allocatedMinor;
  if (input.onAccountMinor !== undefined && input.onAccountMinor !== onAccountMinor && blocker === null) {
    blocker = {
      code: 'allocation_mismatch',
      statedOnAccountMinor: input.onAccountMinor,
      derivedOnAccountMinor: onAccountMinor,
      differenceMinor: onAccountMinor - input.onAccountMinor,
    };
  }
  if (onAccountMinor < 0 && blocker === null) {
    // Over-allocated: the allocations claim more cash than actually moved.
    blocker = { code: 'allocation_mismatch', differenceMinor: onAccountMinor, amountMinor: input.amountMinor };
  }
  if (onAccountMinor > 0 && counterpartyId === null && blocker === null) {
    // A credit belonging to nobody cannot exist (P12b): A16 could not net it into a customer
    // balance and a later allocation could not be scoped to that customer's open items.
    blocker = { code: 'needs_counterparty', onAccountMinor };
  }

  const cashMinor = input.amountMinor - existingAllocated;
  const baseAmountMinor = convertMinor(cashMinor, fx.rateScaled);
  const onAccountBaseMinor = convertMinor(onAccountMinor, fx.rateScaled);

  // D95 payable-account override (E02 employee-payable). Resolved and hard-guarded here, once, so
  // `buildLegs` receives an already-validated account or nothing. The three guards are the whole
  // contract: it clears a LIABILITY account (never cash, never a receivable), it applies ONLY to a
  // supplier-side settlement, and it is refused the moment there is an allocation (a bill fixes 2000
  // through its own row, so an override there would silently disagree with the position it clears).
  let payableOverride: ResolvedAccount | null = null;
  if (input.payableAccountId !== undefined) {
    const row = ctx.store.db
      .prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.payableAccountId) as
      | { id: string; number: string; name: string; type: string; archived: number }
      | undefined;
    if (row === undefined || row.archived === 1) {
      return { ok: false, error: err('needs_account', { field: 'payableAccountId', reason: row === undefined ? 'missing' : 'archived' }) };
    }
    if (row.type !== 'liability') {
      return { ok: false, error: err('invalid_input', { field: 'payableAccountId', reason: 'not_a_liability', type: row.type }) };
    }
    if ((input.allocations ?? []).length > 0) {
      return { ok: false, error: err('invalid_input', { field: 'payableAccountId', reason: 'override_with_allocation' }) };
    }
    if (counterpartyKind !== 'supplier') {
      return { ok: false, error: err('invalid_input', { field: 'payableAccountId', reason: 'not_a_payable_settlement' }) };
    }
    payableOverride = { id: row.id, number: row.number, label: row.name };
  }

  const legs = buildLegs(ctx, {
    direction,
    bank,
    currency,
    rows,
    onAccountMinor,
    onAccountBaseMinor,
    baseAmountMinor,
    counterpartyKind,
    payableOverride,
  });
  if ('ok' in legs) return { ok: false, error: legs };

  // US-A14.11 (D233 decision 16): a customer prepayment recorded in the Werkbank books the receipt VAT exactly
  // as the bank line does (`bankBooking.ts`, `bookContact`): the same planner, the same lines, priced on the
  // base-currency gross of the parked remainder on the payment date. Here they ride the payment's own entry.
  let anzahlungVat: PaymentPlan['anzahlungVat'] = null;
  if (input.onAccountKind === 'anzahlung') {
    if (direction !== 'incoming' || counterpartyKind !== 'customer' || counterpartyId === null) {
      return {
        ok: false,
        error: err('invalid_input', { field: 'onAccountKind', reason: 'anzahlung_only_on_an_incoming_customer_payment' }),
      };
    }
    // A prepayment is the WHOLE payment, as on the bank line: the clearing takes its share of the receipt VAT
    // on the payment's amount (`clearAnzahlungVat`), so a payment that also settles an invoice would clear the
    // wrong share. Record the invoice's part and the prepayment as two payments.
    if (rows.length > 0) {
      return { ok: false, error: err('invalid_input', { field: 'onAccountKind', reason: 'anzahlung_with_allocations' }) };
    }
    if (onAccountMinor > 0) {
      if (currency !== base) {
        const would = planAnzahlungVat(ctx, { counterpartyKind: 'customer', moneyIn: true, grossBaseMinor: onAccountMinor, date: input.date });
        if ('error' in would || would.vat !== null) {
          return {
            ok: false,
            error: err('unsupported', {
              field: 'onAccountKind',
              reason: 'anzahlung_vat_needs_base_currency',
              sentence: {
                en: 'VAT on a prepayment is booked in the book currency: record the prepayment in it, or turn VAT on prepayments off.',
                'de-CH': 'Die MWST auf einer Anzahlung wird in der Buchungswährung gebucht: Erfasse die Anzahlung darin oder schalte die MWST auf Anzahlungen aus.',
              },
            }),
          };
        }
      } else {
        const planned = planAnzahlungVat(ctx, { counterpartyKind: 'customer', moneyIn: true, grossBaseMinor: onAccountBaseMinor, date: input.date });
        if ('error' in planned) return { ok: false, error: planned.error };
        if (planned.vat !== null) {
          for (const line of planned.vat.lines) {
            const account = ctx.store.db
              .prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?')
              .get(ctx.workspaceId, line.account) as { number: string; name: string } | undefined;
            if (account === undefined) return { ok: false, error: err('needs_account', { role: 'anzahlung_vat', reason: 'missing' }) };
            legs.push({
              accountId: line.account,
              accountNumber: account.number,
              accountLabel: account.name,
              debitMinor: line.debit ?? 0,
              creditMinor: line.credit ?? 0,
              ...(line.taxCode !== undefined ? { taxCode: line.taxCode } : {}),
              ...(line.supplyDate !== undefined ? { supplyDate: line.supplyDate } : {}),
            });
          }
          const taxMinor = planned.vat.lines.reduce((n, l) => n + (l.account !== planned.vat!.accountId ? (l.credit ?? 0) : 0), 0);
          anzahlungVat = { taxCode: planned.vat.taxCode, grossMinor: planned.vat.grossMinor, taxMinor };
        }
      }
    }
  }

  // §H-PERIOD. Reported as a blocker rather than a hard rejection so the preview still renders the
  // whole booking and the surface can name the exact period beside a disabled confirm. Asked over the
  // finished lines (D327): in a month whose VAT return is filed, a payment with a Skonto passes no more,
  // a plain payment does.
  const periodOpen = assertOpenForLines(ctx, input.date, legs.map((l) => ({ account: l.accountId, taxCode: l.taxCode })));
  if (!periodOpen.ok && blocker === null) {
    blocker = { ...periodOpen, code: periodOpen.error };
  }

  if (blocker === null && options.withoutTrial !== true) blocker = takenOverVatBlocker(ctx, input, rows);

  const istTotals = rows.reduce(
    (acc, r) => ({
      baseMinor: acc.baseMinor + (r.taxBaseMinor ?? 0),
      taxMinor: acc.taxMinor + (r.taxAmountMinor ?? 0),
    }),
    { baseMinor: 0, taxMinor: 0 },
  );

  return {
    ok: true,
    plan: {
      direction,
      date: input.date,
      amountMinor: input.amountMinor,
      currency,
      bank,
      counterpartyKind,
      counterpartyId,
      counterpartyName,
      reference: {
        ...reference,
        display: reference.value === null ? null : formatReference(reference.kind, reference.value),
      },
      rows,
      onAccountMinor,
      onAccountBaseMinor,
      allocatedMinor,
      remainderMinor: onAccountMinor,
      baseAmountMinor: convertMinor(input.amountMinor, fx.rateScaled),
      fx:
        fx.rateScaled === RATE_ONE && currency === base
          ? null
          : {
              currency,
              baseCurrency: base,
              rate: fx.rate,
              rateAsOf: fx.rateAsOf,
              rateSource: fx.rateSource,
              rateMethod: fx.rateMethod,
              baseAmountMinor: convertMinor(input.amountMinor, fx.rateScaled),
              realisedDiffMinor:
                baseAmountMinor - (rows.reduce((n, r) => n + r.cashBaseMinor + r.recoveryBaseMinor + r.bankChargeBaseMinor, 0) + onAccountBaseMinor),
            },
      legs,
      istVat: timing === 'ist' && rows.length > 0 ? { ...istTotals, recognizedAt: input.date } : null,
      writeOffThresholdMinor: thresholdMinor,
      anzahlungVat,
      blocker,
    },
  };
}

/**
 * Build the ONE balanced entry (§H-LEDGER, P3).
 *
 * The legs are built for an INCOMING payment and mirrored wholesale for an outgoing one, so the two
 * directions cannot disagree about the SIGN of a leg. They cannot disagree about the ACCOUNT
 * either, because every side-dependent account is resolved from `settlesAPayable` before the
 * mirror runs. Balance, for an incoming payment clearing a receivable:
 *
 *   debit  bank              = the cash that moved
 *   debit  3800 + 2200       = the Skonto net and its proportional VAT reversal (Art. 41)
 *   debit  3805              = the residual written off
 *   debit  or credit 3806    = the realised currency difference, whichever way the rate moved
 *   credit 1100              = Σ(cash + Skonto + Skonto VAT + write-off) + the parked credit
 *
 * which closes exactly, because the credit side is the debit side rearranged. Clearing a PAYABLE
 * runs the same shape against 2000, 4900, 1170 and 4906.
 */
function buildLegs(
  ctx: WorkspaceContext,
  input: {
    direction: PaymentDirection;
    bank: ResolvedAccount;
    /** Of the payment: what an account of its own for the exchange difference is chosen by. */
    currency: string;
    rows: PlannedRow[];
    onAccountMinor: number;
    onAccountBaseMinor: number;
    baseAmountMinor: number;
    counterpartyKind: CounterpartyKind | null;
    /** D95: settle the payable side against this pre-validated liability account instead of 2000. */
    payableOverride?: ResolvedAccount | null;
  },
): PaymentLeg[] | Result {
  // ONE predicate decides every side-dependent account in the entry. The wholesale mirror below
  // flips debit and credit, which is what makes an outgoing payment an outgoing payment, but it
  // cannot flip an ACCOUNT: a leg resolved to the sales side stays on the sales side however the
  // money moved. So the side is chosen HERE, from the same fact the counter account is chosen from,
  // and a reduction can never land on the opposite side of the books from the position it reduces.
  //
  // A VENDOR-BILL TARGET FORCES THE PAYABLE SIDE, and `counterpartyKind` decides the rest. That order
  // is A17's arrival and it closes a real hole rather than changing an existing answer:
  // `counterpartyKind` is caller-supplied, and when it is omitted it is derived from the CONTACT's
  // `party_role`, which resolves a vendor tagged `both` to `customer`. A vendor-bill settlement would
  // then have credited 1100 Debitoren while clearing a bill sitting on 2000. The target cannot be
  // wrong about which position it is: a vendor bill IS a payable. Everything with no vendor-bill
  // target (a supplier refund on a credit note, a payment carrying only a parked remainder) keeps
  // exactly the answer it had before, which is what the A14 leg-side tests pin.
  const settlesAPayable =
    input.rows.some((r) => r.targetKind === 'vendor_bill') || input.counterpartyKind === 'supplier';
  const counterRole = settlesAPayable ? 'payable' : 'receivable';
  const legs: PaymentLeg[] = [];
  const push = (account: ResolvedAccount, debitMinor: number, creditMinor: number, extra: Partial<PaymentLeg> = {}) => {
    if (debitMinor === 0 && creditMinor === 0) return;
    legs.push({
      accountId: account.id,
      accountNumber: account.number,
      accountLabel: account.label,
      debitMinor,
      creditMinor,
      ...extra,
    });
  };

  const counterTotal = input.rows.reduce((n, r) => n + r.settlementBaseMinor, 0) + input.onAccountBaseMinor;
  if (input.baseAmountMinor > 0) push(input.bank, input.baseAmountMinor, 0);

  if (counterTotal > 0) {
    // The payable-account override (D95) substitutes ONLY the payable counter leg, and only when the
    // plan already resolved to the payable side. Skonto, write-off and FX legs keep their role
    // accounts (4900/3805/4906): the override moves WHICH liability is cleared, not how a discount or
    // a currency difference on clearing it is booked. On the receivable side it is inert by
    // construction, since `payableOverride` is only ever set for a supplier settlement.
    const counter =
      counterRole === 'payable' && input.payableOverride != null
        ? input.payableOverride
        : resolveRole(ctx, counterRole);
    if (isRejection(counter)) return counter;
    push(counter, 0, counterTotal);
  }

  const skontoTotal = input.rows.reduce((n, r) => n + r.skontoBaseMinor, 0);
  if (skontoTotal > 0) {
    // A discount the CUSTOMER took reduces revenue; a discount the BUSINESS took reduces cost.
    // Booking a purchase discount through 3800 would inflate turnover and expenses in the same
    // entry. That side is A14's to choose, and it follows the position being cleared.
    const roleAccount = resolveRole(ctx, settlesAPayable ? 'purchaseSkonto' : 'salesSkonto');
    if (isRejection(roleAccount)) return roleAccount;
    for (const r of input.rows) {
      if (r.skontoBaseMinor === 0) continue;
      // D237 / A48: a purchase Skonto reduces the cost where it was booked by default (`bills.skonto_account`).
      const skontoAccount = r.skontoAccount ?? roleAccount;
      // The §H-VAT-TRACE rides the BASE line (the net Erlösminderung), the one convention A06
      // established: the tag belongs on the line whose booked amount IS the tax base.
      const parts = partsOfRow(r);
      // D285 wo-skonto (F3): the priced leg on the bill's largest cost centre, untagged transfers to the others.
      const key = r.skontoCostCentres ?? [];
      // Re-check NB1: under costing.account_switch=everywhere a Skonto account that takes no cost centre books the
      // Skonto without one (the payment still goes through); the carried mark never lifts the account rule here.
      const accountTakesCc =
        getSetting<string>(ctx, 'costing.account_switch') !== 'everywhere' ||
        (ctx.store.db.prepare('SELECT cost_center_allowed AS a FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, skontoAccount.id) as { a: number } | undefined)?.a === 1;
      const spread = accountTakesCc && key.some((p) => p.costCenterId !== null);
      const home = spread ? (key[homePartIndex(key)]?.costCenterId ?? null) : null;
      const rowIndex = input.rows.indexOf(r);
      parts.forEach((p, index) => {
        const extra: Partial<PaymentLeg> = {};
        if (p.taxCode !== null) extra.taxCode = p.taxCode;
        if (p.supplyDate !== null) extra.supplyDate = p.supplyDate;
        if (home !== null) extra.costCenter = home;
        if (r.salesSkontoStored != null) extra.skontoPart = { row: rowIndex, index };
        push(p.account ?? skontoAccount, p.netMinor, 0, extra);
      });
      if (spread) {
        for (const t of spreadTransfers(skontoAccount.id, 'debit', r.skontoBaseMinor, key)) {
          push(skontoAccount, t.debit ?? 0, t.credit ?? 0, t.costCenter !== undefined ? { costCenter: t.costCenter } : {});
        }
      }
      // The VAT side is NOT A14's to choose. The tax code on the line above already records
      // whether this tax was charged or reclaimed, A02's post-boundary gate recomputes the expected
      // movement from that same code, and an entry that books the correction anywhere else is
      // rejected as `vat_trace_unreconciled` rather than silently posted.
      for (const p of parts) {
        if (p.taxMinor === 0 || p.vatRole === null) continue;
        const vatCorrection = resolveRole(ctx, p.vatRole);
        if (isRejection(vatCorrection)) return vatCorrection;
        push(vatCorrection, p.taxMinor, 0);
      }
    }
  }

  // D249 (D233 P0): a write-off is an Entgeltskorrektur (MWSTG Art. 41 Abs. 1). Each piece books ONE line on its
  // account: the net with its code and Leistungsdatum (the gross-split VAT as A02's hint) when its VAT is booked,
  // else its gross untagged; the pieces' VAT is debited on its role (2200). A recovery is the mirror image. A
  // write-off outside the correction's scope (a credit note's residual) still books gross on 3805, as before.
  //
  // D285 KR2-C2 (`costing.writeoff_axis`): `exempt` (default, as built) marks every write-off and recovery leg as the
  // payment's difference (KR-7), so a required account never refuses or lists it. `carry_document_axis` books the
  // leg on the settled document's cost centres instead (the invoice's, or the bill's key, the way the purchase Skonto
  // does), with no mark: the leg is then judged like any line. In real use today the key is empty (KR2-R2-2): no sales
  // posting writes a cost centre until KR4, and a vendor-bill write-off is refused above, so the leg books untagged.
  const carryAxis = getSetting<string>(ctx, WRITEOFF_AXIS_KEY) === 'carry_document_axis';
  const vatByRole = new Map<AccountRole, number>();
  /** Push a write-off or recovery leg: marked under `exempt`, on the document's cost-centre key under `carry`. */
  const pushCorrection = (r: PlannedRow, account: ResolvedAccount, side: 'debit' | 'credit', amount: number, extra: Partial<PaymentLeg>) => {
    if (!carryAxis) {
      push(account, side === 'debit' ? amount : 0, side === 'credit' ? amount : 0, { ...extra, difference: true });
      return;
    }
    const key = documentAxisKey(ctx, r);
    const accountTakesCc =
      getSetting<string>(ctx, 'costing.account_switch') !== 'everywhere' ||
      (ctx.store.db.prepare('SELECT cost_center_allowed AS a FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, account.id) as { a: number } | undefined)?.a === 1;
    const spread = accountTakesCc && key.some((p) => p.costCenterId !== null);
    const home = spread ? (key[homePartIndex(key)]?.costCenterId ?? null) : null;
    push(account, side === 'debit' ? amount : 0, side === 'credit' ? amount : 0, home !== null ? { ...extra, costCenter: home } : extra);
    if (spread) {
      for (const t of spreadTransfers(account.id, side, amount, key)) {
        push(account, t.debit ?? 0, t.credit ?? 0, t.costCenter !== undefined ? { costCenter: t.costCenter } : {});
      }
    }
  };
  const legacyWriteOff = input.rows.reduce((n, r) => n + (r.writeOffPieces === null ? r.writeOffBaseMinor : 0), 0);
  if (legacyWriteOff > 0) {
    const writeOffAccount = resolveRole(ctx, 'writeOff');
    if (isRejection(writeOffAccount)) return writeOffAccount;
    if (!carryAxis) push(writeOffAccount, legacyWriteOff, 0, { difference: true });
    else {
      for (const r of input.rows) {
        if (r.writeOffPieces === null && r.writeOffBaseMinor > 0) pushCorrection(r, writeOffAccount, 'debit', r.writeOffBaseMinor, {});
      }
    }
  }
  const pushPiece = (r: PlannedRow, p: CorrectionPiece, side: 'debit' | 'credit', ref: NonNullable<PaymentLeg['piece']>) => {
    const tagged = p.vatBooked && p.taxCode !== null;
    const amount = tagged ? p.baseNetMinor : p.baseGrossMinor;
    if (amount === 0) return;
    // D285 KR2: a write-off or recovery piece is the payment's difference (KR-7), on whatever account it books,
    // unless `costing.writeoff_axis` carries the document's cost centre onto it (KR2-C2).
    const extra: Partial<PaymentLeg> = { piece: ref };
    if (tagged) {
      extra.taxCode = p.taxCode as string;
      if (p.supplyDate !== null) extra.supplyDate = p.supplyDate;
      extra.taxAmount = p.baseTaxMinor;
      if (p.baseTaxMinor !== 0 && p.vatRole !== null) vatByRole.set(p.vatRole, (vatByRole.get(p.vatRole) ?? 0) + (side === 'debit' ? p.baseTaxMinor : -p.baseTaxMinor));
    }
    pushCorrection(r, p.account, side, amount, extra);
  };
  input.rows.forEach((r, row) => {
    (r.writeOffPieces ?? []).forEach((p, index) => pushPiece(r, p, 'debit', { row, kind: 'write_off', index }));
    r.recoveryPieces.forEach((p, index) => pushPiece(r, p, 'credit', { row, kind: 'recovery', index }));
  });
  for (const [role, net] of vatByRole) {
    if (net === 0) continue;
    const vatAccount = resolveRole(ctx, role);
    if (isRejection(vatAccount)) return vatAccount;
    push(vatAccount, net > 0 ? net : 0, net < 0 ? -net : 0);
  }

  // US-A14.13 (D233 decision 5): the fee the payer's bank deducted, debited to the fee account. No VAT leg:
  // bank charges are exempt (MWSTG Art. 21 Abs. 2 Ziff. 19), so nothing is reclaimed on 1170.
  const feeTotal = input.rows.reduce((n, r) => n + r.feeBaseMinor, 0);
  if (feeTotal > 0) {
    const feeAccount = resolveFeeAccount(ctx, String(getSetting<string>(ctx, 'bank.fee_account') ?? ''));
    if (isRejection(feeAccount)) return feeAccount;
    push(feeAccount, feeTotal, 0);
  }

  // D342 (bills-fee): our own bank's charge beside a supplier payment, on the same account and exempt alike. It only
  // sits on an outgoing payment, so the leg is written as a credit and the mirror below makes it the cost it is.
  const chargeTotal = input.rows.reduce((n, r) => n + r.bankChargeBaseMinor, 0);
  if (chargeTotal > 0) {
    const feeAccount = resolveFeeAccount(ctx, String(getSetting<string>(ctx, 'bank.fee_account') ?? ''));
    if (isRejection(feeAccount)) return feeAccount;
    push(feeAccount, 0, chargeTotal);
  }

  // The REALISED currency difference (§H-FX, owner decision P10).
  //
  // The cash arrived converted at the PAYMENT date's rate; the receivable it releases was booked at
  // the INVOICE date's rate. The gap between the two is money that was genuinely won or lost on the
  // exchange, and it is realised the moment the position settles, so it is posted here rather than
  // left to A22's period-end revaluation. The figure is a PLUG by construction, which is also why
  // the per-component rounding above cannot lose a Rappen: any residue lands in the one account
  // whose whole job is to hold a difference.
  //
  // It lands in an OPERATING account (3806 or 4906 Kursdifferenzen, alongside the Skonti), not in
  // 6949 Währungsverluste. What settled was a trade receivable or a trade payable, and a customer
  // paying late is not a financial investment. A22 keeps 6949 for revaluing FINANCIAL positions at
  // period end, which is a different event. Both operating accounts are bidirectional, so the gain
  // and the loss net in one place instead of a gain sitting as a credit under the word "Verluste".
  //
  // For a single-currency settlement the two conversions are the identity and this is exactly zero,
  // so no leg is emitted and a CHF payment posts precisely the two lines it always did.
  // D249: a recovery's cash releases the write-off pieces' base, not 1100's, so it counts here too (round 1 m2).
  const releasedBase =
    input.rows.reduce((n, r) => n + r.cashBaseMinor + r.recoveryBaseMinor + r.bankChargeBaseMinor, 0) + input.onAccountBaseMinor;
  const fxDiff = input.baseAmountMinor - releasedBase;
  if (fxDiff !== 0) {
    // The mirror below turns the side of an outgoing payment, so a gain is what ends as a credit.
    const gained = input.direction === 'outgoing' ? fxDiff < 0 : fxDiff > 0;
    const fxAccount = resolveDifferenceAccount(ctx, settlesAPayable ? 'purchase' : 'sales', gained ? 'gain' : 'loss', input.currency);
    if (isRejection(fxAccount)) return fxAccount;
    // More base arrived than the receivable carried: a gain, credited. Less: a loss, debited.
    push(fxAccount, fxDiff < 0 ? -fxDiff : 0, fxDiff > 0 ? fxDiff : 0, { difference: true });
  }

  if (input.direction === 'outgoing') {
    return legs.map((l) => ({ ...l, debitMinor: l.creditMinor, creditMinor: l.debitMinor }));
  }
  return legs;
}

/** D285 KR2-C2: the setting that decides whether a write-off or recovery leg is exempt or carries the document's axis. */
export const WRITEOFF_AXIS_KEY = 'costing.writeoff_axis';

/**
 * D285 KR2-C2: the settled document's cost-centre key, for `costing.writeoff_axis` `carry_document_axis`. A vendor
 * bill answers its own key (`billCostCentreKey`, as the purchase Skonto); an invoice or credit note answers its posted
 * entry's income and expense lines summed per cost centre (by size, a line without one as a part of its own). Any
 * other target (a Mahngebühr, a document not posted) answers no key, so the leg books without a cost centre and is
 * judged like any line. §H-TENANT: every read carries the caller's workspace.
 */
function documentAxisKey(ctx: WorkspaceContext, r: PlannedRow): SpreadPart[] {
  if (r.targetKind === 'vendor_bill') {
    const bill = readVendorBillRow(ctx, r.targetId);
    return bill === undefined ? [] : billCostCentreKey(ctx, bill);
  }
  const entryId = r.targetKind === 'document' ? (r.doc?.posted_entry_id ?? null) : null;
  if (entryId === null) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT l.cost_center_id AS cc, SUM(l.credit_minor - l.debit_minor) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
         LEFT JOIN cost_center c ON c.id = l.cost_center_id AND c.workspace_id = e.workspace_id
        WHERE l.entry_id = ? AND a.type IN ('income', 'expense')
        GROUP BY l.cost_center_id
        ORDER BY ${tieOrderSql({ costCentreCode: 'c.code' })}`,
    )
    .all(ctx.workspaceId, entryId) as { cc: string | null; net: number }[];
  return rows.filter((x) => x.net !== 0).map((x) => ({ costCenterId: x.cc, weight: Math.abs(x.net) }));
}

/** The legs, as A02 line inputs. `postEntry` recomputes and stamps the VAT trace itself (B2). */
function toLineInputs(legs: PaymentLeg[]): LineInput[] {
  return legs.map((l) => {
    const line: LineInput = { account: l.accountId };
    if (l.debitMinor > 0) line.debit = l.debitMinor;
    if (l.creditMinor > 0) line.credit = l.creditMinor;
    if (l.taxCode !== undefined) line.taxCode = l.taxCode;
    if (l.supplyDate !== undefined) line.supplyDate = l.supplyDate;
    if (l.taxAmount !== undefined) line.taxAmount = l.taxAmount;
    // D285 B2: a payment leg carries only a booked document's cost centre (the corrected bill's Skonto, F3; a write-off
    // under `costing.writeoff_axis` carry_document_axis, KR2-C2), so it is carried.
    if (l.costCenter !== undefined) {
      line.costCenter = l.costCenter;
      carryCostCentre(line);
    }
    // A correction piece keeps the code its document was booked with, a recovery in the document's own direction.
    if (l.piece !== undefined) carryTaxCode(line);
    // V11: the code is the settled document's, so its side is no choice of this payment.
    if (l.taxCode !== undefined) markDocumentCode(line);
    // D285 KR2 (KR-7): the engine's own difference leg carries the Symbol mark, never a payload field.
    if (l.difference === true) markDifferenceLine(line);
    return line;
  });
}

// --- previewPayment (INV-3 / decision P7): the read-only twin of recordPayment -------------------

/**
 * Say exactly what would be booked, in the engine's own figures, before anything is written.
 *
 * A caller error (a malformed amount, an unknown document, a currency the engine cannot express)
 * comes back as `{ok:false}`, because there is nothing to preview. A DOMAIN condition (a remainder
 * that does not add up, a locked period, a document settled elsewhere) comes back as `{ok:true}`
 * with `error` filled AND the rest of the preview intact, because a surface has to render the
 * booking and the reason side by side. That distinction is what lets a confirm control be disabled
 * with its reason on screen instead of disabled with nothing.
 */
/** `check` (US-A14.29): the verb's own second look at the plan. A caller that books for another module passes none. */
export function previewPayment(ctx: WorkspaceContext, call: RecordPaymentInput & { paymentId?: unknown; duplicateReasonFor?: unknown } & HoldOverride, check?: PaymentCheck): Result {
  // US-A14.29: the parked payment an assignment is about. Its money is booked already and cannot be typed twice.
  // `duplicateReasonFor` as `record_payment` takes it, so the preview shows the refusal the write would answer.
  const { paymentId, duplicateReasonFor, overrideHold, overrideHoldReason, ...input } = call;
  const named = readReasonFor(duplicateReasonFor);
  if ('error' in named) return named.error;
  const assigning = paymentId !== undefined && paymentId !== null;
  if (assigning) {
    const noId = requireString(paymentId, 'paymentId');
    if (noId) return noId;
    if (ctx.store.db.prepare('SELECT 1 FROM payment WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, paymentId) === undefined) return err('not_found', { paymentId });
  }
  const badly = input.seenOpen === undefined ? null : guardScalars(input);
  if (badly) return badly;
  // Before the plan: an invoice paid meanwhile is `open_amount_changed`, not the plan's word for a paid one.
  const changed = openAmountChanged(ctx, input.seenOpen);
  if (changed !== null && changed.error !== 'open_amount_changed') return changed;
  const planned = planPayment(ctx, input);
  if (!planned.ok) return changed ?? planned.error;
  const { plan } = planned;
  const after = input.seenOpen === undefined ? null : afterPayment(ctx, plan, input.seenOpen);
  const overCredit = refundOverCredit(ctx, plan);
  const rendered = renderPreview(plan);
  // US-A14.29: what the check would refuse is shown where every other cause stands, behind the plan's own.
  const checked = assigning ? undefined : check?.(ctx, plan, input, named.reasonFor ?? []);
  // D172 (26.12.2026): what `record_payment` would answer for a held bill, before the plan's own causes as there. An assignment of
  // a parked payment settles the bill like a payment and is asked the same (`allocatePaymentAsked`).
  const holdAsked = holdQuestion(ctx, input, { overrideHold, overrideHoldReason });
  const heldError = 'refusal' in holdAsked && !holdAsked.refusal.ok ? { code: holdAsked.refusal.error, ...holdAsked.refusal } : null;
  const error = heldError ?? rendered.error ?? (checked?.refusal ? { code: checked.refusal.error, ...checked.refusal } : null);
  return ok({
    ...rendered,
    ...('passed' in holdAsked && holdAsked.passed.length > 0 ? { holdOverridden: holdAsked.passed.map((p) => ({ vendorBillId: p.row.id, code: p.hold.code, holdReason: p.hold.reason })) } : {}),
    error: changed === null ? error : { code: changed.error, documents: changed.documents },
    ...(after === null ? {} : { after }),
    warnings: [...clearedInvoiceWarnings(ctx, plan.rows), ...skontoWarnings(ctx, plan.rows), ...overCredit, ...(checked?.warnings ?? [])],
    // US-A14.25: said before the person presses, so the reason is asked at the last press and not after a refusal.
    ...(overCredit.length > 0 && getSetting<RefundOverCreditMode>(ctx, 'payments.refund_over_credit') === 'reason' ? { refundReasonNeeded: true } : {}),
  });
}

/**
 * D192 point 2: a Skonto or a write-off on an invoice whose sale line a fixed-asset disposal cleared
 * names that disposal (`invoice_cleared_by_disposal`), in the preview before the click and in the
 * result after it. A warning only: the reduction books where it always does.
 */
function clearedInvoiceWarnings(ctx: WorkspaceContext, rows: readonly PlannedRow[]): (InvoiceClearedWarning | Record<string, unknown>)[] {
  const out: InvoiceClearedWarning[] = [];
  for (const r of rows) {
    if (r.targetKind !== 'document' || (r.skontoMinor <= 0 && r.writeOffMinor <= 0)) continue;
    const w = invoiceClearedByDisposal(ctx, r.targetId);
    if (w !== null && !out.some((x) => x.transactionId === w.transactionId)) out.push(w);
  }
  return [...out, ...rows.flatMap((r) => (r.skontoWarning != null ? [r.skontoWarning] : []))];
}

/** US-A14.27: a Skonto on a customer's invoice above `payments.skonto_check_percent`. The bills' side asks for itself. */
function skontoWarnings(ctx: WorkspaceContext, rows: readonly PlannedRow[]): SkontoShareWarning[] {
  return rows.flatMap((r) => {
    if (r.targetKind !== 'document' || r.doc?.type !== 'invoice') return [];
    const { targetId, number, currency, grossMinor: totalMinor } = r;
    const w = skontoShareWarning(ctx, { targetKind: 'document', targetId, number, currency, totalMinor, skontoMinor: r.skontoMinor + r.skontoVatMinor });
    return w === null ? [] : [w];
  });
}

/** D249: one correction piece as a preview, a write echo and `get_payment` show it. */
function pieceView(p: CorrectionPiece) {
  return {
    position: p.position,
    taxCode: p.taxCode,
    supplyDate: p.supplyDate,
    accountNumber: p.account.number,
    grossMinor: p.grossMinor,
    netMinor: p.netMinor,
    taxMinor: p.taxMinor,
    vatBooked: p.vatBooked,
  };
}

function renderPreview(plan: PaymentPlan) {
  const debitTotal = plan.legs.reduce((n, l) => n + l.debitMinor, 0);
  const creditTotal = plan.legs.reduce((n, l) => n + l.creditMinor, 0);
  return {
    direction: plan.direction,
    date: plan.date,
    amountMinor: plan.amountMinor,
    currency: plan.currency,
    bankAccount: { id: plan.bank.id, number: plan.bank.number, label: plan.bank.label },
    counterparty:
      plan.counterpartyId === null
        ? null
        : { kind: plan.counterpartyKind, id: plan.counterpartyId, name: plan.counterpartyName },
    reference: {
      kind: plan.reference.kind,
      value: plan.reference.value,
      valid: plan.reference.valid,
      display: plan.reference.display,
      error: plan.reference.error,
    },
    allocatedMinor: plan.allocatedMinor,
    onAccountMinor: plan.onAccountMinor,
    remainderMinor: plan.remainderMinor,
    baseAmountMinor: plan.baseAmountMinor,
    rows: plan.rows.map((r) => ({
      targetKind: r.targetKind,
      targetId: r.targetId,
      number: r.number,
      currency: r.currency,
      dueDate: r.dueDate,
      grossMinor: r.grossMinor,
      paidMinor: r.paidMinor,
      openMinor: r.openMinor,
      allocatedMinor: r.allocatedMinor,
      paymentAmountMinor: r.paymentAmountMinor,
      skontoMinor: r.skontoMinor,
      skontoVatMinor: r.skontoVatMinor,
      writeOffMinor: r.writeOffMinor,
      feeMinor: r.feeMinor,
      settlementMinor: r.settlementMinor,
      settlementBaseMinor: r.settlementBaseMinor,
      resultingOpenMinor: r.resultingOpenMinor,
      resultingStatus: r.resultingStatus,
      writeOffOfferedMinor: r.writeOffOfferedMinor,
      recoveryMinor: r.recoveryMinor,
      ...(r.bankChargeMinor > 0 ? { bankChargeMinor: r.bankChargeMinor } : {}),
      writeOffVat: r.writeOffVatMode,
      writeOffPieces: r.writeOffPieces === null ? null : r.writeOffPieces.map(pieceView),
      recoveryPieces: r.recoveryPieces.map(pieceView),
      warnings: r.correctionWarnings,
      ...(r.paidByHeadOffice === undefined ? {} : { paidForContactId: r.paidByHeadOffice.contactId }),
    })),
    legs: plan.legs.map((l) => ({
      accountId: l.accountId,
      accountNumber: l.accountNumber,
      accountLabel: l.accountLabel,
      debitMinor: l.debitMinor,
      creditMinor: l.creditMinor,
    })),
    istVat: plan.istVat,
    // Null means "this payment has no FX leg at all", which is the truth for a base-currency
    // payment. It is never a placeholder for a figure that was omitted.
    fx: plan.fx,
    writeOffThresholdMinor: plan.writeOffThresholdMinor,
    anzahlungVat: plan.anzahlungVat,
    balanced: debitTotal === creditTotal,
    error: plan.blocker,
  };
}

// --- recordPayment --------------------------------------------------------------------------------

/**
 * The idempotency identity of a payment write.
 *
 * The key is folded together with the VERB and the payment's own money side before it ever reaches
 * A02, so it is not derivable from a document id the way `invoice-post-<documentId>` was. That hole
 * let any post-capable caller pre-empt an invoice posting with a CHF 0.01 entry under a key they
 * could guess, and the billed amount stopped equalling the posted amount. Folding the amount, the
 * date and the direction in means a squatter would have to know the exact money side as well, and
 * the caller then VERIFIES what came back rather than trusting it (see `recordPayment`).
 */
function scopedPaymentKey(verb: string, input: RecordPaymentInput, discriminator: string): string {
  return JSON.stringify([verb, discriminator, input.direction, input.date, input.amountMinor, input.idempotencyKey]);
}

/** The longest reason kept on a payment, as long as an agent's own sentence. */
export const REFUND_REASON_MAX = 500;

/** US-A14.25: what `refundReason` may look like. A caller error, so it is told before any plan. */
function refundInputError(input: RecordPaymentInput): Result | null {
  const { refundReason } = input;
  if (refundReason === undefined) return null;
  if (input.direction !== 'outgoing') return err('invalid_input', { field: 'refundReason', reason: 'outgoing_payment_only' });
  // Characters nobody can see are no reason (`\p{Cf}`: a zero-width space and its kind).
  if (typeof refundReason !== 'string' || refundReason.replace(/[\s\p{Cf}]/gu, '') === '') return err('invalid_input', { field: 'refundReason' });
  if (refundReason.trim().length > REFUND_REASON_MAX) return err('invalid_input', { field: 'refundReason', maxLength: REFUND_REASON_MAX });
  return null;
}

/**
 * US-A14.25: how much too much somebody accepts, per currency; an empty list for nothing. It can only stop a booking, never
 * change one, so it is no part of the payment: it travels beside the call and is never stored, hashed or replayed with it.
 */
export type RefundSeen = readonly { readonly currency: string; readonly overMinor: number }[];

/** The figures as they came over the wire (`expectedRefundOver`): absent and `null` compare nothing. */
function readRefundSeen(direction: unknown, raw: unknown): { seen: RefundSeen | undefined } | { error: Result } {
  if (raw === undefined || raw === null) return { seen: undefined };
  if (direction !== 'outgoing') return { error: err('invalid_input', { field: 'expectedRefundOver', reason: 'outgoing_payment_only' }) };
  const fits = Array.isArray(raw)
    && raw.every((e) => typeof e === 'object' && e !== null && typeof e.currency === 'string' && Number.isSafeInteger(e.overMinor) && e.overMinor >= 0)
    && new Set(raw.map((e) => e.currency)).size === raw.length;
  return fits ? { seen: raw as RefundSeen } : { error: err('invalid_input', { field: 'expectedRefundOver' }) };
}

/** Whether a payment stands under this key already: then `recordPayment` has the answer, and nothing is asked or compared. */
function paymentKeySpent(ctx: WorkspaceContext, key: unknown): boolean {
  if (typeof key !== 'string') return false;
  return ctx.store.db.prepare('SELECT 1 FROM payment WHERE workspace_id = ? AND idempotency_key = ?').get(ctx.workspaceId, key) !== undefined;
}

/**
 * US-A14.25: `needs_reason` when `payments.refund_over_credit` = `reason`, this refund is more than the customer has with
 * us and nobody said why. Asked at the public verb and before an agent's call becomes a proposal, never inside
 * `recordPayment`, which the bank and the wage payments call for money that has already left. Undefined for a plan that is
 * refused anyway and a credit that moved: `recordPayment` has the better answer to each. A malformed reason is told
 * first, so nobody writes a reason for a call that cannot book.
 */
function refundReasonAsked(ctx: WorkspaceContext, input: RecordPaymentInput, seen: RefundSeen | undefined): Result | undefined {
  const malformed = refundInputError(input);
  if (malformed !== null) return malformed;
  if (input.direction !== 'outgoing' || input.refundReason !== undefined) return undefined;
  if (getSetting<RefundOverCreditMode>(ctx, 'payments.refund_over_credit') !== 'reason') return undefined;
  const planned = planPayment(ctx, input);
  if (!planned.ok || planned.plan.blocker !== null) return undefined;
  const over = refundOverCredit(ctx, planned.plan);
  if (over.length === 0 || refundWorseThanSeen(seen, over) !== undefined) return undefined;
  return err('needs_reason', { field: 'refundReason', reason: 'refund_over_credit', settingKey: 'payments.refund_over_credit', refundOverCredit: over });
}

/** `record_payment` as it comes over the wire: the payment, and beside it what the caller saw as too much. */
export type RecordPaymentCall = RecordPaymentInput & { expectedRefundOver?: unknown; duplicateReasonFor?: unknown } & HoldOverride;

/** D172 (26.12.2026): one payment on a held bill in spite of its hold. Asked at the verb only (`purchase/billHold.ts`). */
export interface HoldOverride {
  overrideHold?: unknown;
  overrideHoldReason?: unknown;
}

/** The kind of an allocation, as the plan reads it. */
const allocationKind = (a: AllocationInput): string => a.targetKind ?? (a.vendorBillId !== undefined ? 'vendor_bill' : a.dunningItemId !== undefined ? 'dunning_fee' : 'document');

/** A call that names a vendor bill at all, held or not: read without the store, so it decides who waits for the lock. */
function namesVendorBill(allocations: unknown): boolean {
  return Array.isArray(allocations) && allocations.some((a) => a !== null && typeof a === 'object' && allocationKind(a as AllocationInput) === 'vendor_bill');
}

/** A reason somebody can read: characters nobody sees are none (`\p{Cf}`), and it has an end. */
const HOLD_REASON_MAX = 500;

/** The vendor bills a call pays, read as the plan reads its rows, with the hold that counts on each. */
function heldBillsOf(ctx: WorkspaceContext, allocations: unknown): { row: VendorBillRow; hold: BillHold; field: string }[] {
  if (!Array.isArray(allocations)) return [];
  const out: { row: VendorBillRow; hold: BillHold; field: string }[] = [];
  for (const [i, raw] of allocations.entries()) {
    if (raw === null || typeof raw !== 'object') continue;
    const a = raw as AllocationInput;
    if (allocationKind(a) !== 'vendor_bill') continue;
    const row = readVendorBillRow(ctx, a.targetId ?? a.documentId ?? a.vendorBillId);
    if (row === undefined) continue;
    const hold = holdOfBill(ctx, row);
    if (hold !== null) out.push({ row, hold, field: `allocations[${i}]` });
  }
  return out;
}

/**
 * What the verb answers for held bills in a call, or the holds a rightful override passes. The plan refuses everything
 * else about the bill (void, settled, in a run) with its own words; a bill it does not know is left to it.
 */
function holdQuestion(ctx: WorkspaceContext, input: { allocations?: unknown }, over: HoldOverride): { refusal: Result } | { passed: { row: VendorBillRow; hold: BillHold }[]; reason: string | null } {
  const held = heldBillsOf(ctx, input.allocations);
  if (held.length === 0) return { passed: [], reason: null };
  if (over.overrideHold !== true) return { refusal: heldRefusal(held[0]!.hold, held[0]!.row.id, held[0]!.field) };
  // Who may not lift a hold may not pay past it: `pay` lifts a bill's own hold and waives papers (`set_vendor_bill_hold`),
  // `manage_master_data` lifts a supplier's (`set_creditor_payment_options`).
  const may = ctx.capabilities.assert('pay');
  if (!may.ok) return { refusal: may };
  if (held.some((h) => h.hold.code === 'vendor_on_hold')) {
    const lifts = ctx.capabilities.assert('manage_master_data');
    if (!lifts.ok) return { refusal: lifts };
  }
  const reason = over.overrideHoldReason;
  if (reason !== undefined && reason !== null && typeof reason !== 'string') return { refusal: err('invalid_input', { field: 'overrideHoldReason' }) };
  if (typeof reason !== 'string' || saysNoReason(reason)) {
    if (!holdReasonAsked(ctx)) return { passed: held, reason: '' };
    return { refusal: err('needs_reason', { field: 'overrideHoldReason', setting: 'bills.hold_reason', because: held[0]!.hold.code, vendorBillId: held[0]!.row.id, hint: 'say why this bill is paid although it is on hold' }) };
  }
  if (reason.trim().length > HOLD_REASON_MAX) return { refusal: err('invalid_input', { field: 'overrideHoldReason', maxLength: HOLD_REASON_MAX }) };
  return { passed: held, reason: reason.trim() };
}

/** `check`, told which earlier payments the reason was given for. */
const boundTo = (check: PaymentCheck | undefined, reasonFor: ReasonFor): PaymentCheck | undefined =>
  check === undefined ? undefined : (ctx, plan, input) => check(ctx, plan, input, reasonFor);

/** A write-off, a Skonto or a recovery whose VAT needs a word: the approver has no field for it, so the agent is told at once. */
function correctionAsked(ctx: WorkspaceContext, input: RecordPaymentInput): Result | undefined {
  if (!Array.isArray(input.allocations) || !input.allocations.some((a) => (a?.writeOffMinor ?? 0) > 0 || (a?.skontoMinor ?? 0) > 0 || (a?.recoveryMinor ?? 0) > 0)) return undefined;
  const planned = planPayment(ctx, input);
  const blocker = planned.ok ? planned.plan.blocker : null;
  return blocker?.code === 'write_off_vat_needs_decision' ? err('write_off_vat_needs_decision', blocker) : undefined;
}

/**
 * What an agent's call is told before it becomes a proposal. The figures it sends are checked for their shape and then
 * count for nothing, here as at the approval: with them, a proposal could be filed that nobody can approve.
 */
export function paymentProposalRefusal(ctx: WorkspaceContext, call: RecordPaymentCall, check?: PaymentCheck): Result | undefined {
  const { expectedRefundOver, duplicateReasonFor, overrideHold, overrideHoldReason, ...input } = call;
  if (paymentKeySpent(ctx, input.idempotencyKey)) return undefined;
  // D172: a proposal on a held bill could never be approved while the hold stands, so it is refused when it is filed.
  const heldAsked = holdQuestion(ctx, input, { overrideHold, overrideHoldReason });
  if ('refusal' in heldAsked) return heldAsked.refusal;
  const read = readRefundSeen(input.direction, expectedRefundOver);
  if ('error' in read) return read.error;
  const named = readReasonFor(duplicateReasonFor);
  if ('error' in named) return named.error;
  return refundReasonAsked(ctx, input, undefined) ?? correctionAsked(ctx, input) ?? checkAsked(ctx, input, boundTo(check, named.reasonFor ?? 'as_filed'));
}

/**
 * What a proposal of an agent keeps beside its reason (US-A14.29): the earlier payments that stand as it is filed, unless the
 * call says itself which ones the reason is for. The approval compares with these. Undefined without a reason.
 */
export function paymentProposalReasonFor(ctx: WorkspaceContext, call: RecordPaymentCall): string[] | undefined {
  const { expectedRefundOver: _seen, duplicateReasonFor, ...input } = call;
  if ((duplicateReasonFor !== undefined && duplicateReasonFor !== null) || reasonText(input.duplicateReason) === '') return undefined;
  const planned = planPayment(ctx, input);
  return planned.ok ? earlierLikePayments(ctx, planned.plan).map((p) => p.id) : [];
}

/** What a waiting proposal would warn of if it were approved now (US-A14.29), for whoever reads it. Empty for one that cannot book. */
export function paymentProposalWarnings(ctx: WorkspaceContext, call: RecordPaymentCall, check: PaymentCheck): Record<string, unknown>[] {
  const { expectedRefundOver: _seen, duplicateReasonFor, overrideHold, overrideHoldReason, ...input } = call;
  const planned = planPayment(ctx, input, { withoutTrial: true });
  if (!planned.ok || planned.plan.blocker !== null) return [];
  const named = readReasonFor(duplicateReasonFor);
  // D172: whoever approves a payment past a hold reads that it is one, with the hold's reason and the proposer's.
  const held = overrideHold === true ? heldBillsOf(ctx, input.allocations).map((h) => ({ code: 'pays_despite_hold', vendorBillId: h.row.id, hold: h.hold.code, holdReason: h.hold.reason, reason: saysNoReason(overrideHoldReason) ? '' : String(overrideHoldReason).trim() })) : [];
  return [...held, ...check(ctx, planned.plan, input, 'error' in named ? [] : (named.reasonFor ?? [])).warnings.map((w) => ({ ...w }))];
}

/** What `check` would refuse the payment for (US-A14.29). A plan refused anyway gets its own answer from `recordPayment`. */
function checkAsked(ctx: WorkspaceContext, input: RecordPaymentInput, check?: PaymentCheck): Result | undefined {
  if (check === undefined) return undefined;
  const planned = planPayment(ctx, input);
  if (!planned.ok || planned.plan.blocker !== null) return undefined;
  return check(ctx, planned.plan, input).refusal ?? undefined;
}

/**
 * The public verb `record_payment`: `recordPayment`, with the question a person can answer asked first. Inside the replay of
 * a proposal the approver's figures count, an empty list when they gave none; the figures the proposing seat stored count
 * for nothing. A payment that already stands under the key answers before anything is compared. `check` as in `recordPayment`;
 * a reason that comes without the payments it was given for counts as given for none, in a call and in a proposal.
 */
export function recordPaymentAsked(ctx: WorkspaceContext, call: RecordPaymentCall, unbound?: PaymentCheck): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const { expectedRefundOver, duplicateReasonFor, overrideHold, overrideHoldReason, ...input } = call;
  const intentErr = requireIntent(input.intent, PAYMENT_INTENTS.record);
  if (intentErr) return intentErr;
  // A key that already booked answers from the store, whatever stands beside the call, and waits for no lock.
  if (paymentKeySpent(ctx, input.idempotencyKey)) return recordPayment(ctx, input, { check: unbound });
  // D172 (26.12.2026): a held bill takes no payment at the verb. Every call that names a vendor bill is asked and booked
  // in one write transaction, so a hold another connection sets meanwhile counts (the question is read under the write
  // lock) and the record of an override stands or falls with its payment.
  if (namesVendorBill(input.allocations) || overrideHold !== undefined) {
    return runGuarded(() =>
      ctx.store.tx(() => {
        if (paymentKeySpent(ctx, input.idempotencyKey)) return recordPayment(ctx, input, { check: unbound });
        const asked = holdQuestion(ctx, input, { overrideHold, overrideHoldReason });
        if ('refusal' in asked) return asked.refusal;
        const booked = recordPaymentAfterHold(ctx, { expectedRefundOver, duplicateReasonFor, ...input }, unbound);
        if (!booked.ok) throw new PaymentAbort(booked);
        const paymentId = String((booked as { paymentId?: unknown }).paymentId ?? '');
        for (const p of asked.passed) recordHoldOverride(ctx, { vendorBillId: p.row.id, paymentId, hold: p.hold, reason: asked.reason as string });
        return booked;
      }),
    );
  }
  return recordPaymentAfterHold(ctx, { expectedRefundOver, duplicateReasonFor, ...input }, unbound);
}

/** `recordPaymentAsked` behind the question of a hold: the refund question and the booking, as before. */
function recordPaymentAfterHold(ctx: WorkspaceContext, call: RecordPaymentInput & { expectedRefundOver?: unknown; duplicateReasonFor?: unknown }, unbound?: PaymentCheck): Result {
  const { expectedRefundOver, duplicateReasonFor, ...input } = call;
  const release = ctx.origin.kind === 'release';
  const named = readReasonFor(duplicateReasonFor);
  if ('error' in named) return named.error;
  // US-A14.29: a reason without its payments was given for none, booked at once as in a proposal.
  const check = boundTo(unbound, named.reasonFor ?? []);
  const read = readRefundSeen(input.direction, release ? refundSeenAtRelease(ctx.origin) : expectedRefundOver);
  if ('error' in read) return read.error;
  // Only money out to a customer (or to nobody named, whose party the plan derives) is asked about and compared.
  if (input.direction !== 'outgoing' || (input.counterpartyKind !== undefined && input.counterpartyKind !== null && input.counterpartyKind !== 'customer')) return recordPayment(ctx, input, { check });
  const seen = read.seen ?? (release ? [] : undefined);
  // One write transaction around the question and the booking: no other process takes the credit away between the two. A
  // refusal aborts it whole, so it leaves no trace, whatever was written before it.
  return runGuarded(() =>
    ctx.store.tx(() => {
      const asked = paymentKeySpent(ctx, input.idempotencyKey) ? undefined : refundReasonAsked(ctx, input, seen);
      if (asked !== undefined) return asked;
      const booked = recordPayment(ctx, input, { check, ...(seen === undefined ? {} : { refundSeen: seen }) });
      if (!booked.ok) throw new PaymentAbort(booked);
      return booked;
    }),
  );
}

/** The first currency in which more would be too much than was seen. Undefined when nothing was compared or nothing got worse. */
function refundWorseThanSeen(seen: RefundSeen | undefined, over: readonly RefundOverCredit[]): RefundOverCredit | undefined {
  if (seen === undefined) return undefined;
  return over.find((o) => o.overMinor > (seen.find((s) => s.currency === o.currency)?.overMinor ?? 0));
}

/** Read inside the booking transaction. */
function assertRefundCreditStands(seen: RefundSeen | undefined, over: readonly RefundOverCredit[]): void {
  const worse = refundWorseThanSeen(seen, over);
  if (worse === undefined) return;
  throw new PaymentAbort(err('refund_credit_moved', { currency: worse.currency, overMinor: worse.overMinor, creditMinor: worse.creditMinor, refundOverCredit: over }));
}

/**
 * `refundSeen` (US-A14.25): book only while no more would be too much than this. Left out, nothing is compared.
 * `check` (US-A14.29): the verb's own second look at the plan, inside the write transaction. Left out, nothing is asked.
 */
export function recordPayment(ctx: WorkspaceContext, input: RecordPaymentInput, beside: { refundSeen?: RefundSeen; check?: PaymentCheck | undefined } = {}): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  // P9: the intent is checked FIRST, before the key, before the plan, before anything is read. A
  // caller who did not mean to move money finds out at the door.
  const intentErr = requireIntent(input.intent, PAYMENT_INTENTS.record);
  if (intentErr) return intentErr;
  const keyErr = requireString(input.idempotencyKey, 'idempotencyKey');
  if (keyErr) return keyErr;

  const scopedKey = scopedPaymentKey('record_payment', input, 'new');

  // Replay a completed record BEFORE any state-dependent guard, so a retry returns the original
  // payment instead of tripping `document_already_settled` on the invoice it itself closed.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'record_payment');
  if (replayed !== undefined) return refundAnswerForReader(ctx, replayed);
  // Asked again before every refusal below: this very request may have been booked since, and its first result is the answer.
  const bookedMeanwhile = (): Result | undefined => {
    const first = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'record_payment');
    return first === undefined ? undefined : refundAnswerForReader(ctx, first);
  };

  // The raw client key is unique per workspace at the DB layer, which is a STRONGER guarantee than
  // the scoped memo above and deliberately so: the memo replays an identical retry, and this
  // refuses a key reused for a DIFFERENT payment. Checked here so the refusal is a P9 Result naming
  // the payment that already holds the key, rather than a driver constraint escaping as a throw.
  // Silently minting a second payment under a reused key is exactly the shape of hole that let a
  // guessable key stand a CHF 0.01 entry in for a CHF 1'081.00 posting.
  const taken = keyTaken(ctx, input.idempotencyKey);
  if (taken !== undefined) return bookedMeanwhile() ?? taken;

  const refundErr = refundInputError(input);
  if (refundErr) return refundErr;
  const { seenOpen } = input;
  const badly = seenOpen === undefined ? null : guardScalars(input);
  if (badly) return badly;
  const changed = openAmountChanged(ctx, seenOpen);
  if (changed !== null) return bookedMeanwhile() ?? changed;
  const planned = planPayment(ctx, input);
  if (!planned.ok) return bookedMeanwhile() ?? planned.error;
  const plan = planned.plan;
  if (plan.blocker !== null) return bookedMeanwhile() ?? err(String(plan.blocker.code), plan.blocker);
  if (input.refundReason !== undefined && plan.counterpartyKind !== 'customer') {
    return err('invalid_input', { field: 'refundReason', reason: 'refund_to_a_customer_only' });
  }

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'record_payment', () => {
      // The same request sent twice at once: the other one booked while this one waited for the lock. Its first result is the
      // answer, before any question is asked, or the payment of this very request would be named as its own duplicate.
      const meanwhile = bookedMeanwhile();
      if (meanwhile !== undefined) throw new PaymentAbort(meanwhile);
      assertKeyFree(ctx, input.idempotencyKey);
      // What the caller saw is judged here again: nobody can move it any more.
      assertStillSeen(ctx, seenOpen);
      const forecast = seenOpen === undefined ? null : afterPayment(ctx, plan, seenOpen);
      // US-A14.25: read before the payment itself is written, so this refund is not in its own credit.
      const overCredit = refundOverCredit(ctx, plan);
      assertRefundCreditStands(beside.refundSeen, overCredit);
      // Round 5: every target's open amount is re-read inside this transaction before anything is posted.
      assertPlanStillHolds(ctx, plan.rows);
      const checked = beside.check?.(ctx, plan, input);
      if (checked?.refusal) throw new PaymentAbort(checked.refusal);
      const largeSkonto = skontoWarnings(ctx, plan.rows); // read before this payment's own Skonto is written
      const paymentId = ctx.ids.next('pay');
      const posted = postEvent(ctx, 'payment received', {
        date: plan.date,
        source: 'payment',
        description: clearingScope()?.text ?? `Zahlung ${plan.direction === 'incoming' ? 'Eingang' : 'Ausgang'}`,
        // The entry's key is scoped to THIS payment id, which is minted here and cannot be guessed
        // from anything a caller sent.
        idempotencyKey: JSON.stringify(['payment_entry', paymentId]),
        lines: toLineInputs(plan.legs),
      });
      if (!posted.ok) throw new PaymentAbort(posted);
      // No cast. `postEntry` declares `Result<PostEntryOk>` now, so `entryId` is a `string` here and
      // renaming it in the ledger is a compile error at THIS line. The `as string` that stood here
      // was the opaque `Ok` being worked around: it asserted the shape and checked nothing, which is
      // exactly how a payment could have been written against an `undefined` entry id.
      const entryId = posted.entryId;

      // Trust nothing, including our own posting path: read the entry back and assert it is the one
      // we asked for, balanced and on the amount we planned. This is the check whose absence let a
      // squatted key substitute a CHF 0.01 entry for a CHF 1'081.00 posting.
      const verified = verifyEntry(ctx, entryId, plan);
      if (verified !== null) throw new PaymentAbort(verified);

      writePaymentRow(ctx, paymentId, plan, input, entryId);
      const lineIds = entryLineIds(ctx, entryId);
      plan.rows.forEach((row, index) => {
        const allocationId = writeAllocationRow(ctx, paymentId, row, entryId);
        writeCorrectionPieces(ctx, { paymentId, allocationId, row, rowIndex: index, legs: plan.legs, lineIds });
        writeSkontoParts(ctx, { paymentId, allocationId, row, rowIndex: index, legs: plan.legs, lineIds });
      });
      applyDocumentStatuses(ctx, plan.rows);

      ctx.audit.record({
        entityKind: 'payment',
        entityId: paymentId,
        action: 'post',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      // Who paid out more than was there stays findable by itself; the reason stands on the payment.
      for (const { takenOverVat: vat } of plan.rows) {
        if (vat === undefined) continue;
        const how = vat.saldoRateBp === null ? vat.how : `${vat.how} ${vat.saldoRateBp}`;
        ctx.audit.record({ entityKind: 'payment', entityId: paymentId, action: `correction_of_taken_over: vat ${how}, gives back ${vat.givesBackMinor}`, actor: ctx.actor, at: ctx.clock.now() });
      }
      if (overCredit.length > 0) {
        ctx.audit.record({ entityKind: 'payment', entityId: paymentId, action: 'refund_over_credit', actor: ctx.actor, at: ctx.clock.now() });
      }

      return ok({
        paymentId,
        entryId,
        onAccountMinor: plan.onAccountMinor,
        ...echoes(ctx, plan.rows),
        ...(seenOpen === undefined || forecast === null ? {} : { after: settledAfter(ctx, forecast, seenOpen) }),
        warnings: [...clearedInvoiceWarnings(ctx, plan.rows), ...largeSkonto, ...overCredit, ...(checked?.warnings ?? [])],
      });
    }),
  );
}

/** The refusal of a key that already holds another payment, or undefined. */
function keyTaken(ctx: WorkspaceContext, idempotencyKey: string): Result | undefined {
  const holder = ctx.store.db
    .prepare('SELECT id FROM payment WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, idempotencyKey) as { id: string } | undefined;
  if (holder === undefined) return undefined;
  return err('idempotency_key_conflict', {
    idempotencyKey,
    paymentId: holder.id,
    reason: 'this key already recorded a different payment; a retry must repeat the same money side',
  });
}

/** Under the write lock: nobody took the key for another payment meanwhile. */
function assertKeyFree(ctx: WorkspaceContext, idempotencyKey: string): void {
  const taken = keyTaken(ctx, idempotencyKey);
  if (taken !== undefined) throw new PaymentAbort(taken);
}

/** Under the write lock: every named document still has the open amount the caller showed, or nothing is written. */
function assertStillSeen(ctx: WorkspaceContext, seen: readonly SeenOpen[] | undefined): void {
  const changed = openAmountChanged(ctx, seen);
  if (changed !== null) throw new PaymentAbort(changed);
}

/** Abort the write transaction with a structured cause, so nothing is memoised on a rejection. */
class PaymentAbort {
  constructor(public readonly result: Result) {}
}

/**
 * Run a write that may abort mid-transaction. Throwing is the ONLY way to roll a better-sqlite3
 * transaction back, so a structured rejection discovered after the transaction opened travels out
 * as a `PaymentAbort` and is unwrapped here: nothing is committed, nothing is memoised under the
 * idempotency key, and the caller still gets a P9 Result rather than an exception.
 */
function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof PaymentAbort) return e.result;
    if (e instanceof DocumentStatusChanged) return e.result;
    throw e;
  }
}

/**
 * Round 5 of the approval race: a payment plan is made BEFORE the write lock (`planPayment` reads each target's
 * settled amount), so a second connection settling the same target in between left the plan standing on an open
 * amount that no longer was, and nothing capped the sum. Called FIRST inside the write's one IMMEDIATE transaction,
 * before any row is written: every target is read again and must still have the settled amount the plan saw, and
 * for `allocate_payment` the payment must still be posted with the credit the plan was sized to. A difference
 * THROWS (rolled back, never memoised); the caller previews again. Reads only, §H-TENANT through `settledMinor`
 * and `readPaymentRow`.
 */
function assertPlanStillHolds(
  ctx: WorkspaceContext,
  rows: readonly PlannedRow[],
  credit?: { paymentId: string; availableMinor: number },
): void {
  if (credit !== undefined) {
    const fresh = readPaymentRow(ctx, credit.paymentId);
    if (fresh === undefined) throw new PaymentAbort(err('not_found', { paymentId: credit.paymentId }));
    if (fresh.status !== 'posted') throw new PaymentAbort(err('already_reversed', { paymentId: credit.paymentId }));
    const availableMinor = onAccountMinorOf(ctx, fresh);
    if (availableMinor !== credit.availableMinor) {
      throw new PaymentAbort(err('credit_changed', {
        paymentId: credit.paymentId,
        plannedAvailableMinor: credit.availableMinor,
        availableMinor,
        hint: 'the parked credit changed since it was read (another allocation or refund): read it again and allocate what is left',
      }));
    }
  }
  for (const row of rows) {
    // US-C00.H1: a person may have ended the relation since the plan was made; then this is another customer's item again.
    if (row.paidByHeadOffice !== undefined && !headOfficePaysFor(ctx, row.paidByHeadOffice.payerId, row.paidByHeadOffice.contactId)) {
      throw new PaymentAbort(err('allocation_counterparty_mismatch', {
        targetKind: row.targetKind,
        targetId: row.targetId,
        effectiveCounterpartyId: row.paidByHeadOffice.payerId,
        targetContactId: row.paidByHeadOffice.contactId,
        reason: 'the head office no longer pays for this customer',
      }));
    }
    const paidMinor = settledMinor(ctx, row.targetKind, row.targetId);
    if (paidMinor !== row.paidMinor) {
      throw new PaymentAbort(err('open_amount_changed', {
        targetKind: row.targetKind,
        targetId: row.targetId,
        plannedPaidMinor: row.paidMinor,
        paidMinor,
        hint: 'another payment settled this item since it was read: read its open amount again',
      }));
    }
    // K0 critic H1, re-critic R2-H1: the target's STATUS is judged again under the lock too, for EVERY kind through
    // the one table (`settlementTargets.ts`), after the amount so a racing payment keeps answering
    // `open_amount_changed`. A process that cancelled the invoice, voided the bill or reversed the fee between the plan
    // and this transaction leaves the open amount untouched, so the amount check alone let the payment post against a
    // receivable or a payable that no longer was. Any move refuses `status_changed` and nothing of the payment commits.
    const moved = targetsStillHold(ctx, [{ kind: row.targetKind, id: row.targetId, expected: row.plannedStatus, to: row.resultingStatus }]);
    if (moved !== null) throw new PaymentAbort(moved);
  }
}

/**
 * Read back what A02 actually wrote and refuse anything that is not the posting we planned.
 *
 * A returned id is a claim; the rows are the fact. Comparing them is what turns "posting is
 * idempotent" from a property of the happy path into one that survives a caller who reached the
 * verb through a key they should not have owned.
 */
function verifyEntry(ctx: WorkspaceContext, entryId: string, plan: PaymentPlan): Result | null {
  const entry = ctx.store.db
    .prepare('SELECT id, status, date, source FROM journal_entry WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, entryId) as { id: string; status: string; date: string; source: string } | undefined;
  if (entry === undefined || entry.status !== 'posted' || entry.source !== 'payment' || entry.date !== plan.date) {
    return err('posting_verification_failed', { entryId, reason: 'entry_is_not_the_planned_posting' });
  }
  const totals = ctx.store.db
    .prepare(
      'SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c, COUNT(*) AS n FROM journal_line WHERE entry_id = ?',
    )
    .get(entryId) as { d: number; c: number; n: number };
  const plannedDebit = plan.legs.reduce((n, l) => n + l.debitMinor, 0);
  if (totals.d !== totals.c) {
    return err('posting_verification_failed', { entryId, reason: 'unbalanced', debitMinor: totals.d, creditMinor: totals.c });
  }
  if (totals.d !== plannedDebit || totals.n !== plan.legs.length) {
    return err('posting_verification_failed', {
      entryId,
      reason: 'amount_or_shape_differs_from_the_plan',
      plannedMinor: plannedDebit,
      postedMinor: totals.d,
    });
  }
  return null;
}

function writePaymentRow(
  ctx: WorkspaceContext,
  paymentId: string,
  plan: PaymentPlan,
  input: RecordPaymentInput,
  entryId: string,
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO payment
         (id, workspace_id, direction, date, amount_minor, currency, base_amount_minor, fx_rate,
          bank_account_id, counterparty_kind, counterparty_id, reference_kind, reference_value,
          status, source, journal_entry_id, reversal_entry_id, reversed_at, idempotency_key,
          created_by, created_at, duplicate_reason, refund_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
    )
    .run(
      paymentId,
      ctx.workspaceId,
      plan.direction,
      plan.date,
      plan.amountMinor,
      plan.currency,
      plan.baseAmountMinor,
      plan.fx === null ? null : plan.fx.rate,
      plan.bank.id,
      plan.counterpartyKind,
      plan.counterpartyId,
      plan.reference.kind === 'none' ? null : plan.reference.kind,
      plan.reference.value,
      input.source ?? 'manual',
      entryId,
      input.idempotencyKey,
      ctx.actor,
      ctx.clock.now(),
      reasonText(input.duplicateReason) || null,
      input.refundReason?.trim() ?? null,
    );
}

function writeAllocationRow(ctx: WorkspaceContext, paymentId: string, row: PlannedRow, entryId: string | null): string {
  const allocationId = ctx.ids.next('palloc');
  // The francs this row takes off 1100 were worked out at the item's rate: from here on it stands at that one.
  if (row.targetKind === 'document') keepMigratedRate(ctx, row.targetId);
  ctx.store.db
    .prepare(
      `INSERT INTO payment_allocation
         (id, payment_id, workspace_id, target_kind, target_id, amount_minor,
          payment_amount_minor, base_amount_minor, skonto_minor,
          skonto_vat_minor, writeoff_minor, fee_minor, tax_base_minor, tax_amount_minor, recognized_at,
          journal_entry_id, created_at, recovery_minor, writeoff_vat_mode, writeoff_reason, writeoff_net_account_id, bank_charge_minor, bank_charge_base_minor, skonto_parts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      allocationId,
      paymentId,
      ctx.workspaceId,
      row.targetKind,
      row.targetId,
      row.allocatedMinor,
      row.paymentAmountMinor,
      row.cashBaseMinor,
      row.skontoMinor,
      row.skontoVatMinor,
      row.writeOffMinor,
      row.feeMinor,
      row.taxBaseMinor,
      row.taxAmountMinor,
      row.recognizedAt,
      entryId,
      ctx.clock.now(),
      row.recoveryMinor,
      row.writeOffVatMode,
      row.writeOffPieces !== null || row.recoveryMinor > 0 ? row.writeOffReason : null,
      row.writeOffNetAccountId,
      row.bankChargeMinor,
      row.bankChargeBaseMinor,
      row.skontoParts === undefined ? null : JSON.stringify(row.skontoParts.map((p): BookedSkontoPart => ({ taxCode: p.taxCode, netMinor: p.netMinor, taxMinor: p.taxMinor }))),
    );
  return allocationId;
}

/**
 * US-A14.30: store a customer's Skonto as it booked, one row per account, insert-only: net and tax in the document's
 * currency and in the currency of the books, the journal line, the lines it was weighed from. Every later reader (the
 * base an earlier payment released, the open items) takes these rows and works nothing out again, so no setting,
 * election, correction or archived account can move a Rappen afterwards. Liveness is the owning payment's status.
 */
function writeSkontoParts(
  ctx: WorkspaceContext,
  input: { paymentId: string; allocationId: string; row: PlannedRow; rowIndex: number; legs: PaymentLeg[]; lineIds: string[] },
): void {
  const { row } = input;
  const stored = row.salesSkontoStored;
  if (stored == null || row.skontoBaseMinor === 0) return;
  const booked = partsOfRow(row);
  // The parts in the document's currency, by account and rate era. In a foreign currency a part of a few Rappen can exist on one
  // side only: what has no twin stands on the first row, so the rows always sum to the allocation's own figures.
  const doc = stored.parts.map((p) => ({ ...p }));
  const twin = (b: SkontoPart, index: number): SkontoPart | undefined => {
    const at = b.account === undefined ? (doc.length === booked.length ? index : -1) : doc.findIndex((d) => d.account?.id === b.account?.id && d.supplyDate === b.supplyDate);
    return at < 0 ? undefined : doc.splice(at, 1, { ...(doc[at] as SkontoPart), netMinor: 0, taxMinor: 0 })[0];
  };
  const insert = ctx.store.db.prepare(
    `INSERT INTO payment_skonto_part
       (id, workspace_id, allocation_id, payment_id, target_id, account_id, net_minor, tax_minor, base_net_minor,
        base_tax_minor, tax_code, supply_date, line_positions, given_reason, journal_line_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  const rows = booked.map((b, index) => {
    const at = input.legs.findIndex((l) => l.skontoPart !== undefined && l.skontoPart.row === input.rowIndex && l.skontoPart.index === index);
    const d = twin(b, index);
    return { b, leg: at < 0 ? undefined : input.legs[at], lineId: at < 0 ? null : (input.lineIds[at] ?? null), net: d?.netMinor ?? 0, tax: d?.taxMinor ?? 0 };
  });
  const first = rows[0];
  if (first !== undefined) {
    first.net += doc.reduce((n, d) => n + d.netMinor, 0);
    first.tax += doc.reduce((n, d) => n + d.taxMinor, 0);
  }
  for (const r of rows) {
    const accountId = r.b.account?.id ?? r.leg?.accountId;
    if (accountId === undefined) continue;
    insert.run(
      ctx.ids.next('pskp'), ctx.workspaceId, input.allocationId, input.paymentId, row.targetId, accountId, r.net, r.tax, r.b.netMinor,
      r.b.taxMinor, r.b.taxCode, r.b.supplyDate, JSON.stringify(r.b.positions ?? []), stored.givenReason, r.lineId, now,
    );
  }
  if (stored.givenReason !== null) {
    ctx.audit.record({ entityKind: 'payment', entityId: input.paymentId, action: 'skonto_account_override', actor: ctx.actor, at: now });
  }
}

/** The tax in the currency of the books that an allocation's stored Skonto parts booked; null when it has none (a payment from before). */
function storedSkontoTaxBase(ctx: WorkspaceContext, allocationId: string | null | undefined): number | null {
  if (allocationId == null) return null;
  const row = ctx.store.db
    .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(base_tax_minor), 0) AS tax FROM payment_skonto_part WHERE workspace_id = ? AND allocation_id = ?')
    .get(ctx.workspaceId, allocationId) as { n: number; tax: number };
  return row.n === 0 ? null : row.tax;
}

/** D249: an entry's line ids in insertion order (A02 inserts the lines in the order they were given). */
function entryLineIds(ctx: WorkspaceContext, entryId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
        WHERE l.entry_id = ? ORDER BY l.rowid`,
    )
    .all(ctx.workspaceId, entryId) as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * D249: store one row per correction piece, insert-only, with the journal line it booked (read back by the
 * leg's index, never matched by value). A recovery of a LEGACY write-off first writes that write-off's one
 * untagged piece (its gross on the loss account, as it booked), owned by the legacy allocation, once.
 */
function writeCorrectionPieces(
  ctx: WorkspaceContext,
  input: { paymentId: string; allocationId: string; row: PlannedRow; rowIndex: number; legs: PaymentLeg[]; lineIds: string[] },
): void {
  const { row } = input;
  const lineFor = (kind: 'write_off' | 'recovery', index: number): string | null => {
    const at = input.legs.findIndex((l) => l.piece !== undefined && l.piece.row === input.rowIndex && l.piece.kind === kind && l.piece.index === index);
    return at < 0 ? null : (input.lineIds[at] ?? null);
  };
  const insert = ctx.store.db.prepare(
    `INSERT INTO payment_vat_piece
       (id, workspace_id, allocation_id, payment_id, target_kind, target_id, kind, recovers_piece_id, line_position,
        account_id, tax_code, supply_date, gross_minor, net_minor, tax_minor, base_gross_minor, base_net_minor,
        base_tax_minor, vat_booked, journal_line_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  const put = (p: CorrectionPiece, kind: 'write_off' | 'recovery', index: number, recovers: string | null): void => {
    insert.run(
      ctx.ids.next('pvat'), ctx.workspaceId, input.allocationId, input.paymentId, row.targetKind, row.targetId, kind,
      recovers, p.position, p.account.id, p.taxCode, p.supplyDate, p.grossMinor, p.netMinor, p.taxMinor,
      p.baseGrossMinor, p.baseNetMinor, p.baseTaxMinor, p.vatBooked ? 1 : 0, lineFor(kind, index), now,
    );
  };
  (row.writeOffPieces ?? []).forEach((p, index) => put(p, 'write_off', index, null));
  row.recoveryPieces.forEach((p, index) => {
    let recovers = p.recoversPieceId;
    if (recovers === null && p.legacyAllocationId !== null && p.legacySource !== null) {
      const legacy = ctx.store.db
        .prepare('SELECT payment_id FROM payment_allocation WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, p.legacyAllocationId) as { payment_id: string };
      recovers = ctx.ids.next('pvat');
      insert.run(
        recovers, ctx.workspaceId, p.legacyAllocationId, legacy.payment_id, row.targetKind, row.targetId, 'write_off',
        null, null, p.legacySource.accountId, null, null, p.legacySource.grossMinor, p.legacySource.grossMinor, 0,
        p.legacySource.baseGrossMinor, p.legacySource.baseGrossMinor, 0, 0, null, now,
      );
    }
    put(p, 'recovery', index, recovers);
  });
}

/** Recompute every touched document's derived status from the allocations that now exist. */
function applyDocumentStatuses(ctx: WorkspaceContext, rows: PlannedRow[]): void {
  for (const row of rows) {
    if (row.targetKind !== 'document') continue;
    const doc = readDocRow(ctx, row.targetId);
    if (doc === undefined) continue;
    const settled = settledMinor(ctx, row.targetKind, row.targetId);
    // K0 critic H1: the guarded write is guarded on the status the PLAN was judged on (`plannedStatus`), never on a
    // read made inside this same transaction, which could not miss. Re-critic R2-L3: this is a second fence, not a
    // guard of its own. `assertPlanStillHolds` (through `targetsStillHold`) already refused any moved target before
    // anything posted, so no test can reach this layer alone; and on its own it would NOT cover a derived status that
    // equals the current one (a further partial payment on a partly paid invoice someone cancelled meanwhile: the write
    // is skipped as a no-op). The plan check is the guard; never drop it on the strength of this line.
    const judged = { id: doc.id, status: row.plannedStatus };
    writeDocumentStatus(ctx, judged, derivedStatus(ctx, row.targetId, settled, doc.total_minor));
    // D78: an allocation against a CREDIT NOTE (a refund payout) shrinks how much of its invoice
    // that credit still offsets, so the invoice's own derived status is re-run at the same choke
    // point: an invoice settled by payment-plus-credit re-opens the moment its relief is paid out
    // in cash instead.
    if (doc.type === 'credit_note' && doc.credited_document_id !== null) {
      refreshSettledByCredit(ctx, doc.credited_document_id);
    }
  }
}

/**
 * The document read models a write returns.
 *
 * This is the whole of the stale-view prevention the design leans on: the surface that posted
 * renders THIS payload instead of re-fetching, so there is no second read to miss and no re-probe
 * keyed on an id that did not change.
 */
function documentEcho(ctx: WorkspaceContext, row: PlannedRow) {
  const doc = readDocRow(ctx, row.targetId);
  const settled = doc === undefined ? 0 : settledMinor(ctx, row.targetKind, row.targetId);
  return {
    id: row.targetId,
    number: doc?.number ?? row.number,
    status: doc?.status ?? row.resultingStatus,
    grossMinor: doc?.total_minor ?? row.grossMinor,
    paidMinor: settled,
    openMinor: (doc?.total_minor ?? row.grossMinor) - settled,
  };
}

/**
 * The vendor-bill twin of `documentEcho`, and it is a SEPARATE field on every response rather than a
 * row inside `documents`.
 *
 * A caller that reads `documents[0].number` and gets a vendor bill's supplier reference has been
 * handed one kind of thing under another kind's name, and the Studio's document surface would link to
 * `/documents/<a bill id>`. The two lists are named for what is in them.
 *
 * `status` is A17's DERIVED word, read through A17's own rule. Nothing is written to the bill.
 */
function vendorBillEchoRow(ctx: WorkspaceContext, row: PlannedRow) {
  const settled = settledMinor(ctx, row.targetKind, row.targetId);
  return {
    id: row.targetId,
    vendorReference: row.number,
    status: displayStatus('posted', settlementStatusFor(row.grossMinor, settled)),
    payableMinor: row.grossMinor,
    paidMinor: settled,
    openMinor: row.grossMinor - settled,
  };
}

/**
 * The dunning-fee twin of `documentEcho`/`vendorBillEchoRow` (critic C3). This capability has no
 * Studio surface and no `suggestPaymentMatches` candidates (D46: per-surface UX belongs to the final
 * UX pass), so the MCP response IS the whole feedback channel: before this echo, a fee-only payment
 * answered `documents: [] vendorBills: []`, indistinguishable from a payment that settled nothing at
 * all. `mapAllocation` already builds `dunningFeeLabel` for `get_payment`; this is the same label on
 * the write path, so a preview, a write and a read-back never disagree about what the fee is called.
 */
function dunningFeeEchoRow(ctx: WorkspaceContext, row: PlannedRow) {
  const settled = settledMinor(ctx, row.targetKind, row.targetId);
  return {
    id: row.targetId,
    number: row.number,
    feeMinor: row.grossMinor,
    paidMinor: settled,
    openMinor: row.grossMinor - settled,
  };
}

/** Split the planned rows into the echoes a response carries, so no list lies about itself. */
function echoes(ctx: WorkspaceContext, rows: readonly PlannedRow[]) {
  return {
    documents: rows.filter((r) => r.targetKind === 'document').map((r) => documentEcho(ctx, r)),
    vendorBills: rows.filter((r) => r.targetKind === 'vendor_bill').map((r) => vendorBillEchoRow(ctx, r)),
    dunningFees: rows.filter((r) => r.targetKind === 'dunning_fee').map((r) => dunningFeeEchoRow(ctx, r)),
  };
}

// --- allocatePayment ------------------------------------------------------------------------------

export interface AllocatePaymentInput {
  paymentId: string;
  allocations: AllocationInput[];
  /** What the caller showed as open, per named document (`seenOpen.ts`). */
  seenOpen?: SeenOpen[];
  /** `PAYMENT_INTENTS.allocate`. Required (P9). */
  intent?: string;
  idempotencyKey: string;
}

/**
 * Allocate a previously parked credit (Guthaben) to open items.
 *
 * There is NO ledger effect: `recordPayment` already booked the whole movement against the
 * receivable, and the credit has been sitting on that same account unallocated. Allocating it moves
 * no money, it records WHICH open items the money that already landed settles. That is why this
 * verb only inserts allocation rows and recomputes derived statuses, and why A14 §4's
 * "reclassification entry only if the initial posting used a suspense split" reduces to no entry at
 * all in this model: nothing was ever parked in a suspense account.
 *
 * A wrong assignment is taken back with `releasePaymentAllocation` (release.ts, US-A14.28).
 */
export function allocatePayment(ctx: WorkspaceContext, input: AllocatePaymentInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const intentErr = requireIntent(input.intent, PAYMENT_INTENTS.allocate);
  if (intentErr) return intentErr;
  const guard = requireString(input.paymentId, 'paymentId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? guardSeenOpen(input.seenOpen);
  if (guard) return guard;

  const scopedKey = JSON.stringify(['allocate_payment', input.paymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'allocate_payment');
  if (replayed !== undefined) return replayed;

  const payment = readPaymentRow(ctx, input.paymentId);
  if (payment === undefined) return err('not_found', { paymentId: input.paymentId });
  if (payment.status !== 'posted') return err('already_reversed', { paymentId: input.paymentId });

  const { seenOpen } = input;
  const misplaced = guardSeenOpen(seenOpen, payment.direction);
  if (misplaced) return misplaced;
  const changed = openAmountChanged(ctx, seenOpen);
  if (changed !== null) return ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'allocate_payment') ?? changed;

  const available = onAccountMinorOf(ctx, payment);
  if (available <= 0) return err('nothing_to_allocate', { paymentId: input.paymentId });

  const allocations = Array.isArray(input.allocations) ? input.allocations : [];
  if (allocations.length === 0) return err('invalid_input', { field: 'allocations' });
  for (const a of allocations) {
    if (a !== null && typeof a === 'object' && ((a.skontoMinor ?? 0) > 0 || (a.writeOffMinor ?? 0) > 0)) {
      // Both carry a LEDGER effect (an Erlösminderung under Art. 41, a receivable loss), and this
      // verb posts nothing at all. Granting either here would close a document with money the
      // journal never saw. Rejected before the transaction opens, so nothing is memoised.
      return err('unsupported', {
        field: 'allocations',
        reason: 'skonto_and_write_off_belong_to_record_payment',
        hint: 'Allocating a parked credit moves no money; reverse and re-record to grant a discount.',
      });
    }
    if (a !== null && typeof a === 'object' && ((a.recoveryMinor ?? 0) > 0 || a.writeOffVat !== undefined || a.writeOffNetAccountId !== undefined)) {
      // D249: a recovery re-declares VAT on the ledger, and this verb posts nothing.
      return err('unsupported', {
        field: 'allocations',
        reason: 'recovery_belongs_to_record_payment',
        hint: 'Allocating a parked credit moves no money; a recovery of a written-off amount is recorded with record_payment.',
      });
    }
    if (a !== null && typeof a === 'object' && a.vatReported !== undefined) {
      return err('unsupported', { field: 'allocations', reason: 'write_off_belongs_to_record_payment', hint: 'Allocating a parked credit writes nothing off, so nobody asks how the VAT was reported.' });
    }
    if (a !== null && typeof a === 'object' && (a.feeMinor ?? 0) > 0) {
      // US-A14.13: Bankspesen are a ledger leg (6940/6900) of the payment that arrived short, and this verb
      // posts nothing: a fee here would close an invoice with a charge the journal never saw.
      return err('unsupported', {
        field: 'allocations',
        reason: 'fee_belongs_to_record_payment',
        hint: 'Allocating a parked credit moves no money; a fee the bank deducted is stated when the payment is recorded.',
      });
    }
    if (a !== null && typeof a === 'object' && (a.bankChargeMinor ?? 0) > 0) {
      return err('unsupported', { field: 'allocations', reason: 'fee_belongs_to_record_payment', hint: "Our bank's charge is stated when the payment is recorded (record_payment, bankChargeMinor)." });
    }
  }

  // THE TARGET SIDE MUST MATCH THE SIDE THE PAYMENT'S OWN ENTRY BOOKED (A17-C1). `buildLegs` and
  // the mixed-target guard both live on the POSTING path; this verb posts nothing, so without this
  // check the two rules are bypassed by splitting the work across two calls: a payment whose entry
  // parked the cash on 1100 Debitoren could "settle" a vendor bill, leaving the bill reporting
  // `paid` while 2000 Kreditoren still carries it. The fact consulted is the JOURNAL, not
  // `counterparty_kind`: the caller-supplied kind is exactly the label this module already decided
  // not to trust when it made the leg side follow the target. Existing allocations match the
  // entry's side because `planPayment` refuses a side contradiction at RECORD time too (A17-R1,
  // the label-versus-target guard beside the mixed-target one): the two guards together mean no
  // path, one-call or split, books a settlement against the wrong side of the books.
  const entrySide = entrySettlementSide(ctx, payment.journal_entry_id);
  // A payment whose entry settled NO recognised allocation control account (neither 1100 Debitoren
  // nor 2000 Kreditoren) has no open item on the books for any target to clear, so nothing may be
  // allocated against it. Before D95 an allocatable parked credit (`available > 0`) ALWAYS sat on
  // 2000 or 1100, so this was unreachable; the D95 employee-payable reimbursement is the first path
  // that parks a credit OFF a control account (on 2260). That liability is cleared solely by E02's
  // approve->reimburse cycle, never by an A16 allocation. Refused here so `entrySide === null` can
  // never mean "no restriction, allow": a 2260 credit can otherwise mark a 2000 bill (or a 1100
  // invoice) settled in the sub-ledger while the control account it never touched stays open, and
  // the sub-ledger and the GL diverge. On the two shipped sides entrySide is 'payable' /
  // 'receivable' / 'mixed' and this is inert, so ordinary allocation is byte-for-byte unchanged.
  if (entrySide === null) {
    return err('allocation_target_side_mismatch', {
      field: 'allocations',
      paymentId: payment.id,
      entrySide: null,
      reason:
        'this payment settled neither 1100 Debitoren nor 2000 Kreditoren: an employee-payable ' +
        'reimbursement is cleared by its own reimburse cycle and can never be allocated against a ' +
        'vendor bill or a customer document',
    });
  }
  for (const [i, a] of allocations.entries()) {
    if (a === null || typeof a !== 'object') continue;
    const kind =
      a.targetKind ??
      (a.vendorBillId !== undefined ? 'vendor_bill' : a.dunningItemId !== undefined ? 'dunning_fee' : 'document');
    const requiredSide = kind === 'vendor_bill' ? 'payable' : 'receivable';
    if (entrySide !== null && entrySide !== requiredSide) {
      // Three sides, three sentences (A17-R4): a `mixed` entry must not be described as either
      // clean side, or the prose contradicts the refusal it accompanies.
      const reason =
        entrySide === 'receivable'
          ? 'this payment posted against 1100 Debitoren: it can settle customer documents, never a vendor bill'
          : entrySide === 'payable'
            ? 'this payment posted against 2000 Kreditoren: it can settle vendor bills, never a customer document'
            : 'this payment entry moved BOTH 1100 Debitoren and 2000 Kreditoren, which no settlement plan produces: nothing may be allocated against it';
      return err('allocation_target_side_mismatch', {
        field: `allocations[${i}]`,
        paymentId: payment.id,
        targetKind: kind,
        entrySide,
        reason,
      });
    }
  }

  const replan: RecordPaymentInput = {
    direction: payment.direction,
    date: payment.date,
    amountMinor: payment.amount_minor,
    currency: payment.currency,
    bankAccountId: payment.bank_account_id,
    allocations,
    intent: PAYMENT_INTENTS.record,
    idempotencyKey: input.idempotencyKey,
  };
  // The rate the payment was booked at, never one looked up again: the store may hold none for its day, or another.
  if (payment.fx_rate !== null) replan.fxRate = payment.fx_rate;
  if (payment.counterparty_kind !== null) replan.counterpartyKind = payment.counterparty_kind;
  // The replan RESOLVES where a fresh input is refused, and the asymmetry is deliberate. This id is
  // already on a posted, frozen row: refusing it would strand a parked Guthaben whose counterparty was
  // merged, leaving a credit that can never be allocated. Resolving redirects a read of an append-only
  // fact without rewriting it, which is what `resolveContactRef` exists for. Nothing about the payment
  // row is updated here (only allocation rows are written), so no frozen column moves.
  if (payment.counterparty_id !== null) {
    replan.counterpartyId = resolveContactRef(ctx, payment.counterparty_id)?.id ?? payment.counterparty_id;
  }

  const planned = planPayment(ctx, replan, {
    existingAllocatedMinor: payment.amount_minor - available,
  });
  if (!planned.ok) return planned.error;
  const plan = planned.plan;
  if (plan.blocker !== null) return err(String(plan.blocker.code), plan.blocker);

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'allocate_payment', () => {
      // Round 5: the credit and every target's open amount are re-read inside this transaction, so two
      // allocations of one Guthaben can never together exceed it.
      assertStillSeen(ctx, seenOpen);
      const forecast = seenOpen === undefined ? null : afterPayment(ctx, { ...plan, onAccountMinor: 0 }, seenOpen);
      assertPlanStillHolds(ctx, plan.rows, { paymentId: payment.id, availableMinor: available });
      for (const row of plan.rows) writeAllocationRow(ctx, payment.id, row, payment.journal_entry_id);
      applyDocumentStatuses(ctx, plan.rows);
      // D178 E3 (owner, 21.10.2026): a Guthaben from a bank line whose receipt VAT was booked (setting
      // `bank.anzahlung_vat`) clears the share of that VAT the applied cash carries, because the invoice
      // books its own. The ONE exception to "this verb posts nothing", and only for such a Guthaben; a
      // refusal aborts the whole application (nothing of it commits). Every other payment is untouched.
      const appliedAfter = payment.amount_minor - onAccountMinorOf(
        ctx,
        ctx.store.db.prepare('SELECT * FROM payment WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, payment.id) as PaymentRow,
      );
      // The cash this application applies; the clearing takes its share on the cumulative figure it records.
      const appliedBefore = payment.amount_minor - available;
      const cleared = clearAnzahlungVatOnAllocation(ctx, { id: payment.id, amountMinor: payment.amount_minor }, appliedAfter - appliedBefore, appliedBefore);
      if (cleared !== null) throw new PaymentAbort(cleared);
      ctx.audit.record({
        entityKind: 'payment',
        entityId: payment.id,
        action: 'allocate',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      const after = ctx.store.db
        .prepare('SELECT * FROM payment WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, payment.id) as PaymentRow;
      return ok({
        paymentId: payment.id,
        entryId: payment.journal_entry_id,
        onAccountMinor: onAccountMinorOf(ctx, after),
        ...echoes(ctx, plan.rows),
        ...(seenOpen === undefined || forecast === null ? {} : { after: settledAfter(ctx, forecast, seenOpen) }),
      });
    }),
  );
}

/** `allocate_payment` as it comes over the wire: the assignment, and beside it the one case past a hold. */
export type AllocatePaymentCall = AllocatePaymentInput & HoldOverride;

const allocateKeySpent = (ctx: WorkspaceContext, input: AllocatePaymentInput): boolean =>
  typeof input.paymentId === 'string' &&
  typeof input.idempotencyKey === 'string' &&
  ctx.store.recallIdempotent<Result>(ctx.workspaceId, JSON.stringify(['allocate_payment', input.paymentId, input.idempotencyKey]), 'allocate_payment') !== undefined;

/**
 * The public verb `allocate_payment` (D172, 26.12.2026): `allocatePayment` behind the question of a hold.
 *
 * ASSIGNING PARKED MONEY TO A BILL IS A PAYMENT, NOT A SET-OFF. The money left the bank when the Guthaben was booked;
 * the assignment is the moment that money settles THIS bill, which is exactly what a hold forbids until someone looked.
 * So it is refused under both values of `bills.hold_stops` (the setting decides only the set-off of a credit note or an
 * Anzahlung), with `record_payment`'s words, and one case passes with the same override, rights and reason.
 *
 * Asked and written in ONE write transaction, as `recordPaymentAsked` does: a hold another connection sets meanwhile
 * counts, and the record of an override stands or falls with its assignment. A key that already assigned answers from
 * the store before anything is asked. What assigns beside the verb (the core `allocatePayment`) is not asked.
 */
export function allocatePaymentAsked(ctx: WorkspaceContext, call: AllocatePaymentCall): Result {
  const { overrideHold, overrideHoldReason, ...input } = call;
  if (!namesVendorBill(input.allocations) && overrideHold === undefined) return allocatePayment(ctx, input);
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const intentErr = requireIntent(input.intent, PAYMENT_INTENTS.allocate);
  if (intentErr) return intentErr;
  const guard = requireString(input.paymentId, 'paymentId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (allocateKeySpent(ctx, input)) return allocatePayment(ctx, input);
  return runGuarded(() =>
    ctx.store.tx(() => {
      if (allocateKeySpent(ctx, input)) return allocatePayment(ctx, input);
      // A payment this book does not know says so before any bill is looked at.
      if (readPaymentRow(ctx, input.paymentId) === undefined) return err('not_found', { paymentId: input.paymentId });
      const asked = holdQuestion(ctx, input, { overrideHold, overrideHoldReason });
      if ('refusal' in asked) return asked.refusal;
      const assigned = allocatePayment(ctx, input);
      if (!assigned.ok) throw new PaymentAbort(assigned);
      for (const p of asked.passed) recordHoldOverride(ctx, { vendorBillId: p.row.id, paymentId: input.paymentId, hold: p.hold, reason: asked.reason as string });
      return assigned;
    }),
  );
}

/** What an agent's assignment is told before it becomes a proposal: one on a held bill could never be approved (D172). */
export function allocationProposalRefusal(ctx: WorkspaceContext, call: AllocatePaymentCall): Result | undefined {
  const { overrideHold, overrideHoldReason, ...input } = call;
  if (allocateKeySpent(ctx, input)) return undefined;
  const asked = holdQuestion(ctx, input, { overrideHold, overrideHoldReason });
  return 'refusal' in asked ? asked.refusal : undefined;
}

/** What a waiting proposal of an assignment past a hold warns whoever approves it of, as `paymentProposalWarnings` does. */
export function allocationProposalWarnings(ctx: WorkspaceContext, call: AllocatePaymentCall): Record<string, unknown>[] {
  if (call.overrideHold !== true) return [];
  return heldBillsOf(ctx, call.allocations).map((h) => ({ code: 'pays_despite_hold', vendorBillId: h.row.id, hold: h.hold.code, holdReason: h.hold.reason, reason: saysNoReason(call.overrideHoldReason) ? '' : String(call.overrideHoldReason).trim() }));
}

// --- reversePayment -------------------------------------------------------------------------------

export interface ReversePaymentInput {
  paymentId: string;
  date?: string;
  /** `PAYMENT_INTENTS.reverse`. Required (P9). */
  intent?: string;
  idempotencyKey: string;
}

/** Whether a payment reimbursed an expense claim or paid an employee an advance on expenses. */
function paysExpenses(ctx: WorkspaceContext, paymentId: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT 1 FROM expense_claim WHERE workspace_id = @ws AND payment_id = @id UNION ALL SELECT 1 FROM expense_advance WHERE workspace_id = @ws AND payment_id = @id LIMIT 1')
      .get({ ws: ctx.workspaceId, id: paymentId }) !== undefined
  );
}

/**
 * Correct a payment the only way an append-only ledger permits: post its reversal (§H-AUDIT).
 *
 * A payment is reversed WHOLE. Its allocations stay on disk exactly as they were written; they stop
 * counting because `settledMinor` only sums the allocations of posted payments, so every document
 * it touched returns to precisely the open amount it had before, derived rather than restored from
 * a remembered figure.
 */
export function reversePayment(ctx: WorkspaceContext, input: ReversePaymentInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const intentErr = requireIntent(input.intent, PAYMENT_INTENTS.reverse);
  if (intentErr) return intentErr;
  const guard =
    requireString(input.paymentId, 'paymentId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['reverse_payment', input.paymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'reverse_payment');
  if (replayed !== undefined) return replayed;

  const payment = readPaymentRow(ctx, input.paymentId);
  if (payment === undefined) return err('not_found', { paymentId: input.paymentId });
  if (payment.status === 'reversed') {
    return err('already_reversed', { paymentId: input.paymentId, reversalEntryId: payment.reversal_entry_id });
  }
  if (payment.journal_entry_id === null) return err('not_posted', { paymentId: input.paymentId });
  // Paying an expense claim or an advance asked for the right that approves expenses, and so does taking it back (`../ledger/undoRights.ts`).
  if (paysExpenses(ctx, payment.id)) {
    const approves = ctx.capabilities.assert('spesen.approve');
    if (!approves.ok) return approves;
  }

  // Integration critic r2 (23.11.2026), an INVARIANT, no setting: a Guthaben whose cash a refund handed back
  // cannot be reversed while that refund stands, or the books would undo the receipt and keep the refund
  // (probe C: 1020 at -1'081.00). Here, in the one chokepoint every route passes (`reverse_payment` over MCP
  // and REST, `reopen_bank_line`, the A21 QR override): the refund is reversed first, then this payment.
  const refunds = ctx.store.db
    .prepare(
      `SELECT n.refund_payment_id AS refundPaymentId, n.amount_minor AS amountMinor
         FROM payment_refund_netting n
         JOIN payment r ON r.workspace_id = n.workspace_id AND r.id = n.refund_payment_id
        WHERE n.workspace_id = ? AND n.guthaben_payment_id = ? AND r.status = 'posted'
        ORDER BY n.rowid`,
    )
    .all(ctx.workspaceId, payment.id) as { refundPaymentId: string; amountMinor: number }[];
  if (refunds.length > 0) {
    return err('payment_refunded', {
      paymentId: payment.id,
      refundPaymentIds: [...new Set(refunds.map((r) => r.refundPaymentId))],
      refundedMinor: refunds.reduce((n, r) => n + r.amountMinor, 0),
      hint: 'reverse the refund first (reopen_bank_line on the refund line), then this payment',
      sentence: {
        en: 'Part of this payment was refunded to the contact. Reverse the refund first, then this payment.',
        'de-CH': 'Ein Teil dieser Zahlung wurde dem Kontakt zurückbezahlt. Storniere zuerst die Rückzahlung, dann diese Zahlung.',
      },
    });
  }

  // Critic 25.11 F4 (D240 sp-pay-advance), an INVARIANT like the refund above: an advance a reimbursement still
  // offsets stands until that claim is reversed, which releases the offset. Otherwise the claim stays
  // `reimbursed` against an advance the books no longer carry.
  const offsetting = claimsOffsettingAdvancePayment(ctx, payment.id);
  if (offsetting.length > 0) {
    return err('advance_offset_in_claim', {
      paymentId: payment.id,
      claimIds: offsetting,
      hint: 'this advance is set off against a reimbursed claim: reverse that claim first (expense_claim_reverse, or its reimbursement payment), which releases the offset, then this payment',
      sentence: {
        en: 'This advance is set off against an expense claim. Reverse that claim first, then this payment.',
        'de-CH': 'Dieser Vorschuss ist mit einer Spesenabrechnung verrechnet. Storniere zuerst die Abrechnung, dann diese Zahlung.',
      },
    });
  }

  // D249 guard 4: a write-off whose piece a live recovery recovers stands until that recovery is reversed, or
  // the recovery's re-declared VAT would stand on a loss that no longer is.
  const recoveredBy = ctx.store.db
    .prepare(
      `SELECT DISTINCT r.payment_id AS paymentId
         FROM payment_vat_piece w
         JOIN payment_vat_piece r ON r.workspace_id = w.workspace_id AND r.recovers_piece_id = w.id
         JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
        WHERE w.workspace_id = ? AND w.payment_id = ? AND w.kind = 'write_off' AND rp.status = 'posted'
        ORDER BY r.payment_id`,
    )
    .all(ctx.workspaceId, payment.id) as { paymentId: string }[];
  if (recoveredBy.length > 0) {
    return err('write_off_has_recovery', {
      paymentId: payment.id,
      recoveryPaymentIds: recoveredBy.map((r) => r.paymentId),
      hint: 'a recovery of this write-off stands: reverse the recovery first, then this payment',
      sentence: {
        en: 'Part of this write-off was recovered later. Reverse the recovery first, then this payment.',
        'de-CH': 'Ein Teil dieser Ausbuchung wurde später doch bezahlt. Storniere zuerst jene Zahlung, dann diese.',
      },
    });
  }
  // D249 guard 5 (round 1 P1): a recovery of a positioned piece, with a credit note issued after it still live,
  // stands until the credit is cancelled: the credit was capped as if the piece were recovered.
  const creditedAfter = ctx.store.db
    .prepare(
      `SELECT DISTINCT d.id, d.number
         FROM payment_vat_piece r
         JOIN payment_vat_piece w ON w.workspace_id = r.workspace_id AND w.id = r.recovers_piece_id
         JOIN document d ON d.workspace_id = r.workspace_id AND d.credited_document_id = r.target_id
         JOIN journal_entry ce ON ce.id = d.posted_entry_id AND ce.workspace_id = d.workspace_id
         JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
         JOIN journal_entry re ON re.id = rp.journal_entry_id AND re.workspace_id = rp.workspace_id
        WHERE r.workspace_id = ? AND r.payment_id = ? AND r.kind = 'recovery' AND r.target_kind = 'document'
          AND w.line_position IS NOT NULL AND d.type = 'credit_note' AND d.status NOT IN ('draft', 'cancelled')
          AND ce.rowid > re.rowid
        ORDER BY d.id`,
    )
    .all(ctx.workspaceId, payment.id) as { id: string; number: string | null }[];
  if (creditedAfter.length > 0) {
    return err('recovery_under_credit_note', {
      paymentId: payment.id,
      creditNotes: creditedAfter,
      hint: 'a credit note issued after this recovery stands: cancel the credit note first, then this payment',
      sentence: {
        en: 'A credit note was issued after this recovery. Cancel the credit note first, then this payment.',
        'de-CH': 'Nach dieser Zahlung wurde eine Gutschrift erstellt. Storniere zuerst die Gutschrift, dann diese Zahlung.',
      },
    });
  }

  // A49 US-A49.6, an INVARIANT like the refund above: a live run was made from what is open on its bills. Reopening a
  // part of one behind it left a run the bank executes and the books refuse (`skonto_needs_full_settlement`).
  const inRun = billInLiveRun(ctx, payment.id);
  if (inRun !== null) return inRun;
  const needed = neededByPrepayment(ctx, payment.id);
  if (needed !== null) return needed;

  const date = input.date ?? bookToday(ctx);
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'reverse_payment', () => {
      // Round 5 of the approval race: the status is read AGAIN inside this one IMMEDIATE transaction. A second
      // connection that reversed the payment after the read above (under its own key) has filed the Storno under
      // the derived key below, so `reverseOwnedEntry` would REPLAY it as ok and this call would stamp
      // `reversed_at` again and write a second audit row. It is refused instead, THROWN so nothing is memoised.
      const fresh = readPaymentRow(ctx, payment.id);
      if (fresh === undefined) throw new PaymentAbort(err('not_found', { paymentId: payment.id }));
      if (fresh.status === 'reversed') {
        throw new PaymentAbort(err('already_reversed', { paymentId: payment.id, reversalEntryId: fresh.reversal_entry_id }));
      }
      // Read under the lock: a release or an assignment since then would leave an invoice paid by a payment that is gone.
      const targets = ctx.store.db
        .prepare(`SELECT DISTINCT a.target_kind, a.target_id FROM payment_allocation a WHERE a.workspace_id = ? AND a.payment_id = ? AND ${liveAllocation('a')}`)
        .all(ctx.workspaceId, input.paymentId) as { target_kind: AllocationTargetKind; target_id: string }[];
      // US-A49.6 again under the lock: another process may have made a run of the bill since.
      const inRunNow = billInLiveRun(ctx, payment.id);
      if (inRunNow !== null) throw new PaymentAbort(inRunNow);
      const neededNow = neededByPrepayment(ctx, payment.id);
      if (neededNow !== null) throw new PaymentAbort(neededNow);
      // A39 L3 (lean critic C1): a payment's entry belongs to THIS verb (`OWNED_REVERSAL_SOURCES`), so the
      // raw journal Storno refuses `owned_by reverse_payment` and the payment row always moves with it.
      const reversed = reverseOwnedEntry(
        ctx,
        {
          entryId: payment.journal_entry_id as string,
          date,
          idempotencyKey: JSON.stringify(['payment_reversal', payment.id]),
        },
        'reverse_payment',
      );
      if (!reversed.ok) throw new PaymentAbort(reversed);
      const reversalId = reversed.reversalId as string;

      // The ONLY update a posted payment ever takes, and the schema's trigger allows exactly this
      // one: the status word plus its reversal stamp. Every money and identity column is frozen.
      // Guarded on the status just read, with a row count of 1 (round 5): the flip happens once.
      const flipped = ctx.store.db
        .prepare(
          "UPDATE payment SET status = 'reversed', reversal_entry_id = ?, reversed_at = ? WHERE workspace_id = ? AND id = ? AND status = 'posted'",
        )
        .run(reversalId, date, ctx.workspaceId, payment.id);
      if (flipped.changes !== 1) throw new PaymentAbort(err('already_reversed', { paymentId: payment.id }));

      // E02 (D95): a reimbursement payment settled 2260 employee-payable through the payableAccountId
      // override with NO allocation to its claim, so nothing in the allocation-unwind below reopens
      // the claim. Reverting it here, INSIDE this tx, is what keeps the claim status in step with the
      // 2260 liability the reversing entry just reopened: `reimbursed -> approved`. A no-op for every
      // ordinary payment (no claim references it). A throw here rolls the whole reversal back.
      revertReimbursedClaimsForPayment(ctx, payment.id);
      // US-A14.11: a Werkbank Anzahlung carries its receipt VAT in its OWN entry (reversed just above); the
      // clearings its applications posted are reversed with it, or the tax would stay owed twice. A bank line's
      // Guthaben is not touched here: its receipt VAT is the decision's entry and `reopen_bank_line` reverses
      // both (it reverses this payment first and skips a clearing already reversed).
      for (const clearing of liveAnzahlungVatClearingsOfOwnEntry(ctx, payment.id, payment.journal_entry_id as string)) {
        const undone = reverseOwnedEntry(
          ctx,
          { entryId: clearing, date, idempotencyKey: JSON.stringify(['payment_reversal_anzahlung_vat', payment.id, clearing]) },
          'reverse_payment',
        );
        if (!undone.ok) throw new PaymentAbort(undone);
      }
      // V12: a reclassified bill took this payment's Skonto with it, in an entry of its own per payment. The mirror above
      // puts the Skonto back where the payment booked it, so that move goes back with it, or it would stand twice.
      for (const move of liveSkontoMovesOfPayment(ctx, payment.id)) {
        const undone = reverseOwnedEntry(
          ctx,
          { entryId: move, date, idempotencyKey: JSON.stringify(['payment_reversal_skonto_move', payment.id, move]) },
          VENDOR_BILL_REVERSAL_OWNER,
        );
        if (!undone.ok) throw new PaymentAbort(undone);
      }
      // N04 (D183): reversing a payment an AUTOMATIC booking created pauses the grant that booked it.
      autobookAfterPaymentReversed(ctx, payment.id);

      const documents: { id: string; number: string | null; status: string; grossMinor: number; paidMinor: number; openMinor: number }[] = [];
      // A vendor bill needs NO unwinding step at all, and that is the payoff of deriving its
      // settlement status rather than storing one: `settledOnVendorBill` sums the allocations of
      // POSTED payments only, so the moment this payment's status flips to `reversed` every bill it
      // touched reads `unpaid` again. There is nothing to restore and nothing that can be forgotten.
      // The bills are still REPORTED, so a caller can see what re-opened.
      const vendorBills: { id: string; vendorReference: string | null; status: string; payableMinor: number; paidMinor: number; openMinor: number }[] = [];
      for (const t of targets) {
        if (t.target_kind === 'vendor_bill') {
          const bill = ctx.store.db
            .prepare('SELECT id, vendor_reference, payable_minor FROM vendor_bill WHERE workspace_id = ? AND id = ?')
            .get(ctx.workspaceId, t.target_id) as
            | { id: string; vendor_reference: string | null; payable_minor: number }
            | undefined;
          if (bill === undefined) continue;
          const settled = settledMinor(ctx, t.target_kind, t.target_id);
          vendorBills.push({
            id: bill.id,
            vendorReference: bill.vendor_reference,
            status: displayStatus('posted', settlementStatusFor(bill.payable_minor, settled)),
            payableMinor: bill.payable_minor,
            paidMinor: settled,
            openMinor: bill.payable_minor - settled,
          });
          continue;
        }
        if (t.target_kind !== 'document') continue;
        const doc = readDocRow(ctx, t.target_id);
        // US-A14.26: a cancelled document is not re-opened, or what other payments once paid would bring it back as `partially_paid`.
        if (doc === undefined || doc.status === 'cancelled') continue;
        // Recomputed, not restored: the allocations of a reversed payment simply stop counting.
        const settled = settledMinor(ctx, t.target_kind, t.target_id);
        writeDocumentStatus(ctx, doc, derivedStatus(ctx, t.target_id, settled, doc.total_minor));
        // D78: reversing a refund payout restores the credit note's offset, so the credited
        // invoice's status is re-derived exactly as the allocation write derived it.
        if (doc.type === 'credit_note' && doc.credited_document_id !== null) {
          refreshSettledByCredit(ctx, doc.credited_document_id);
        }
        const after = readDocRow(ctx, t.target_id);
        documents.push({
          id: t.target_id,
          number: after?.number ?? null,
          status: after?.status ?? doc.status,
          grossMinor: doc.total_minor,
          paidMinor: settled,
          openMinor: doc.total_minor - settled,
        });
      }

      ctx.audit.record({
        entityKind: 'payment',
        entityId: payment.id,
        action: 'reverse',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });

      return ok({ paymentId: payment.id, reversalEntryId: reversalId, reversedAt: date, documents, vendorBills });
    }),
  );
}

/**
 * A47: a payment stays while an Anzahlung stands on it: its Anzahlungsrechnung was paid back or written off (M6), or its
 * Skonto lowered the input VAT that a set-off on the bill was measured on (O4).
 */
function neededByPrepayment(ctx: WorkspaceContext, paymentId: string): Result | null {
  const bills = ctx.store.db
    .prepare(
      `SELECT a.target_id AS id, SUM(a.amount_minor) AS paid, SUM(COALESCE(a.skonto_vat_minor, 0)) AS skontoVat FROM payment_allocation a
        WHERE a.workspace_id = ? AND a.payment_id = ? AND a.target_kind = 'vendor_bill' AND ${liveAllocation('a')} GROUP BY a.target_id ORDER BY a.target_id`,
    )
    .all(ctx.workspaceId, paymentId) as { id: string; paid: number; skontoVat: number }[];
  for (const bill of bills) {
    const held = paymentStillNeeded(ctx, bill.id, bill.paid) ?? (bill.skontoVat === 0 ? null : heldByKeptVat(ctx, bill.id));
    if (held !== null) return held;
  }
  return null;
}

/** US-A49.6: the refusal to reverse a payment while a bill it settles is in a live payment run, or null. */
function billInLiveRun(ctx: WorkspaceContext, paymentId: string): Result | null {
  const bills = ctx.store.db
    .prepare("SELECT DISTINCT target_id AS id FROM payment_allocation WHERE workspace_id = ? AND payment_id = ? AND target_kind = 'vendor_bill' ORDER BY target_id")
    .all(ctx.workspaceId, paymentId) as { id: string }[];
  const inRuns = bills.flatMap(({ id }) => {
    const batchId = liveRunHoldingBill(ctx, id);
    return batchId === null ? [] : [{ vendorBillId: id, batchId }];
  });
  const first = inRuns[0];
  if (first === undefined) return null;
  return err('in_payment_run', {
    paymentId,
    ...first,
    inRuns,
    hint: LIVE_RUN_HINT,
    sentence: {
      en: 'A bill this payment settles is in a payment run. Take it out of the run or discard the run first, then reverse this payment.',
      'de-CH': 'Eine Rechnung dieser Zahlung liegt in einem Zahlungslauf. Nimm sie zuerst heraus oder verwirf den Lauf, dann storniere diese Zahlung.',
    },
  });
}

// --- Reads ----------------------------------------------------------------------------------------

function readPaymentRow(ctx: WorkspaceContext, id: string): PaymentRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM payment WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as PaymentRow | undefined;
}

function mapPayment(ctx: WorkspaceContext, row: PaymentRow) {
  const stored = ctx.store.db
    .prepare(`SELECT a.*, ${releasedDaySql('a')} AS released_on FROM payment_allocation a WHERE a.workspace_id = ? AND a.payment_id = ? ORDER BY a.rowid`)
    .all(ctx.workspaceId, row.id) as (AllocationRow & { released_on: string | null })[];
  // US-A14.28: what stands, and beside it what was taken off again (who, when, why). A release is never listed as money.
  const releases = new Map(stored.filter((a) => a.releases_allocation_id !== null).map((a) => [a.releases_allocation_id as string, a]));
  const allocations = stored.filter((a) => a.releases_allocation_id === null && !releases.has(a.id));
  const allocatedMinor = allocations.reduce((n, a) => n + (a.released_on === null ? a.payment_amount_minor : 0), 0);
  const bank = ctx.store.db
    .prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, row.bank_account_id) as { number: string; name: string } | undefined;
  // `get_payment` and `list_payments` report WHO THE MONEY IS WITH TODAY, which after a merge is the
  // survivor and not the retired duplicate the frozen column still names. No `mergedFrom` is added to
  // this block on purpose: the caller passed a `paymentId`, so nothing they asked for was redirected,
  // and the counterparty is derived data rather than an echo of their input. `customer_balance`, where
  // a caller DOES pass a contact id and can get a different one back, reports the redirect explicitly.
  const party = resolveContactRef(ctx, row.counterparty_id);
  return {
    id: row.id,
    direction: row.direction,
    date: row.date,
    amountMinor: row.amount_minor,
    currency: row.currency,
    baseAmountMinor: row.base_amount_minor,
    bankAccount: { id: row.bank_account_id, number: bank?.number ?? null, label: bank?.name ?? null },
    counterparty:
      party === null ? null : { kind: row.counterparty_kind, id: party.id, name: party.name },
    refundReason: row.refund_reason,
    reference:
      row.reference_value === null
        ? null
        : {
            kind: row.reference_kind,
            value: row.reference_value,
            display: formatReference((row.reference_kind ?? 'free_text') as ReferenceKind, row.reference_value),
          },
    status: row.status,
    source: row.source,
    journalEntryId: row.journal_entry_id,
    reversalEntryId: row.reversal_entry_id,
    reversedAt: row.reversed_at,
    // A39 L3 (critic M3 lean): the bank line whose live decision holds this payment's entry. Such a
    // payment is undone on that line (`reopen_bank_line`), never by `reverse_payment`, which refuses
    // `owned_by`; the Studio offers the line instead of a Storno that could only fail.
    bankLineId: row.status === 'reversed' || row.journal_entry_id === null ? null : claimHolderOf(ctx, row.journal_entry_id),
    allocatedMinor,
    onAccountMinor: row.amount_minor - allocatedMinor,
    // US-A14.26: `released` = its document was cancelled since; the cash counts in `onAccountMinor` again.
    allocations: allocations.map((a) => ({ ...mapAllocation(ctx, a), ...(a.released_on !== null ? { released: true } : {}) })),
    releasedAllocations: stored.flatMap((a) => {
      const release = releases.get(a.id);
      if (release === undefined) return [];
      return [{ ...mapAllocation(ctx, a), releasedAt: release.created_at, releasedBy: release.released_by, releaseReason: release.release_reason }];
    }),
    createdBy: row.created_by,
    createdAt: row.created_at,
    duplicateReason: row.duplicate_reason,
  };
}

function mapAllocation(ctx: WorkspaceContext, a: AllocationRow) {
  const doc = a.target_kind === 'document' ? readDocRow(ctx, a.target_id) : undefined;
  // A bill's recognisable label is the SUPPLIER's own invoice number: A17 assigns no number of its
  // own, because the document a Kreditor is identified by was written by somebody else.
  const bill =
    a.target_kind === 'vendor_bill'
      ? (ctx.store.db
          .prepare('SELECT vendor_reference FROM vendor_bill WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, a.target_id) as { vendor_reference: string | null } | undefined)
      : undefined;
  // A booked fee's recognisable label, the SAME one `readTarget` showed before the payment posted:
  // shared through `dunningFeeLabel` so a preview and its later `get_payment` read never disagree.
  const feeItem =
    a.target_kind === 'dunning_fee'
      ? (ctx.store.db
          .prepare('SELECT number, level FROM dunning_item WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, a.target_id) as { number: string | null; level: number } | undefined)
      : undefined;
  return {
    id: a.id,
    targetKind: a.target_kind,
    targetId: a.target_id,
    targetNumber:
      doc?.number ?? bill?.vendor_reference ?? (feeItem === undefined ? null : dunningFeeLabel(feeItem.number, feeItem.level)),
    amountMinor: a.amount_minor,
    paymentAmountMinor: a.payment_amount_minor,
    baseAmountMinor: a.base_amount_minor,
    skontoMinor: a.skonto_minor,
    skontoVatMinor: a.skonto_vat_minor,
    writeoffMinor: a.writeoff_minor,
    feeMinor: a.fee_minor,
    taxBaseMinor: a.tax_base_minor,
    taxAmountMinor: a.tax_amount_minor,
    recognizedAt: a.recognized_at,
    journalEntryId: a.journal_entry_id,
    recoveryMinor: a.recovery_minor ?? 0,
    ...((a.bank_charge_minor ?? 0) > 0 ? { bankChargeMinor: a.bank_charge_minor } : {}),
    writeOffVat: a.writeoff_vat_mode ?? null,
    writeOffReason: a.writeoff_reason ?? null,
    vatPieces: allocationPieces(ctx, a.id),
  };
}

/** D249: the correction pieces an allocation booked, for `get_payment`. §H-TENANT on the read. */
function allocationPieces(ctx: WorkspaceContext, allocationId: string) {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.kind, p.line_position, p.tax_code, p.supply_date, a.number AS account_number, p.gross_minor, p.net_minor,
              p.tax_minor, p.vat_booked
         FROM payment_vat_piece p JOIN account a ON a.id = p.account_id AND a.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.allocation_id = ? ORDER BY p.rowid`,
    )
    .all(ctx.workspaceId, allocationId) as {
    kind: string;
    line_position: number | null;
    tax_code: string | null;
    supply_date: string | null;
    account_number: string;
    gross_minor: number;
    net_minor: number;
    tax_minor: number;
    vat_booked: number;
  }[];
  return rows.map((r) => ({
    kind: r.kind,
    position: r.line_position,
    taxCode: r.tax_code,
    supplyDate: r.supply_date,
    accountNumber: r.account_number,
    grossMinor: r.gross_minor,
    netMinor: r.net_minor,
    taxMinor: r.tax_minor,
    vatBooked: r.vat_booked === 1,
  }));
}

export function getPayment(ctx: WorkspaceContext, input: { paymentId: string }): Result {
  const guard = requireString(input.paymentId, 'paymentId');
  if (guard) return guard;
  const row = ctx.store.db
    .prepare('SELECT * FROM payment WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.paymentId) as PaymentRow | undefined;
  if (row === undefined) return err('not_found', { paymentId: input.paymentId });
  return ok({ payment: withReleaseRules(ctx, row, mapPayment(ctx, row)) });
}

/** US-A14.28: beside each standing assignment, why it cannot be taken off its invoice (null: it can). Detail only, never the list. */
function withReleaseRules(ctx: WorkspaceContext, row: PaymentRow, mapped: ReturnType<typeof mapPayment>) {
  if (row.status !== 'posted') return mapped;
  const byId = ctx.store.db.prepare('SELECT * FROM payment_allocation WHERE workspace_id = ? AND id = ?');
  return {
    ...mapped,
    allocations: mapped.allocations.map((a) => {
      const why = releaseRefusal(ctx, row, byId.get(ctx.workspaceId, a.id) as AllocationRow, onAccountMinorOf(ctx, row));
      return { ...a, notReleasable: why === null ? null : { why, sentence: releaseRefusalSentence(why, mapped.bankLineId !== null) } };
    }),
  };
}

/** The payments among `ids` that `allocate_payment` assigned after they were booked. §H-TENANT on the read. */
function assignedLater(ctx: WorkspaceContext, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = ctx.store.db
    .prepare(`SELECT DISTINCT entity_id FROM audit_log WHERE workspace_id = ? AND entity_kind = 'payment' AND action = 'allocate' AND entity_id IN (SELECT value FROM json_each(?))`)
    .all(ctx.workspaceId, JSON.stringify(ids)) as { entity_id: string }[];
  return new Set(rows.map((r) => r.entity_id));
}

/** The ceiling `list_payments` loads to, mirroring A10's D34 posture: load all, flag truncation. */
export const PAYMENT_LIST_CEILING = 1000;

export function listPayments(
  ctx: WorkspaceContext,
  filter: {
    direction?: string;
    status?: string;
    from?: string;
    to?: string;
    documentId?: string;
    /** Exactly the payment a `record_payment` with this key booked: the way to learn what a lost answer did. */
    idempotencyKey?: string;
    savedViewId?: string;
  } = {},
): Result {
  // G00 has landed, so the parameter resolves instead of refusing. The same one-line seam
  // `list_documents` uses, and the reason it is one line is that G00 knows nothing about payments.
  const viewed = applySavedView(ctx, 'payment', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter;
  const clauses = ['p.workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.direction !== undefined) {
    clauses.push('p.direction = ?');
    params.push(filter.direction);
  }
  if (filter.status !== undefined) {
    clauses.push('p.status = ?');
    params.push(filter.status);
  }
  if (filter.from !== undefined) {
    clauses.push('p.date >= ?');
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    clauses.push('p.date <= ?');
    params.push(filter.to);
  }
  if (filter.documentId !== undefined) {
    // §H-TENANT on BOTH sides of the subquery: the allocation rows are workspace-scoped too, so a
    // foreign document id can never widen the outer result.
    clauses.push(
      `p.id IN (SELECT a.payment_id FROM payment_allocation a WHERE a.workspace_id = ? AND a.target_id = ? AND ${liveAllocation('a')})`,
    );
    params.push(ctx.workspaceId, filter.documentId);
  }
  if (filter.idempotencyKey !== undefined) {
    const guard = requireString(filter.idempotencyKey, 'idempotencyKey');
    if (guard) return guard;
    clauses.push('p.idempotency_key = ?');
    params.push(filter.idempotencyKey);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT p.* FROM payment p WHERE ${clauses.join(' AND ')} ORDER BY p.date DESC, p.rowid DESC LIMIT ?`,
    )
    .all(...params, PAYMENT_LIST_CEILING + 1) as PaymentRow[];
  const truncated = rows.length > PAYMENT_LIST_CEILING;
  // Read for one document only: its page offers to take a payment back, and `reverse_payment` takes the whole booking.
  // Money parked first and assigned later is not undone that way, so the read says which one that is.
  const later = filter.documentId === undefined ? new Set<string>() : assignedLater(ctx, rows.map((r) => r.id));
  const payments = (truncated ? rows.slice(0, PAYMENT_LIST_CEILING) : rows).map((r) => ({ ...mapPayment(ctx, r), ...(later.has(r.id) ? { assignedLater: true } : {}) }));
  return ok({ payments, truncated, total: payments.length, ceiling: PAYMENT_LIST_CEILING });
}

/**
 * Set the write-off threshold (owner decision P4: configurable, default CHF 1.00).
 *
 * This governs ONE thing: whether the surface may offer a one-click "Differenz ausbuchen" for a
 * residual. It never limits what may be written off, because a real Debitorenverlust is larger than
 * a Rappen and has to stay recordable when it is stated deliberately.
 *
 * It is a product setting and not a statutory one. In particular it is NOT a 5-Rappen rounding
 * rule: no rounding provision exists in the MWSTG, the WZG or the MünzV, and the 0.05 floor is a
 * consequence of the 1-Rappen coin's withdrawal in 2007, so nothing in A14 rounds a booked figure.
 */
export function setWriteOffThreshold(
  ctx: WorkspaceContext,
  input: { thresholdMinor: number; idempotencyKey: string },
): Result {
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!isNonNegativeMinor(input.thresholdMinor)) {
    return err('invalid_input', { field: 'thresholdMinor' });
  }
  return ctx.store.rememberIdempotent(
    ctx.workspaceId,
    input.idempotencyKey,
    'set_write_off_threshold',
    () => {
      ctx.store.db
        .prepare(
          `INSERT INTO payment_config (workspace_id, write_off_threshold_minor) VALUES (?, ?)
             ON CONFLICT (workspace_id) DO UPDATE SET write_off_threshold_minor = excluded.write_off_threshold_minor`,
        )
        .run(ctx.workspaceId, input.thresholdMinor);
      return ok({ writeOffThresholdMinor: input.thresholdMinor });
    },
  );
}

/** What a document's payment panel needs: the open amount, and every payment that touched it. */
export function documentSettlement(ctx: WorkspaceContext, documentId: string) {
  const doc = readDocRow(ctx, documentId);
  if (doc === undefined) return null;
  const paidMinor = settledMinor(ctx, 'document', documentId);
  return {
    id: doc.id,
    number: doc.number,
    status: doc.status,
    grossMinor: doc.total_minor,
    paidMinor,
    openMinor: doc.total_minor - paidMinor,
  };
}

export { readDocRow as readDocumentRow, settledMinor, SETTLEABLE_STATUSES };
export type { DocRow };
