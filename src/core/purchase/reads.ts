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
import { creditAppliedToBill, workspaceOpenCreditMinor } from './vendorCredit.js';
import { prepaymentAppliedToBill } from './supplierPrepayment.js';
import { effectiveBillCoding } from './billCorrections.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalDate, optionalId } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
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
  rejected_at?: string | null;
  /** D237 (kr-head-note, kr-head-owner). */
  title?: string | null;
  note?: string | null;
  owner_actor?: string | null;
}

/** One bill, §H-TENANT on the lookup. The ONE row reader every A17 verb shares. */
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
 * The unallocated remainder of every non-reversed outgoing payment whose entry MOVED 2000.
 *
 * Part of what 2000 holds: a payment made without naming a bill credits the bank and debits the
 * payable, leaving a debit balance on the creditor account that no bill accounts for. Reported so the
 * reconciliation can hold rather than fail on a legitimate state.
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
 * window, signed: +1 for the payment on its own date, -1 for the reversal on its date. A payment
 * and reversal both inside the window net to zero (the old behaviour, kept), one inside and one
 * out contributes the half the ledger actually holds, and a future payment reversed TODAY
 * contributes the reversal alone: a negative remainder matching the 2000 credit already booked.
 */
export function supplierOnAccountMinor(ctx: WorkspaceContext, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(
                ((CASE WHEN p.date <= ? THEN 1 ELSE 0 END)
                 - (CASE WHEN rev.date IS NOT NULL AND rev.date <= ? THEN 1 ELSE 0 END))
                * (p.base_amount_minor
                   - COALESCE((SELECT SUM(a.base_amount_minor) FROM payment_allocation a
                                WHERE a.workspace_id = p.workspace_id AND a.payment_id = p.id), 0))
              ), 0) AS total
         FROM payment p
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.direction = 'outgoing'
          AND EXISTS (SELECT 1 FROM journal_line l
                        JOIN account acc ON acc.id = l.account_id
                       WHERE l.entry_id = p.journal_entry_id
                         AND acc.workspace_id = p.workspace_id AND acc.number = ?)`,
    )
    .get(asOf, asOf, ctx.workspaceId, PAYABLE_ACCOUNT) as { total: number };
  return row.total;
}

export interface VendorBillView {
  /** D237: the reference and message a payment run sends, the hold, and the head fields. */
  paymentReferenceKind: string | null;
  paymentReference: string | null;
  paymentMessage: string | null;
  holdReason: string | null;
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
 */
interface BillOpenFacts {
  paidMinor: number;
  settlement: ReturnType<typeof settlementStatusFor>;
  openMinor: number;
  baseOpenMinor: number | null;
  daysOverdue: number;
  bucket: string;
}

function openFactsOf(
  ctx: WorkspaceContext,
  row: VendorBillRow,
  asOf: string,
  boundaries: readonly number[],
  keys: readonly string[],
): BillOpenFacts {
  const paidMinor = row.status === 'posted' ? settledOnVendorBill(ctx, row.id) : 0;
  const settlement = row.status === 'posted' ? settlementStatusFor(row.payable_minor, paidMinor) : 'unpaid';
  const openMinor = row.status === 'posted' ? row.payable_minor - paidMinor : 0;
  const daysOverdue =
    row.due_date === null || openMinor <= 0 ? 0 : Math.max(0, daysBetween(row.due_date, asOf));
  // The base open amount takes the settled share off the BOOKED base, proportionally, the same rule
  // A14 books a settlement with and A16 reports one with. Identity for a base-currency bill.
  const basePayable = row.base_payable_minor;
  const baseOpenMinor =
    basePayable === null || row.status !== 'posted'
      ? null
      : row.payable_minor === 0
        ? 0
        : basePayable - Math.round((basePayable * paidMinor) / row.payable_minor);
  return { paidMinor, settlement, openMinor, baseOpenMinor, daysOverdue, bucket: bucketFor(daysOverdue, boundaries, keys) };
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
  // A merge re-points `vendor_bill.contact_id` on a DRAFT only: `vendor_bill_no_accounting_update`
  // freezes it once the bill is posted, so a posted or void bill of a merged-away vendor keeps naming
  // the tombstone (`CONTACT_REF_CLASSES` in sales/contactMerge.ts classes it resolve-on-read). This
  // resolver is what files such a bill under the survivor.
  const party = resolveContactRef(ctx, row.contact_id);
  const coding = effectiveBillCoding(ctx, row);
  const account = ctx.store.db
    .prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, coding.expenseAccountId) as { number: string; name: string } | undefined;
  const liveBatch = row.status === 'posted'
    ? (ctx.store.db
        .prepare(
          `SELECT pb.id FROM payment_batch_item pbi
             JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
            WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated') LIMIT 1`,
        )
        .get(ctx.workspaceId, row.id) as { id: string } | undefined)
    : undefined;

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
    basePayableMinor: row.base_payable_minor,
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
    holdReason: row.hold_reason ?? null,
    heldBy: row.held_by ?? null,
    heldAt: row.held_at ?? null,
    title: row.title ?? null,
    note: row.note ?? null,
    ownerActor: row.owner_actor ?? null,
    origin: row.origin,
    corrected: coding.corrected,
    liveBatchId: liveBatch?.id ?? null,
    approvedBy: row.approved_by ?? null,
    rejectedReason: row.rejected_reason ?? null,
    createdBy: row.created_by ?? null,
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
  const guard =
    optionalId(input.vendorId, 'vendorId') ?? optionalDate(input.from, 'from') ?? optionalDate(input.to, 'to');
  if (guard) return guard;
  if (input.status !== undefined && !(VENDOR_BILL_STATUSES as readonly string[]).includes(input.status)) {
    return err('invalid_input', { field: 'status', allowed: [...VENDOR_BILL_STATUSES] });
  }
  if (input.q !== undefined && (typeof input.q !== 'string' || input.q.length > 200)) {
    return err('invalid_input', { field: 'q', reason: 'a search term of at most 200 characters' });
  }
  if (
    input.minAmountMinor !== undefined &&
    (typeof input.minAmountMinor !== 'number' || !Number.isSafeInteger(input.minAmountMinor) || input.minAmountMinor < 0)
  ) {
    return err('invalid_input', { field: 'minAmountMinor', reason: 'a non-negative integer in minor units' });
  }
  if (
    input.settlementStatus !== undefined &&
    !(VENDOR_BILL_SETTLEMENT_STATUSES as readonly string[]).includes(input.settlementStatus)
  ) {
    return err('invalid_input', {
      field: 'settlementStatus',
      allowed: [...VENDOR_BILL_SETTLEMENT_STATUSES],
    });
  }

  // G00's saved-view seam: the same one-line resolution `list_documents` and `list_payments` use, and
  // it is one line because G00 knows nothing about vendor bills.
  const viewed = applySavedView(ctx, 'vendor_bill', input);
  if (!viewed.ok) return viewed;
  const filter = viewed.filter;

  const clauses = ['workspace_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId];
  if (filter.status !== undefined) {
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
  const asOf = bookToday(ctx);
  const boundaries = agingBoundariesOf(ctx);
  const keys = bucketKeys(boundaries);

  // C7: the settlement half for EVERY matching bill; the derived filters run before the ceiling.
  let matching = rows.map((row) => ({ row, facts: openFactsOf(ctx, row, asOf, boundaries, keys) }));
  if (filter.settlementStatus !== undefined) {
    matching = matching.filter((m) => m.row.status === 'posted' && m.facts.settlement === filter.settlementStatus);
  }
  const isOpen = (m: (typeof matching)[number]): boolean => m.row.status === 'posted' && m.facts.openMinor > 0;
  if (options.openOnly === true) matching = matching.filter(isOpen);
  const truncated = options.openOnly !== true && matching.length > VENDOR_BILL_LIST_CEILING;
  const bills = (truncated ? matching.slice(0, VENDOR_BILL_LIST_CEILING) : matching).map((m) =>
    mapBill(ctx, m.row, asOf, boundaries, keys, m.facts),
  );

  // The figures come from every matching open bill, never from the rows the ceiling let through (C7).
  const baseCurrency = baseCurrencyOf(ctx);
  const openBills = matching.filter(isOpen).map((m) => m.facts);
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
  const workspaceOpen = workspaceBaseOpenMinor(ctx, asOf);
  const onAccountMinor = supplierOnAccountMinor(ctx, asOf);
  const payablesBalanceMinor = payablesBalanceAsOf(ctx, asOf);
  const differenceMinor = workspaceOpen - onAccountMinor - payablesBalanceMinor;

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
    reconciled: differenceMinor === 0,
    reconciliationDifferenceMinor: differenceMinor,
    filtered,
  });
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
        WHERE vb.workspace_id = ? AND (vb.entry_id IS NOT NULL OR vb.origin = 'migrated')`,
    )
    .all(ctx.workspaceId) as (VendorBillRow & { reversal_date: string | null })[];
  let total = 0;
  for (const row of rows) {
    const basePayable = row.base_payable_minor;
    if (basePayable === null || row.payable_minor === 0) continue;
    // A migrated bill that was cancelled (voided) posts nothing and carries no reversal, so it simply
    // stops being open the moment its status is 'void'. A native voided bill nets to zero through the
    // reversal-date arithmetic below instead.
    // D237 (kr-use-migrated-void): a migrated bill written off since D237 carries the write-off entry as its
    // `reversal_entry_id` (Dr 2000), so it nets through the reversal-date arithmetic below exactly like a
    // native void. Only a migrated bill voided BEFORE D237 (no entry, the gap the row fixed) is skipped.
    if (row.origin === 'migrated' && row.status === 'void' && row.reversal_entry_id === null) continue;
    let open = 0;
    if (row.bill_date <= asOf) {
      const paidMinor = settledOnVendorBill(ctx, row.id, asOf);
      // The same proportional rule `mapBill` applies: the settled share comes off the BOOKED base.
      open += basePayable - Math.round((basePayable * paidMinor) / row.payable_minor);
    }
    if (row.reversal_date !== null && row.reversal_date <= asOf) {
      open -= basePayable;
    }
    total += open;
  }
  // D237 / A49: a posted supplier credit is a debit on 2000, so its open part offsets the open bills.
  return total - workspaceOpenCreditMinor(ctx, asOf);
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
      `SELECT p.id, p.date, p.direction, p.status, p.currency, a.amount_minor, a.payment_amount_minor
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
    })),
  });
}
