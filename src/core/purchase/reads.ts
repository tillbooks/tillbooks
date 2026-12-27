/**
 * A17's read models (Pattern P5): the Kreditoren list, one bill, and the ONE settlement derivation.
 *
 * This is the creditor mirror of A16's OP-Liste, and it is deliberately a mirror rather than a copy.
 * A16's shape is reused wholesale: the aging boundaries come from A16's own configuration row (one
 * workspace decides where the buckets cut, once, for both sides of the ledger), the bucket keys come
 * from A16's `bucketKeys`, and the reconciliation is reported the same way it is there.
 *
 * ## The invariant
 *
 *     baseTotalOpenMinor == the posted balance of account 2000 Kreditoren as of today
 *
 * `reconciled` is REPORTED on the list rather than assumed, computed from two genuinely independent
 * derivations: the open amounts come from `vendor_bill` and `payment_allocation`, the target comes from
 * `journal_line`. They agree only if they are both right, which is what makes the read model
 * self-policing as A18 and A20 land: any future movement on 2000 that A17 does not model shows up as
 * `reconciled:false` on a real workspace rather than as a silently wrong total.
 *
 * ## What is NOT modelled, and why it is stated rather than stubbed
 *
 *  - **A parked outgoing payment against a supplier.** A16 lists parked customer payments because they
 *    are part of what 1100 holds. The same is true of 2000, and A14 already carries the row: an
 *    outgoing payment with a supplier counterparty and an unallocated remainder. It is reported as
 *    `onAccountMinor` on the list total so the reconciliation holds, and it is NOT broken out as a row
 *    of its own, because a bill list whose rows are not bills would be a different capability's read.
 *  - **Purchase-side Skonto and creditor payment runs.** A14 refuses the first and A18 owns the
 *    second, so neither can move 2000 today.
 */

import { storedLines, lineView } from './vendorBillLines.js';
// A cycle on purpose (reads <-> vendorBill, like reads <-> vendorCredit): the fingerprint hashes the would-be
// posting, which only vendorBill computes. Called at read time, never at module evaluation.
import { approvalFingerprintOf } from './vendorBill.js';
import { creditAppliedToBill, creditBaseAppliedToBill, creditsOpenOn, workspaceOpenCreditMinor } from './vendorCredit.js';
import { prepaymentAppliedToBill, prepaymentBaseAppliedToBill } from './prepaymentFacts.js';
import { effectiveBillCoding } from './billCorrections.js';
import { unusualBillValues } from './billTypos.js';
import type { UnusualValue } from './billTypos.js';
import { accountAbroadOf } from './foreignAccount.js';
import { papersHoldText, papersOwedFor } from './vendorPapers.js';
import { HOLD_WITHOUT_REASON } from './billHold.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalDate, optionalId } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { liveRunOfBill } from '../payments/batchSettlement.js';
import { releasedByAllocation } from '../payments/payment.js';
import { NEVER, addCancelledOpening, addOpening, differencesLeft, paymentDifferencesOverTime, paymentsOnControl, revaluationOnAccount } from '../payments/controlMoney.js';
import type { ControlAllocation, ControlOpening, ControlPayment, ControlPosition, ForeignItems } from '../payments/controlMoney.js';
import { agingBoundariesOf, bucketKeys } from '../debtors/index.js';
import { applySavedView } from '../customization/views.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import {
  VENDOR_BILL_STATUSES,
  VENDOR_BILL_SETTLEMENT_STATUSES,
  displayStatus,
  settlementStatusFor,
} from './enums.js';
import type { VendorBillSettlementStatus, VendorBillStatus } from './enums.js';
import { bookToday } from '../time/day.js';
import { getSetting } from '../settings/settings.js';
import { liveRetentionRelease, retentionSourceOf } from './billRetention.js';
import { billOfAnOrder, hasBookedCredit, dueChangeRule, nextDueOf } from './billDueReads.js';
import type { OpenBillPart } from './billDueReads.js';
import { shareByKey } from '../accounts/costCentreSpread.js';
import { billWorklistOf, PAY_WITHIN_DAYS, PAY_WITHIN_DAYS_MAX } from './billWorklist.js';

/** The reconciliation target (§3, fixed): Kontenrahmen KMU 2000 Kreditoren, from the one role map. */
const PAYABLE_ACCOUNT = ROLE_ACCOUNT_NUMBER.payable;

export interface VendorBillRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  bill_date: string;
  due_date: string | null;
  supply_date: string | null;
  vendor_reference: string | null;
  currency: string;
  amount_is_gross: number;
  net_minor: number;
  tax_code: string | null;
  tax_amount_minor: number;
  gross_minor: number;
  payable_minor: number;
  expense_account_id: string;
  cost_center_id: string | null;
  project_id: string | null;
  receipt_ref: string | null;
  status: VendorBillStatus;
  base_net_minor: number | null;
  base_tax_minor: number | null;
  base_gross_minor: number | null;
  base_payable_minor: number | null;
  fx_rate: string | null;
  entry_id: string | null;
  reversal_entry_id: string | null;
  void_reason: string | null;
  /** D341: what the write-off of a carried-over bill took off it, in the bill's currency. NULL otherwise. */
  written_off_minor?: number | null;
  idempotency_key: string | null;
  created_by: string | null;
  created_at: string;
  posted_at: string | null;
  /** G21: `native` or `migrated`. A migrated bill reaches `posted` with `entry_id` NULL, posting
   *  nothing; its `payable_minor` is part of what 2000 holds via A04's opening line. */
  origin: string;
  /** D237 (kr-use-capture-ref, kr-use-ref-edit): the QR-bill's reference and message, NULL on older bills. */
  payment_reference_kind?: string | null;
  payment_reference?: string | null;
  payment_message?: string | null;
  /** D237 (kr-pay-hold-bill): a Zahlungssperre, with who and when. */
  hold_reason?: string | null;
  held_by?: string | null;
  held_at?: string | null;
  /** D237 (kr-appr-threshold, kr-appr-reject): the second person's approval, or a send-back with its reason. */
  /** D237 (kr-head-received-date): the Eingangsdatum. */
  received_date?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  rejected_reason?: string | null;
  rejected_by?: string | null;
  replaces_bill_id?: string | null;
  tax_stated_minor?: number | null;
  /** D342 point 6: 1 for something to pay that no supplier billed. */
  without_bill?: number;
  rejected_at?: string | null;
  /** D237 (kr-head-note, kr-head-owner). */
  title?: string | null;
  note?: string | null;
  owner_actor?: string | null;
}

/** One bill, §H-TENANT on the lookup. The ONE row reader every A17 verb shares. */
/** What the supplier's own profile says about paying it: its hold (where the book honours holds) and direct debit. */
function supplierStops(ctx: WorkspaceContext, contactId: string): { vendorHoldReason?: string; directDebit?: true } {
  const vendorId = resolveContactRef(ctx, contactId)?.id ?? contactId;
  const profile = ctx.store.db
    .prepare('SELECT payment_hold_reason, direct_debit FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as { payment_hold_reason: string | null; direct_debit: number | null } | undefined;
  if (profile === undefined) return {};
  const hold = profile.payment_hold_reason ?? '';
  return {
    ...(hold !== '' && getSetting<string>(ctx, 'creditor_payments.vendor_hold') === 'honor' ? { vendorHoldReason: hold } : {}),
    ...(profile.direct_debit === 1 ? { directDebit: true as const } : {}),
  };
}

export function readVendorBillRow(ctx: WorkspaceContext, id: unknown): VendorBillRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as VendorBillRow | undefined;
}

/**
 * What has been settled against ONE bill, in Rappen. The whole settlement derivation, in one place.
 *
 * §H-TENANT on BOTH sides of the join, exactly as A14's own `settledMinor` does it: the allocation
 * rows and the payments they belong to are each filtered to this workspace, so a foreign payment can
 * never reduce a local bill's open amount. Allocations of a REVERSED payment are excluded, which is
 * how a reversal re-opens the bill it settled without rewriting a single allocation row.
 */
export function settledOnVendorBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  // The UNBOUNDED read (no `asOf`) is the display semantics: what settles this bill today, which is
  // the posted payments and nothing else. The BOUNDED read is the reconciliation's, and it is a
  // SIGNED sum of EVENTS up to the Stichtag rather than of current statuses (A17-R3's principle on
  // the settlement leg, completed for A17-R6): each allocation counts +1 on the payment's own date
  // and -1 on its reversal's date, inside the window. So a payment dated inside the window still
  // counts while its reversal is dated after it (the ledger holds the debit and not yet the
  // credit), both inside nets to zero exactly as the status read did, and a FUTURE payment
  // reversed today contributes the reversal alone: a negative settled amount matching the 2000
  // credit the ledger already carries.
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(
                (CASE
                   WHEN ? IS NULL THEN (CASE WHEN p.status = 'posted' THEN 1 ELSE 0 END)
                   ELSE ((CASE WHEN p.date <= ? THEN 1 ELSE 0 END)
                         - (CASE WHEN rev.date IS NOT NULL AND rev.date <= ? THEN 1 ELSE 0 END))
                 END)
                * (a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor)
              ), 0) AS total
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = ?
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ?`,
    )
    .get(asOf ?? null, asOf ?? null, asOf ?? null, ctx.workspaceId, ctx.workspaceId, vendorBillId) as {
    total: number;
  };
  // D237 / A49 (kr-cr-apply): a supplier credit set off against the bill settles it like a payment, with no entry.
  // D237 / A47 (kr-cr-prepay): an Anzahlung set off against the bill settles it through its own 2000 entry.
  return row.total + creditAppliedToBill(ctx, vendorBillId, asOf) + prepaymentAppliedToBill(ctx, vendorBillId, asOf);
}

/** Whole days between two ISO calendar dates, in UTC. The same arithmetic A16 uses. */
function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00.000Z`);
  const b = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

function bucketFor(daysOverdue: number, boundaries: readonly number[], keys: readonly string[]): string {
  for (const [i, boundary] of boundaries.entries()) {
    if (daysOverdue <= boundary) return keys[i] as string;
  }
  return keys[keys.length - 1] as string;
}

/** The posted balance of 2000 Kreditoren as of a date: the reconciliation target, from the ledger. */
export function payablesBalanceAsOf(ctx: WorkspaceContext, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_credit_minor - l.base_debit_minor), 0) AS net
         FROM journal_line l
         JOIN account a ON a.id = l.account_id
         JOIN journal_entry e ON e.id = l.entry_id
        WHERE a.workspace_id = ? AND a.number = ? AND e.status = 'posted' AND e.date <= ?`,
    )
    .get(ctx.workspaceId, PAYABLE_ACCOUNT, asOf) as { net: number };
  return row.net;
}

/**
 * What a booked bill put on 2000, in the book's currency; null for a draft. The bill that releases a Garantierückbehalt
 * is in the book's currency by rule and stores no figure of its own for it, so its amount is that figure.
 */
const bookedPayableOf = (row: VendorBillRow): number | null => row.base_payable_minor ?? (row.entry_id === null ? null : row.payable_minor);

/**
 * The base a bill still carries after its settlements (D330, H2): the booked base less the francs each payment really
 * released, share by share as A14 booked them, on the same events as `settledOnVendorBill`. The proportional share of
 * the settled total was a Rappen off its own entries after a part payment. A credit set off against the bill
 * released the francs its row says (D341); an Anzahlung exists in the book currency only, so its amount is its base.
 */
export function openBaseOf(ctx: WorkspaceContext, row: VendorBillRow, paidMinor: number, asOf?: string): number {
  const basePayable = row.base_payable_minor ?? row.payable_minor;
  if (row.payable_minor === 0) return 0;
  if (row.currency === baseCurrencyOf(ctx)) return basePayable - Math.round((basePayable * paidMinor) / row.payable_minor);
  const target = { kind: 'vendor_bill' as const, id: row.id, currency: row.currency, bookedBaseMinor: basePayable, totalMinor: row.payable_minor };
  const allocations = ctx.store.db
    .prepare(
      `SELECT a.id, a.payment_id, a.target_kind, a.target_id, a.amount_minor, a.payment_amount_minor, a.base_amount_minor, a.skonto_minor,
              a.skonto_vat_minor, a.writeoff_minor, a.fee_minor,
              (CASE
                 WHEN @asOf IS NULL THEN (CASE WHEN p.status = 'posted' THEN 1 ELSE 0 END)
                 ELSE ((CASE WHEN p.date <= @asOf THEN 1 ELSE 0 END)
                       - (CASE WHEN rev.date IS NOT NULL AND rev.date <= @asOf THEN 1 ELSE 0 END))
               END) AS weight
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = @ws
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE a.workspace_id = @ws AND a.target_kind = 'vendor_bill' AND a.target_id = @id`,
    )
    .all({ ws: ctx.workspaceId, id: row.id, asOf: asOf ?? null }) as (ControlAllocation & { weight: number })[];
  const released = allocations.reduce((n, a) => (a.weight === 0 ? n : n + a.weight * releasedByAllocation(ctx, target, a)), 0);
  return basePayable - released - creditBaseAppliedToBill(ctx, row.id, asOf) - prepaymentBaseAppliedToBill(ctx, row.id, asOf);
}

/**
 * The payments that moved 2000 and stand on the day (D330, A22 §4a.1): the cash they have not allocated, in their own
 * currency times their own rate, and the explained rest a credit applied at another rate leaves.
 *
 * KEYED ON THE LEG, NOT ON `counterparty_kind` (A17-C5). The leg side follows the allocation TARGET
 * (a vendor-bill target forces the payable side whatever kind the caller stated), so a payment
 * recorded with `counterpartyKind:'customer'` against a vendor bill parks its remainder on 2000 with
 * a `customer` label on the row. The reconciliation compares against the LEDGER, so its on-account
 * term has to read the same fact the ledger holds: the entry's own movement on the payable account.
 * Two rules for one fact is how a correct ledger gets reported as a mismatch.
 *
 * A SUM OF EVENTS, NOT OF STATUSES (A17-R6, the last instance of the R3 class). `p.status` flips
 * the instant a reversal is recorded, while the ledger keeps the payment's 2000 debit until the
 * reversal's own date, so admitting on status made a parked remainder vanish today when its
 * reversal is dated next month. Each payment contributes its remainder once per event inside the
 * window, signed: +1 for the payment on its own date, -1 for the reversal on its date.
 *
 * THE REMAINDER IS CASH, NOT A DIFFERENCE OF FRANCS (D330, H1). Until then this subtracted the allocations' francs at
 * the BILL's rate from the payment's francs at the PAYMENT's rate, so the realised currency difference of a paid EUR
 * bill read as money on account for good. And an allocation to a bill dated after the day leaves the money parked (H3).
 */
export function payablePayments(ctx: WorkspaceContext, asOf: string): ControlPayment[] {
  const read = ctx.store.db.prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? AND id = ?');
  return paymentsOnControl(ctx, PAYABLE_ACCOUNT, asOf, (a) => {
    if (a.target_kind !== 'vendor_bill') return null;
    const bill = read.get(ctx.workspaceId, a.target_id) as VendorBillRow | undefined;
    if (bill === undefined || !billCountsOn(bill, asOf)) return null;
    return { sign: -1, currency: bill.currency, releasedBaseMinor: releasedOff(ctx, bill, a) };
  });
}

/** The francs an allocation released from a bill. */
const releasedOff = (ctx: WorkspaceContext, bill: VendorBillRow, a: ControlAllocation): number =>
  releasedByAllocation(ctx, { kind: 'vendor_bill', id: bill.id, currency: bill.currency, bookedBaseMinor: bookedPayableOf(bill) ?? 0, totalMinor: bill.payable_minor }, a);

/** Does the bill's own posting count on the day? Its void counts through the reversal's date (`workspaceBaseOpenMinor`). */
function billCountsOn(row: VendorBillRow, asOf: string): boolean {
  if (bookedPayableOf(row) === null || row.payable_minor === 0 || row.bill_date > asOf) return false;
  if (row.entry_id === null && row.origin !== 'migrated') return false;
  return !(row.origin === 'migrated' && row.status === 'void' && row.reversal_entry_id === null);
}

/**
 * The money parked on 2000 without a bill, in the base currency: part of what 2000 holds, a debit there. Reported so the
 * reconciliation can hold rather than fail on a legitimate state (see `payablePayments`).
 */
export function supplierOnAccountMinor(ctx: WorkspaceContext, asOf: string): number {
  return payablePayments(ctx, asOf).reduce((n, p) => n + p.parkedBaseMinor, 0);
}

/** The same money payment by payment, money a supplier sent back with the other sign: the rows of `billWorklist.ts` (US-A17.39). */
export interface SupplierOnAccount {
  paymentId: string;
  contactId: string | null;
  date: string;
  reference: string | null;
  currency: string;
  baseMinor: number;
}

export function supplierOnAccountOf(ctx: WorkspaceContext, asOf: string): SupplierOnAccount[] {
  const reference = ctx.store.db.prepare('SELECT reference_value AS reference FROM payment WHERE workspace_id = ? AND id = ?');
  return payablePayments(ctx, asOf)
    .filter((p) => p.parkedBaseMinor !== 0)
    .map((p) => ({ paymentId: p.paymentId, contactId: p.counterpartyId, date: p.date, reference: (reference.get(ctx.workspaceId, p.paymentId) as { reference: string | null }).reference, currency: p.currency, baseMinor: p.parkedBaseMinor }));
}

/** What 2000 is compared with (A16's `receivableTie` on this side). Credit-positive, like `payablesBalanceAsOf`. */
export interface PayableTie {
  openMinor: number;
  onAccountMinor: number;
  payablesBalanceMinor: number;
  /** The unrealised revaluation inside that balance (A22 §4a.5): the bills never carry it. */
  revaluationMinor: number;
  /** Francs a foreign payment left on 2000 that no bill carries, their reason known (A22 §4a.1). */
  settlementDifferenceMinor: number;
  differenceMinor: number;
}

/** The explained rest per currency, debit-positive, less what somebody already realised by hand (A22 §4a.1). */
const payableDifferences = (ctx: WorkspaceContext, asOf: string, payments: readonly ControlPayment[]): Map<string, number> =>
  differencesLeft(ctx, PAYABLE_ACCOUNT, asOf, payments.flatMap((p) => p.differenceParts.map((minor) => ({ currency: p.differenceCurrency, minor }))), () => {
    // The same on every day at once: a bill counts from its own date, and its void leaves what was paid on it.
    const read = ctx.store.db.prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? AND id = ?');
    return paymentDifferencesOverTime(ctx, PAYABLE_ACCOUNT, (a) => {
      const bill = a.target_kind === 'vendor_bill' ? (read.get(ctx.workspaceId, a.target_id) as VendorBillRow | undefined) : undefined;
      if (bill === undefined || !billCountsOn(bill, NEVER)) return null;
      let released: number | undefined;
      return { currency: bill.currency, days: [bill.bill_date], on: (day) => (bill.bill_date > day ? null : { sign: -1, currency: bill.currency, releasedBaseMinor: (released ??= releasedOff(ctx, bill, a)) }) };
    });
  });

export function payableTieAsOf(ctx: WorkspaceContext, asOf: string): PayableTie {
  const payments = payablePayments(ctx, asOf);
  const openMinor = workspaceBaseOpenMinor(ctx, asOf);
  const onAccountMinor = payments.reduce((n, p) => n + p.parkedBaseMinor, 0);
  const settlementDifferenceMinor = 0 - [...payableDifferences(ctx, asOf, payments).values()].reduce((n, minor) => n + minor, 0);
  const payablesBalanceMinor = payablesBalanceAsOf(ctx, asOf);
  const revaluationMinor = 0 - revaluationOnAccount(ctx, PAYABLE_ACCOUNT, asOf);
  const differenceMinor = openMinor - onAccountMinor + settlementDifferenceMinor - (payablesBalanceMinor - revaluationMinor);
  return { openMinor, onAccountMinor, payablesBalanceMinor, revaluationMinor, settlementDifferenceMinor, differenceMinor };
}

/** A22 §4a.1: the open payables per foreign currency as of a day (debit-positive), and the francs 2000 differs from all of its items. */
export function foreignPayablesAsOf(ctx: WorkspaceContext, asOf: string): ForeignItems {
  const base = baseCurrencyOf(ctx);
  const positions = new Map<string, ControlPosition>();
  const add = (currency: string, fcMinor: number, baseMinor: number): void => {
    if (currency === base || (fcMinor === 0 && baseMinor === 0)) return;
    const row = positions.get(currency) ?? { fcMinor: 0, baseMinor: 0 };
    positions.set(currency, { fcMinor: row.fcMinor + fcMinor, baseMinor: row.baseMinor + baseMinor });
  };
  for (const { row, faceMinor, baseMinor } of billsOpenOn(ctx, asOf, base)) add(row.currency, -faceMinor, -baseMinor);
  // D341 (bills-credit): an open credit in another currency is a claim on the supplier, the other side of the bills.
  for (const c of creditsOpenOn(ctx, asOf)) add(c.currency, c.faceMinor, c.baseMinor);
  const payments = payablePayments(ctx, asOf);
  for (const p of payments) add(p.currency, p.parkedMinor, p.parkedBaseMinor);
  for (const [currency, minor] of payableDifferences(ctx, asOf, payments)) add(currency, 0, minor);
  const openings = new Map<string, ControlOpening>();
  for (const bill of ctx.store.db.prepare("SELECT * FROM vendor_bill WHERE workspace_id = ? AND origin = 'migrated'").all(ctx.workspaceId) as VendorBillRow[]) {
    if (billCountsOn(bill, asOf)) addOpening(openings, bill.currency, -bill.payable_minor);
    else if (bill.status === 'void') addCancelledOpening(openings, bill.currency, -bill.payable_minor);
  }
  // Credit-positive to debit-positive: what the account holds beyond its items.
  return { positions, gapMinor: payableTieAsOf(ctx, asOf).differenceMinor, openings };
}

export interface VendorBillView {
  /** US-D00.14a: how many lines the bill has (0: it is its head). With lines, the head's account, amount and code are theirs. */
  lineCount: number;
  /** D237: the reference and message a payment run sends, the hold, and the head fields. */
  paymentReferenceKind: string | null;
  paymentReference: string | null;
  paymentMessage: string | null;
  holdReason: string | null;
  /** Nobody said why (`bills.hold_reason = none`): `holdReason` is the fixed word for that, there so that the hold counts. */
  holdReasonGiven?: false;
  /** D342 (ERP error 17): the country of the supplier's account when it is not CH or LI, while the note is switched on. */
  accountAbroad?: string;
  /** D342 (buy-proof): the papers the supplier owes, while `creditor_payments.vendor_papers` is on and the bill is open. */
  papersOwed?: { name: string; state: string; validUntil: string | null }[];
  /** D342: `holdReason` is the missing papers', not a hold somebody set. */
  heldByPapers?: true;
  /** D172 (26.12.2026): a hold on the supplier that counts in this book, while the bill is open. `record_payment` refuses it `vendor_on_hold`. */
  vendorHoldReason?: string;
  /** The supplier collects by direct debit: no payment run takes this bill. Named while the bill is open. */
  directDebit?: true;
  papersWaivedReason?: string;
  heldBy: string | null;
  heldAt: string | null;
  title: string | null;
  note: string | null;
  ownerActor: string | null;
  origin: string;
  /** D237 (kr-use-reclass, kr-use-vat-correct): true once a posted bill was corrected; the coding fields
   *  below then show the latest correction, the posting stays what it was. */
  corrected: boolean;
  /** D237 (kr-pay-double): the live run (draft or generated) that holds this bill, or null. A bill in a
   *  live run is paid by the run only. */
  liveBatchId: string | null;
  /** D237 (kr-appr-threshold, kr-appr-reject): who approved the bill, and a send-back's reason. */
  approvedBy: string | null;
  rejectedReason: string | null;
  /** Who drafted the bill (the approval asks for another person). */
  createdBy: string | null;
  /** The approval fingerprint (`vbf2:`) of a DRAFT (`approvalFingerprintOf` in vendorBill.ts), null once posted or void: a surface that
   *  approves sends it back as `expectedFingerprint`, so what posts is what the approver saw. */
  approvalFingerprint: string | null;
  /** D340 (bills-typo): on a draft under `bills.typo_check = warn`, the dates or the rate that look mistyped. Absent when none. */
  unusualValues?: UnusualValue[];
  /** D340 (bills-fix): the booked bill this one replaces, and on a voided bill the one that replaced it. */
  replacesBillId?: string;
  replacedByBillId?: string;
  /** D340 point 3: the VAT is the paper's own figure, a few Rappen off the computed one. */
  taxStated?: true;
  /** D340: `correct_vendor_bill` may take this booked bill back and open it again (`bills.correct_booked`). Absent when not. */
  canCorrect?: true;
  /** D341 (bills-due): the due date of this booked, open bill may change (`bills.due_change`), with a reason or freely. Absent when not. */
  dueChange?: 'reason' | 'free';
  /** D342 (bills-parts): the parts the bill is due in, with what is open on each; `nextDueDate` is the first open one. Absent
   *  when the bill is due in one sum. `partsChange`: they may be agreed or changed now (`bills.parts`). */
  parts?: AgedPart[];
  nextDueDate?: string | null;
  partsChange?: true;
  id: string;
  vendorId: string;
  vendorName: string | null;
  billDate: string;
  dueDate: string | null;
  supplyDate: string | null;
  vendorReference: string | null;
  currency: string;
  amountIsGross: boolean;
  netMinor: number;
  taxCode: string | null;
  taxAmountMinor: number;
  grossMinor: number;
  payableMinor: number;
  paidMinor: number;
  openMinor: number;
  baseNetMinor: number | null;
  baseTaxMinor: number | null;
  baseGrossMinor: number | null;
  basePayableMinor: number | null;
  baseOpenMinor: number | null;
  fxRate: string | null;
  expenseAccountId: string;
  expenseAccountNumber: string | null;
  expenseAccountName: string | null;
  costCenterId: string | null;
  projectId: string | null;
  receiptRef: string | null;
  status: VendorBillStatus;
  settlementStatus: VendorBillSettlementStatus;
  /** The one word a screen shows, folded in the ENGINE so both faces read the same status. */
  displayStatus: string;
  entryId: string | null;
  /** D237 (kr-head-own-number): the bill's own voucher number, its entry's number (G05), once posted and numbered. */
  entryNumber: string | null;
  /** D237 (kr-line-retention): the Garantierückbehalt this bill withholds (0: none), the live bill it was released as,
   *  and, on a release bill, the bill whose retention it carries. */
  retentionMinor: number;
  retentionReleaseBillId: string | null;
  retentionSourceBillId: string | null;
  reversalEntryId: string | null;
  voidReason: string | null;
  daysOverdue: number;
  overdue: boolean;
  bucket: string;
  createdAt: string;
  postedAt: string | null;
}

const NO_PAPERS: ReturnType<typeof papersOwedFor> = { owed: [], holds: false, waivedReason: null };

/** D237 (kr-line-retention): the retention facts of one bill (inline, so reads stays below billRetention). */
function retentionFacts(ctx: WorkspaceContext, billId: string): { retentionMinor: number; retentionReleaseBillId: string | null; retentionSourceBillId: string | null } {
  const held = ctx.store.db.prepare('SELECT amount_minor FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, billId) as
    | { amount_minor: number }
    | undefined;
  const released = ctx.store.db
    .prepare(
      `SELECT r.release_bill_id AS id FROM bill_retention_release r JOIN vendor_bill vb ON vb.id = r.release_bill_id AND vb.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.source_bill_id = ? AND vb.status = 'posted' LIMIT 1`,
    )
    .get(ctx.workspaceId, billId) as { id: string } | undefined;
  const source = ctx.store.db.prepare('SELECT source_bill_id AS id FROM bill_retention_release WHERE workspace_id = ? AND release_bill_id = ?').get(ctx.workspaceId, billId) as
    | { id: string }
    | undefined;
  return { retentionMinor: held?.amount_minor ?? 0, retentionReleaseBillId: released?.id ?? null, retentionSourceBillId: source?.id ?? null };
}

/**
 * The settlement half of one bill: paid, open (in the bill's currency and in the base), days overdue, the
 * bucket. ONE derivation, shared by `mapBill` (the row) and `listVendorBills`'s totals, which run it over
 * EVERY matching bill rather than only the rows the ceiling lets through (C7).
 *
 * `onDay` asks the same derivation about a past day: `asOf` then bounds the settlements too, and the bill counts as
 * posted, because the caller admits only the bills open on that day (`openPayablesAsOf`), whatever became of them since.
 */
interface BillOpenFacts {
  paidMinor: number;
  settlement: ReturnType<typeof settlementStatusFor>;
  openMinor: number;
  baseOpenMinor: number | null;
  daysOverdue: number;
  bucket: string;
  /** The day it is due next, and its parts when it is due in several (D342): the age of the bill is its oldest open part's. */
  dueDate: string | null;
  parts: AgedPart[];
}

/** One part of a bill with its own age (D342, bills-parts). */
export interface AgedPart extends OpenBillPart {
  baseOpenMinor: number | null;
  daysOverdue: number;
  bucket: string;
}

/** What each age holds of a bill: one entry, or one per open part. */
export function agesOf(b: { baseOpenMinor: number | null; daysOverdue: number; bucket: string; parts?: readonly AgedPart[] }): readonly { baseOpenMinor: number | null; daysOverdue: number; bucket: string }[] {
  return b.parts === undefined || b.parts.length === 0 ? [b] : b.parts.filter((p) => p.openMinor !== 0);
}

function openFactsOf(
  ctx: WorkspaceContext,
  row: VendorBillRow,
  asOf: string,
  boundaries: readonly number[],
  keys: readonly string[],
  onDay = false,
): BillOpenFacts {
  const posted = onDay || row.status === 'posted';
  const paidMinor = posted ? settledOnVendorBill(ctx, row.id, onDay ? asOf : undefined) : 0;
  const settlement = posted ? settlementStatusFor(row.payable_minor, paidMinor) : 'unpaid';
  const openMinor = posted ? row.payable_minor - paidMinor : 0;
  // D341: on a past day the due date agreed then, whatever was agreed since.
  const { dueDate, parts } = nextDueOf(ctx, row, paidMinor, onDay ? asOf : undefined);
  const lateOf = (due: string | null, minor: number): number => (due === null || minor <= 0 ? 0 : Math.max(0, daysBetween(due, asOf)));
  const daysOverdue = lateOf(dueDate, openMinor);
  // The base open amount is what 2000 still holds for the bill (`openBaseOf`).
  const baseOpenMinor = bookedPayableOf(row) === null || !posted ? null : openBaseOf(ctx, row, paidMinor, onDay ? asOf : undefined);
  // The francs follow the open parts, so the ages of a bill add up to its open amount to the Rappen.
  const shares = posted && baseOpenMinor !== null && openMinor > 0 ? shareByKey(baseOpenMinor, parts.map((p) => p.openMinor)) : null;
  const aged = !posted
    ? []
    : parts.map((p, i) => {
        const late = lateOf(p.dueDate, p.openMinor);
        return { ...p, baseOpenMinor: baseOpenMinor === null ? null : (shares?.[i] ?? 0), daysOverdue: late, bucket: bucketFor(late, boundaries, keys) };
      });
  return { paidMinor, settlement, openMinor, baseOpenMinor, daysOverdue, bucket: bucketFor(daysOverdue, boundaries, keys), dueDate, parts: aged };
}

/** Map one row to the read model, deriving the settlement half from A14's allocations. */
function mapBill(
  ctx: WorkspaceContext,
  row: VendorBillRow,
  asOf: string,
  boundaries: readonly number[],
  keys: readonly string[],
  facts: BillOpenFacts = openFactsOf(ctx, row, asOf, boundaries, keys),
): VendorBillView {
  const { paidMinor, settlement, openMinor, baseOpenMinor, daysOverdue, bucket } = facts;
  const toPay = row.status === 'draft' || openMinor > 0;
  const papers = toPay ? papersOwedFor(ctx, row) : NO_PAPERS;
  // A merge re-points `vendor_bill.contact_id` on a DRAFT only: `vendor_bill_accounting_frozen`
  // freezes it once the bill is posted, so a posted or void bill of a merged-away vendor keeps naming
  // the tombstone (`CONTACT_REF_CLASSES` in sales/contactMerge.ts classes it resolve-on-read). This
  // resolver is what files such a bill under the survivor.
  const party = resolveContactRef(ctx, row.contact_id);
  const abroad = toPay ? accountAbroadOf(ctx, party?.id ?? row.contact_id) : null;
  const coding = effectiveBillCoding(ctx, row);
  const account = ctx.store.db
    .prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, coding.expenseAccountId) as { number: string; name: string } | undefined;
  const liveBatch = row.status === 'posted' ? liveRunOfBill(ctx, row.id) : null;
  // D340 (bills-typo): only a DRAFT can still be put right by typing, however it came in (form, capture, import).
  const unusual = row.status !== 'draft' ? [] : unusualBillValues(ctx, {
    billDate: row.bill_date,
    dueDate: row.due_date,
    supplyDate: row.supply_date,
    receivedDate: row.received_date ?? null,
    currency: row.currency,
    fxRate: row.fx_rate,
  });
  const replacedBy = row.status === 'void'
    ? (ctx.store.db.prepare('SELECT id FROM vendor_bill WHERE workspace_id = ? AND replaces_bill_id = ?').get(ctx.workspaceId, row.id) as { id: string } | undefined)
    : undefined;
  const canCorrect = row.status === 'posted' && row.entry_id !== null && paidMinor === 0 && liveBatch === null && getSetting<string>(ctx, 'bills.correct_booked') !== 'off'
    && liveRetentionRelease(ctx, row.id) === null && retentionSourceOf(ctx, row.id) === null && !billOfAnOrder(ctx, row.id) && !hasBookedCredit(ctx, row.id);
  const dueChange = row.status === 'posted' && openMinor > 0 && liveBatch === null && facts.parts.length === 0 ? dueChangeRule(ctx) : 'off';
  const partsChange = row.status === 'posted' && openMinor > 0 && liveBatch === null && (facts.parts.length > 0 || getSetting<string>(ctx, 'bills.parts') === 'on');

  return {
    id: row.id,
    vendorId: party?.id ?? row.contact_id,
    vendorName: party?.name ?? null,
    billDate: row.bill_date,
    dueDate: row.due_date,
    supplyDate: row.supply_date,
    vendorReference: row.vendor_reference,
    currency: row.currency,
    amountIsGross: row.amount_is_gross === 1,
    netMinor: coding.netMinor,
    taxCode: coding.taxCode,
    taxAmountMinor: coding.taxAmountMinor,
    grossMinor: row.gross_minor,
    payableMinor: row.payable_minor,
    paidMinor,
    openMinor,
    baseNetMinor: coding.baseNetMinor,
    baseTaxMinor: coding.baseTaxMinor,
    baseGrossMinor: row.base_gross_minor,
    basePayableMinor: bookedPayableOf(row),
    baseOpenMinor,
    fxRate: row.fx_rate,
    expenseAccountId: coding.expenseAccountId,
    expenseAccountNumber: account?.number ?? null,
    expenseAccountName: account?.name ?? null,
    costCenterId: coding.costCenterId,
    projectId: row.project_id,
    receiptRef: row.receipt_ref,
    status: row.status,
    settlementStatus: settlement,
    displayStatus: displayStatus(row.status, settlement),
    entryId: row.entry_id,
    entryNumber:
      row.entry_id === null
        ? null
        : ((ctx.store.db.prepare('SELECT display FROM journal_entry_number WHERE workspace_id = ? AND entry_id = ?').get(ctx.workspaceId, row.entry_id) as { display: string } | undefined)?.display ?? null),
    ...retentionFacts(ctx, row.id),
    reversalEntryId: row.reversal_entry_id,
    voidReason: row.void_reason,
    daysOverdue,
    overdue: daysOverdue > 0,
    bucket,
    createdAt: row.created_at,
    postedAt: row.posted_at,
    paymentReferenceKind: row.payment_reference_kind ?? null,
    paymentReference: row.payment_reference ?? null,
    paymentMessage: row.payment_message ?? null,
    holdReason: row.hold_reason ?? (papers.holds ? papersHoldText(papers.owed) : null),
    ...(row.hold_reason === HOLD_WITHOUT_REASON ? { holdReasonGiven: false as const } : {}),
    ...(abroad !== null ? { accountAbroad: abroad } : {}),
    ...(papers.owed.length > 0 ? { papersOwed: papers.owed.map((p) => ({ name: p.name, state: p.state, validUntil: p.validUntil })) } : {}),
    ...(papers.holds && (row.hold_reason ?? null) === null ? { heldByPapers: true as const } : {}),
    ...(papers.waivedReason !== null ? { papersWaivedReason: papers.waivedReason } : {}),
    ...(toPay ? supplierStops(ctx, row.contact_id) : {}),
    heldBy: row.held_by ?? null,
    heldAt: row.held_at ?? null,
    title: row.title ?? null,
    note: row.note ?? null,
    ownerActor: row.owner_actor ?? null,
    origin: row.origin,
    corrected: coding.corrected,
    lineCount: (ctx.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, row.id) as { n: number }).n,
    liveBatchId: liveBatch,
    approvedBy: row.approved_by ?? null,
    rejectedReason: row.rejected_reason ?? null,
    createdBy: row.created_by ?? null,
    approvalFingerprint: row.status === 'draft' ? approvalFingerprintOf(ctx, row) : null,
    ...(unusual.length > 0 ? { unusualValues: unusual } : {}),
    ...(dueChange !== 'off' ? { dueChange } : {}),
    ...(facts.parts.length > 0 ? { parts: facts.parts, nextDueDate: facts.dueDate } : {}),
    ...(partsChange ? { partsChange: true as const } : {}),
    ...(row.replaces_bill_id ? { replacesBillId: row.replaces_bill_id } : {}),
    ...(replacedBy !== undefined ? { replacedByBillId: replacedBy.id } : {}),
    ...(typeof row.tax_stated_minor === 'number' && !coding.corrected ? { taxStated: true as const } : {}),
    ...(row.without_bill === 1 ? { withoutBill: true as const } : {}),
    ...(canCorrect ? { canCorrect: true as const } : {}),
  };
}

/** The read model a write echoes back, so a surface renders THIS instead of re-fetching (D-stale). */
export function vendorBillEcho(ctx: WorkspaceContext, id: string): VendorBillView | null {
  const row = readVendorBillRow(ctx, id);
  if (row === undefined) return null;
  const asOf = bookToday(ctx);
  const boundaries = agingBoundariesOf(ctx);
  return mapBill(ctx, row, asOf, boundaries, bucketKeys(boundaries));
}

export interface ListVendorBillsInput {
  status?: string;
  settlementStatus?: string;
  vendorId?: string;
  from?: string;
  to?: string;
  savedViewId?: string;
  /** D237 (kr-list-search, Fehler): one term over number, supplier, reference, title and amount, on the
   *  server, so a bill beyond the loaded page is found. */
  q?: string;
  /** D237 (kr-list-views): a gross amount floor in the bill's minor units, e.g. a view "offen über CHF 5'000". */
  minAmountMinor?: number;
  /**
   * The bills that were open on this day, whatever happened to them since: the ones the month end counts
   * (`openPayablesAsOf`). The ANSWER then reads as of that day: `asOf`, the totals, the aging, the tie-back to 2000
   * and the `status` and `settlementStatus` filters. Each BILL keeps today's state, which is what can still be paid,
   * and carries the day's beside it: `openAsOfMinor`, `baseOpenAsOfMinor`, `dueDateAsOf`, `displayStatusAsOf`, `daysOverdueAsOf`, `bucketAsOf`.
   */
  openAsOf?: string;
  /** US-A17.39: also say what to do next with each bill, and the groups with their sums (`billWorklist.ts`). Not with a day. */
  worklist?: boolean;
  /** With `worklist`: how many days ahead `pay` looks. */
  payWithinDays?: number;
}

/** The ceiling this list loads to, mirroring A14/A10's posture: load all, flag truncation. */
export const VENDOR_BILL_LIST_CEILING = 1000;

/**
 * In-process options, never an MCP or REST input (the registry passes the input object only).
 * `openOnly`: every posted bill still open and nothing else, with NO ceiling: for the reads that total
 * or pay the open set (the Kreditoren aging per supplier, the payable list and its count), which must
 * not lose the oldest open bills to a ceiling cut over all statuses (C7).
 */
export interface ListVendorBillsOptions {
  openOnly?: boolean;
}

/** The refusal of a list filter that names nothing, for the parameters and for a saved view alike, else null. */
function refusedListFilter(filter: ListVendorBillsInput): Result | null {
  const guard =
    optionalId(filter.vendorId, 'vendorId') ??
    optionalDate(filter.from, 'from') ??
    optionalDate(filter.to, 'to') ??
    optionalDate(filter.openAsOf, 'openAsOf');
  if (guard) return guard;
  if (filter.status !== undefined && !(VENDOR_BILL_STATUSES as readonly string[]).includes(filter.status)) {
    return err('invalid_input', { field: 'status', allowed: [...VENDOR_BILL_STATUSES] });
  }
  if (filter.q !== undefined && (typeof filter.q !== 'string' || filter.q.length > 200)) {
    return err('invalid_input', { field: 'q', reason: 'a search term of at most 200 characters' });
  }
  if (
    filter.minAmountMinor !== undefined &&
    (typeof filter.minAmountMinor !== 'number' || !Number.isSafeInteger(filter.minAmountMinor) || filter.minAmountMinor < 0)
  ) {
    return err('invalid_input', { field: 'minAmountMinor', reason: 'a non-negative integer in minor units' });
  }
  if (
    filter.settlementStatus !== undefined &&
    !(VENDOR_BILL_SETTLEMENT_STATUSES as readonly string[]).includes(filter.settlementStatus)
  ) {
    return err('invalid_input', { field: 'settlementStatus', allowed: [...VENDOR_BILL_SETTLEMENT_STATUSES] });
  }
  return null;
}

/**
 * The Kreditoren list: every bill, its open amount, its aging bucket, and the tie-back to 2000.
 *
 * `settlementStatus` is a DERIVED filter and is therefore applied after the derivation rather than in
 * SQL. That is the honest place for it: filtering on a column that does not exist would be the whole
 * defect this design avoids.
 *
 * C7 (beta readiness): the ceiling bounds the ROWS returned, never the figures. The settlement half is
 * derived for every matching bill, so `baseTotalOpenMinor`, `baseOverdueMinor`, `bucketTotals` and
 * `notDueMinor` (the Kreditoren header, its aging line and the Übersicht tile) are the whole book's,
 * also past 1000 bills; before, they summed only the newest 1000 rows and dropped the oldest, most
 * overdue bills silently.
 */
export function listVendorBills(
  ctx: WorkspaceContext,
  input: ListVendorBillsInput = {},
  options: ListVendorBillsOptions = {},
): Result {
  const refused = refusedListFilter(input);
  if (refused) return refused;
  if (input.worklist !== undefined && typeof input.worklist !== 'boolean') return err('invalid_input', { field: 'worklist' });
  const payWithinDays = input.payWithinDays ?? PAY_WITHIN_DAYS;
  if (!Number.isSafeInteger(payWithinDays) || payWithinDays < 0 || payWithinDays > PAY_WITHIN_DAYS_MAX) {
    return err('invalid_input', { field: 'payWithinDays', reason: `a whole number of days from 0 to ${PAY_WITHIN_DAYS_MAX}` });
  }

  // G00's saved-view seam: the same one-line resolution `list_documents` and `list_payments` use, and
  // it is one line because G00 knows nothing about vendor bills.
  const viewed = applySavedView(ctx, 'vendor_bill', input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;
  // A stored view is held to the same rules as the parameters: a day or a status that is none is refused, never
  // answered as an empty list.
  const refusedView = filter === input ? null : refusedListFilter(filter);
  if (refusedView) return refusedView;
  const day = filter.openAsOf;

  const clauses = ['workspace_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId];
  // With a day the status is the day's too: every bill open on it was posted then, also one voided since.
  if (day !== undefined && filter.status !== undefined && filter.status !== 'posted') clauses.push('0');
  if (day === undefined && filter.status !== undefined) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter.vendorId !== undefined) {
    // Over the merge IDENTITY (US-C00.8, K1 critic finding 2): a posted bill of a merged-away vendor
    // keeps naming the tombstone, so a filter on one id split the survivor's Kreditoren in two. The id
    // is resolved to its survivor and every row of that identity matches, whichever id was asked for.
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, filter.vendorId)?.id ?? filter.vendorId);
    clauses.push(`contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  if (filter.from !== undefined) {
    clauses.push('bill_date >= ?');
    params.push(filter.from);
  }
  if (filter.to !== undefined) {
    clauses.push('bill_date <= ?');
    params.push(filter.to);
  }
  if (typeof filter.minAmountMinor === 'number') {
    clauses.push('gross_minor >= ?');
    params.push(filter.minAmountMinor);
  }
  const q = typeof filter.q === 'string' ? filter.q.trim() : '';
  if (q !== '') {
    // D237 (kr-list-search): the term is a LIKE pattern with its own wildcards escaped (the deals
    // precedent), over the supplier's invoice number, the payment reference, the title, the bill id and
    // the supplier's name; a term that reads as an amount ("5000", "5'000.50") also matches the gross.
    const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const cols = ['vendor_reference', 'payment_reference', 'title', 'id'];
    const parts = cols.map((c) => `lower(coalesce(${c}, '')) LIKE ? ESCAPE '\\'`);
    parts.push(
      `contact_id IN (SELECT c.id FROM contact c WHERE c.workspace_id = vendor_bill.workspace_id AND lower(c.name) LIKE ? ESCAPE '\\')`,
    );
    // kr-head-own-number: the bill's own voucher number finds it too.
    parts.push(
      `entry_id IN (SELECT n.entry_id FROM journal_entry_number n WHERE n.workspace_id = vendor_bill.workspace_id AND lower(n.display) LIKE ? ESCAPE '\\')`,
    );
    params.push(...cols.map(() => like), like, like);
    const amount = /^\d{1,3}(?:['\u2019]?\d{3})*(?:[.,]\d{1,2})?$/.test(q) ? q.replace(/['\u2019]/g, '').replace(',', '.') : null;
    if (amount !== null) {
      const [whole = '0', frac = ''] = amount.split('.');
      parts.push('gross_minor = ?');
      params.push(Number(whole) * 100 + Number((frac + '00').slice(0, 2)));
    }
    clauses.push(`(${parts.join(' OR ')})`);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM vendor_bill WHERE ${clauses.join(' AND ')} ORDER BY bill_date DESC, rowid DESC`,
    )
    .all(...params) as VendorBillRow[];
  const today = bookToday(ctx);
  const asOf = day ?? today;
  const boundaries = agingBoundariesOf(ctx);
  const keys = bucketKeys(boundaries);

  // C7: the settlement half for EVERY matching bill, as of the day asked for; the derived filters run before the ceiling.
  const openThen = day === undefined ? null : new Set(openPayablesAsOf(ctx, day).ids);
  let matching = (openThen === null ? rows : rows.filter((row) => openThen.has(row.id))).map((row) => ({
    row,
    facts: openFactsOf(ctx, row, asOf, boundaries, keys, day !== undefined),
  }));
  if (filter.settlementStatus !== undefined) {
    matching = matching.filter((m) => (day !== undefined || m.row.status === 'posted') && m.facts.settlement === filter.settlementStatus);
  }
  const isOpen = (m: (typeof matching)[number]): boolean => (day !== undefined || m.row.status === 'posted') && m.facts.openMinor > 0;
  if (options.openOnly === true) matching = matching.filter(isOpen);
  const truncated = options.openOnly !== true && matching.length > VENDOR_BILL_LIST_CEILING;
  // US-A17.39: a past day has no next step, so the work is said for today only.
  const credits = filter.status === undefined && filter.settlementStatus === undefined && filter.from === undefined && filter.to === undefined && typeof filter.minAmountMinor !== 'number';
  const next =
    input.worklist !== true || day !== undefined
      ? null
      : billWorklistOf(ctx, matching, {
          today,
          payWithinDays,
          baseCurrency: baseCurrencyOf(ctx),
          credits: !credits ? null : { q, ...(filter.vendorId === undefined ? {} : { vendorIds: [resolveContactRef(ctx, filter.vendorId)?.id ?? filter.vendorId] }) },
        });
  // Where the ceiling cuts, it cuts what is done, never a bill somebody still has to book or pay.
  const done = (m: (typeof matching)[number]): boolean => ['paid', 'void'].includes(next?.work.get(m.row.id)?.step ?? '');
  const within = !truncated ? matching : (next === null ? matching : [...matching.filter((m) => !done(m)), ...matching.filter(done)]).slice(0, VENDOR_BILL_LIST_CEILING);
  const bills = within.map((m) =>
    day === undefined
      ? { ...mapBill(ctx, m.row, today, boundaries, keys, m.facts), ...(next === null ? {} : { work: next.work.get(m.row.id) }) }
      : {
          ...mapBill(ctx, m.row, today, boundaries, keys),
          openAsOfMinor: m.facts.openMinor,
          baseOpenAsOfMinor: m.facts.baseOpenMinor,
          dueDateAsOf: m.facts.dueDate,
          ...(m.facts.parts.length > 0 ? { partsAsOf: m.facts.parts } : {}),
          displayStatusAsOf: displayStatus('posted', m.facts.settlement),
          daysOverdueAsOf: m.facts.daysOverdue,
          bucketAsOf: m.facts.bucket,
        },
  );

  // The figures come from every matching open bill, never from the rows the ceiling let through (C7).
  const baseCurrency = baseCurrencyOf(ctx);
  const openBills = matching.filter(isOpen).flatMap((m) => agesOf(m.facts));
  const baseTotalOpenMinor = openBills.reduce((n, b) => n + (b.baseOpenMinor ?? 0), 0);
  // D211: the part already past its due date, from the same bills (never the total less the first
  // bucket, which also holds the bills not yet due).
  const baseOverdueMinor = openBills.filter((b) => b.daysOverdue > 0).reduce((n, b) => n + (b.baseOpenMinor ?? 0), 0);
  const bucketTotals: Record<string, number> = {};
  for (const key of keys) bucketTotals[key] = 0;
  for (const b of openBills) bucketTotals[b.bucket] = (bucketTotals[b.bucket] ?? 0) + (b.baseOpenMinor ?? 0);
  // D237 (kr-list-aging): the first bucket also holds the bills not yet due (age 0, the A16 rule), so the part not
  // yet due is answered on its own and the Kreditoren line shows five bands, not four.
  const notDueMinor = openBills.filter((b) => b.daysOverdue === 0).reduce((n, b) => n + (b.baseOpenMinor ?? 0), 0);

  // The reconciliation, and it is only meaningful over the WHOLE workspace: a filtered list totals a
  // subset, and comparing a subset to the ledger would report a false mismatch on every filter. So the
  // unfiltered total is computed separately and `filtered` says which figure the mark is about, the
  // same shape A16 landed after its own finding.
  //
  // COMPUTED SEPARATELY ON THE UNFILTERED PATH TOO (A17-C4, D64): both sides of the difference are
  // bounded by the same `asOf`. `payablesBalanceAsOf` stops at the Stichtag, so the open total it is
  // compared against must stop there as well; reusing the displayed `baseTotalOpenMinor` (which
  // counts every date, because the LIST shows every bill) made one correctly posted bill dated next
  // month report `reconciled:false` with nothing wrong. A future-dated bill stays visible as a row
  // and in the header total, is invisible to today's reconciliation on both sides, and joins it the
  // day its date arrives.
  const filtered =
    filter.status !== undefined ||
    filter.settlementStatus !== undefined ||
    filter.vendorId !== undefined ||
    filter.from !== undefined ||
    filter.to !== undefined ||
    typeof filter.minAmountMinor === 'number' ||
    q !== '';
  // A day alone narrows nothing in this sense: the bills open on it ARE that day's whole open book.
  const { openMinor: workspaceOpen, onAccountMinor, payablesBalanceMinor, revaluationMinor, settlementDifferenceMinor, differenceMinor } = payableTieAsOf(ctx, asOf);
  const openCreditMinor = workspaceOpenCreditMinor(ctx, asOf);

  return ok({
    asOf,
    bills,
    truncated,
    total: bills.length,
    ceiling: VENDOR_BILL_LIST_CEILING,
    baseCurrency,
    boundariesDays: [...boundaries],
    bucketKeys: keys,
    bucketTotals,
    notDueMinor,
    baseTotalOpenMinor,
    baseOverdueMinor,
    workspaceBaseTotalOpenMinor: workspaceOpen,
    onAccountMinor,
    payablesBalanceMinor,
    revaluationMinor,
    settlementDifferenceMinor,
    reconciled: differenceMinor === 0,
    reconciliationDifferenceMinor: differenceMinor,
    filtered,
    // What the closing takes off the open bills: the supplier credits not yet set off (A49). `baseTotalOpenMinor` is the
    // sum of the bills, `workspaceBaseTotalOpenMinor` is that sum less these credits, the figure the closing compares.
    openCreditMinor,
    ...(next === null ? {} : { worklist: next.worklist }),
    // With a day and nothing else narrowing: what is left between the two figures, the reversals the ledger holds by that
    // day for bills that were not open on it (a bill voided before its own bill date). 0 in an ordinary book.
    ...(day === undefined ? {} : { openAsOf: day, ...(filtered ? {} : { openReversalsMinor: baseTotalOpenMinor - openCreditMinor - workspaceOpen }) }),
  });
}

/** What one entry took off 2000, in francs. */
function movedOffPayable(ctx: WorkspaceContext, entryId: string): number {
  return (ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l
         JOIN account a ON a.id = l.account_id AND a.workspace_id = ? AND a.number = ? WHERE l.entry_id = ?`,
    )
    .get(ctx.workspaceId, PAYABLE_ACCOUNT, entryId) as { n: number }).n;
}

/** For a write-off in a foreign currency booked before the row kept its amount: what was paid by then, in that currency (by order of booking). */
function paidBeforeWriteOff(ctx: WorkspaceContext, row: VendorBillRow): number {
  return (ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor), 0) AS n
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
         JOIN journal_entry gone ON gone.id = @gone AND gone.workspace_id = a.workspace_id
         JOIN journal_entry e ON e.id = p.journal_entry_id AND e.rowid < gone.rowid
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.rowid < gone.rowid
        WHERE a.workspace_id = @ws AND a.target_kind = 'vendor_bill' AND a.target_id = @id AND rev.id IS NULL`,
    )
    .get({ ws: ctx.workspaceId, id: row.id, gone: row.reversal_entry_id }) as { n: number }).n;
}

/**
 * Every bill's base open amount in the workspace AS OF the Stichtag: the reconciliation's own,
 * unfiltered total, derived from EVENTS rather than from the row's current status.
 *
 * The ledger side (`payablesBalanceAsOf`) is a sum of entries dated up to `asOf`, so this side must
 * be the sum of the SAME events (A17-C4 and A17-R3, D64). Three reach 2000, and each is admitted by
 * its own date:
 *
 *   + the posting        (the bill's entry, dated `bill_date`)   -> + base payable
 *   - the settlements    (payments, each on its own date)        -> - the settled base share
 *   - the reversal       (the void's entry, on the VOID's date)  -> - base payable
 *
 * Reading `status` instead of the reversal's date was A17-R3: a bill left this total the instant it
 * flipped to `void` while its reversing entry reached the bounded balance only on its own date, so
 * an ordinary correction (post a bill dated next month, notice, void it today) fabricated a
 * mismatch in both directions. The event sum makes each side a statement about the same window: a
 * void dated after `asOf` leaves the bill open TODAY, and a today-dated void of a future bill
 * contributes the reversal alone (a negative open, matching the debit the ledger already holds).
 */
export function workspaceBaseOpenMinor(ctx: WorkspaceContext, asOf: string): number {
  const total = billsOpenOn(ctx, asOf).reduce((n, b) => n + b.baseMinor, 0);
  // D237 / A49: a posted supplier credit is a debit on 2000, so its open part offsets the open bills.
  return total - workspaceOpenCreditMinor(ctx, asOf);
}

/** Every bill's open amount on the day from its events, in its own currency and in the base; `notIn` leaves one currency out. */
function billsOpenOn(ctx: WorkspaceContext, asOf: string, notIn?: string): { row: VendorBillRow; faceMinor: number; baseMinor: number }[] {
  // G21: a migrated bill has `entry_id` NULL (it posts nothing), so the `entry_id IS NOT NULL`
  // filter would exclude it and `ap_control` would report the whole migrated position as a
  // reconciliation gap forever. Migrated bills join this sum through `origin = 'migrated'`; their
  // membership is decided by `bill_date` and `status` (a migrated bill is voided by status, never by
  // a reversal, so it carries no `reversal_entry_id`), the way A04's opening 2000 line and the
  // migrated detail were always meant to tie out.
  const rows = ctx.store.db
    .prepare(
      `SELECT vb.*, re.date AS reversal_date
         FROM vendor_bill vb
         LEFT JOIN journal_entry re ON re.id = vb.reversal_entry_id AND re.workspace_id = vb.workspace_id
        WHERE vb.workspace_id = ? AND (vb.entry_id IS NOT NULL OR vb.origin = 'migrated') AND (? IS NULL OR vb.currency <> ?)`,
    )
    .all(ctx.workspaceId, notIn ?? null, notIn ?? null) as (VendorBillRow & { reversal_date: string | null })[];
  const out: { row: VendorBillRow; faceMinor: number; baseMinor: number }[] = [];
  for (const row of rows) {
    if (bookedPayableOf(row) === null) continue;
    const { faceMinor, baseMinor } = billOpenOn(ctx, row, asOf);
    if (faceMinor !== 0 || baseMinor !== 0) out.push({ row, faceMinor, baseMinor });
  }
  return out;
}

/**
 * What one posted or carried-over bill holds open on the day. Below zero while a payment outlives the bill: it was voided
 * with a date before that payment's reversal, and 2000 stands at what was paid until then.
 */
export function billOpenOn(ctx: WorkspaceContext, row: VendorBillRow & { reversal_date: string | null }, asOf: string): { faceMinor: number; baseMinor: number } {
  if (row.payable_minor === 0) return { faceMinor: 0, baseMinor: 0 };
  // A migrated bill that was cancelled (voided) posts nothing and carries no reversal, so it simply
  // stops being open the moment its status is 'void'. A native voided bill nets to zero through the
  // reversal-date arithmetic below instead.
  // D237 (kr-use-migrated-void): a migrated bill written off since D237 carries the write-off entry as its
  // `reversal_entry_id` (Dr 2000), so it nets through the reversal-date arithmetic below exactly like a
  // native void. Only a migrated bill voided BEFORE D237 (no entry, the gap the row fixed) is skipped.
  if (row.origin === 'migrated' && row.status === 'void' && row.reversal_entry_id === null) return { faceMinor: 0, baseMinor: 0 };
  let faceMinor = 0;
  let baseMinor = 0;
  if (row.bill_date <= asOf) {
    const paidMinor = settledOnVendorBill(ctx, row.id, asOf);
    faceMinor += row.payable_minor - paidMinor;
    baseMinor += openBaseOf(ctx, row, paidMinor, asOf);
  }
  if (row.reversal_date !== null && row.reversal_date <= asOf) {
    if (row.origin === 'migrated') {
      // A carried-over bill may be written off part settled: its entry took only the rest off 2000. In the book currency
      // that entry says the rest itself, whatever had settled the bill. In a foreign currency the row says it; one written off
      // before the row kept it was settled by payments alone, as a credit or a prepayment existed in the book currency only.
      const restBaseMinor = movedOffPayable(ctx, row.reversal_entry_id as string);
      faceMinor -= row.currency === baseCurrencyOf(ctx) ? restBaseMinor : (row.written_off_minor ?? row.payable_minor - paidBeforeWriteOff(ctx, row));
      baseMinor -= restBaseMinor;
    } else {
      faceMinor -= row.payable_minor;
      baseMinor -= bookedPayableOf(row) ?? 0;
    }
  }
  return { faceMinor, baseMinor };
}

/**
 * D286 (op-tie-date, critic r1): the supplier bills open AS OF `asOf`, in each bill's own currency (the figure the
 * payable open-item list shows), for G20's parallel run. A bill counts when it is dated on or before `asOf`, was not
 * voided or reversed by then, and was not fully settled by then: a payment after `asOf` leaves it open on that day,
 * the way the AR side reads A16 with `asOf`. The same membership as `workspaceBaseOpenMinor`, migrated bills included.
 * `ids` names the counted bills, newest first: A26's month-end checklist drills to them.
 */
export function openPayablesAsOf(ctx: WorkspaceContext, asOf: string): { count: number; totalMinor: number; ids: string[] } {
  const rows = ctx.store.db
    .prepare(
      `SELECT vb.*, re.date AS reversal_date
         FROM vendor_bill vb
         LEFT JOIN journal_entry re ON re.id = vb.reversal_entry_id AND re.workspace_id = vb.workspace_id
        WHERE vb.workspace_id = ? AND vb.bill_date <= ? AND (vb.entry_id IS NOT NULL OR vb.origin = 'migrated')
        ORDER BY vb.bill_date DESC, vb.rowid DESC`,
    )
    .all(ctx.workspaceId, asOf) as (VendorBillRow & { reversal_date: string | null })[];
  const ids: string[] = [];
  let totalMinor = 0;
  for (const row of rows) {
    if (row.payable_minor === 0) continue;
    if (row.origin === 'migrated' && row.status === 'void' && row.reversal_entry_id === null) continue;
    if (row.reversal_date !== null && row.reversal_date <= asOf) continue;
    const open = row.payable_minor - settledOnVendorBill(ctx, row.id, asOf);
    if (open <= 0) continue;
    ids.push(row.id);
    totalMinor += open;
  }
  return { count: ids.length, totalMinor, ids };
}

/** One bill in full, with the payments that settled it. */
export function getVendorBill(ctx: WorkspaceContext, input: { vendorBillId: string }): Result {
  const guard = requireString(input.vendorBillId, 'vendorBillId');
  if (guard) return guard;
  const row = readVendorBillRow(ctx, input.vendorBillId);
  if (row === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  const asOf = bookToday(ctx);
  const boundaries = agingBoundariesOf(ctx);
  const bill = mapBill(ctx, row, asOf, boundaries, bucketKeys(boundaries));

  const payments = ctx.store.db
    .prepare(
      `SELECT p.id, p.date, p.direction, p.status, p.currency, a.amount_minor, a.payment_amount_minor, a.bank_charge_minor
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = ?
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ?
        ORDER BY p.date, p.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, row.id) as {
    id: string;
    date: string;
    direction: string;
    status: string;
    currency: string;
    amount_minor: number;
    payment_amount_minor: number;
    bank_charge_minor: number;
  }[];

  return ok({
    vendorBill: bill,
    // A45: the bill's lines (none: the bill is one line made from its head).
    lines: storedLines(ctx, row.id).map(lineView),
    payments: payments.map((p) => ({
      id: p.id,
      date: p.date,
      direction: p.direction,
      status: p.status,
      currency: p.currency,
      amountMinor: p.amount_minor,
      paymentAmountMinor: p.payment_amount_minor,
      ...(p.bank_charge_minor > 0 ? { bankChargeMinor: p.bank_charge_minor } : {}),
    })),
  });
}
