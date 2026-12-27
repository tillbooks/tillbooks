/**
 * A17, vendor bills and expenses: the CREDITOR half of the money path.
 *
 * Before this module TILL could invoice a customer and could not record what it owed. There was not
 * one purchase verb in the registry, so every supplier cost was unbooked and every Rappen of
 * reclaimable Vorsteuer unrecovered. This is the write side of that: capture a supplier bill, post it
 * to 2000 Kreditoren with its input VAT split out to 1170/1171, and let A14 settle it.
 *
 * FOUR RULES SHAPE EVERY LINE BELOW.
 *
 * 1. **A17 COMPUTES NO VAT.** Every figure it stores comes from A06's `computeLineTax` and every leg
 *    it posts comes from A06's `buildVatLines`, which are the same two functions behind the
 *    `vat_preview` verb and A11's issue path. Input VAT lands in a FILED MWST-Abrechnung, and a
 *    second computation is how a filed figure drifts, so there is exactly one. The proof is a test
 *    that compares the stored trace against `vat_preview`'s answer for the same input rather than
 *    against a hand-written expectation.
 *
 * 2. **THE POSTING IS A02's AND THE CORRECTION IS A REVERSING ENTRY.** `postVendorBill` composes the
 *    legs and hands them to `postEntry`; `voidVendorBill` calls `reverseEntry`. Nothing here writes a
 *    journal row, nothing here mutates a posted one, and the DB triggers in `./schema.ts` mean the
 *    bill row itself cannot be edited once it is posted either.
 *
 * 3. **THE ENTRY THAT COMES BACK IS VERIFIED, NOT TRUSTED.** A returned id is a claim; the rows are
 *    the fact. `postVendorBill` reads its own entry back and refuses anything that is not the posting
 *    it planned, which is the check whose absence let a squatted idempotency key substitute a CHF 0.01
 *    entry for a CHF 1'081.00 one on the sales side (A11's own note).
 *
 * 4. **WHAT THE BILL OWES IS `payable_minor`, NOT `gross_minor`.** See `./schema.ts`: Bezugsteuer
 *    credits the net and Einfuhrsteuer credits the assessed tax, so the debt is the amount the ledger
 *    actually credited to 2000 and not the arithmetic total of the trace.
 *
 * THE CONVERSION DATE IS THE BILL DATE. MWSTV Art. 45 Abs. 1 converts at the moment the tax claim
 * arises, and on the purchase side under vereinbarten Entgelten that moment is the supplier's invoice,
 * not our own. A11's `buildInvoicePosting` says the same thing from the other side: "the sales side
 * converts at the invoice date, full stop; the purchase side (A17) will convert at the date the
 * invoice was RECEIVED, which is a different date for the same transaction, by design."
 */

import { normalizeText } from '../text/normalize.js';
import { erasedContactRefusal } from '../sales/erasedContacts.js';
import { projectCostCenterDefault } from '../accounts/costCenters.js';
import { writeRetention, retentionOf, retentionAccount, liveRetentionRelease } from './billRetention.js';
import { priceLines, storedLines, linesAsInput, writeLines } from './vendorBillLines.js';
import { markedBillChanged, markedBillRefusal, markerOf, recordPrepaymentOfBill } from './prepaymentMarker.js';
import { voidDayAfterPrepayment, voidHeldByPrepayment } from './prepaymentHolds.js';
import { prepaymentOfBill } from './prepaymentBooked.js';
import { setOffOnPosting } from './prepaymentSetOff.js';
import type { VendorBillLineInput, PricedLine, LinesFigures } from './vendorBillLines.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import { papersOwedFor, waivePapersForBill } from './vendorPapers.js';
import { HOLD_WITHOUT_REASON, holdReasonAsked, saysNoReason } from './billHold.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalId, optionalText } from '../ledger/inputGuards.js';
import { outsideVatDuty } from '../vat/saldoGenerations.js';
import { carryTaxCode, previewPostingLines, statesConversionBasis } from '../ledger/postEntry.js';
import { reverseOwnedEntry, VENDOR_BILL_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { buildVatLines, computeLineTax } from '../vat/applyVat.js';
import type { VatJournalLine } from '../vat/applyVat.js';
import { resolveTax } from '../vat/resolveTax.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { parseRate } from '../fx/rateMath.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { readProject } from '../projects/index.js';
import { isVendorBillTaxKind, VENDOR_BILL_TAX_KINDS } from './enums.js';
import type { VendorBillStatus } from './enums.js';
import { openBaseOf, readVendorBillRow, vendorBillEcho, settledOnVendorBill } from './reads.js';
import { billTaxCodes, correctionEntryIds } from './billCorrections.js';
import { checkPrintedFigures, printedTotalsRefusal } from './printedFigures.js';
import { unusualBillValues } from './billTypos.js';
import type { PrintedTotals, FiguresCheckStatus } from './printedFigures.js';
import type { VendorBillRow } from './reads.js';
import { dueDateFor } from '../setup/paymentTerms.js';
import { deriveStatutoryOnPost } from '../files/postedFloor.js';
import { linkReceiptPointer, refuseReceiptLink } from '../files/files.js';
// D236 Einkauf (match slice, ek-match-draft): the one seam into the three-way match, called at post and void.
import { settleBillMatches } from '../procurement/threeWayMatch.js';
import { followItemCostOnBillPost } from './itemCostFollow.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { getSetting } from '../settings/settings.js';
import { reachesThresholdIn } from '../settings/thresholdRule.js';
import { liveRunOfBill } from '../payments/batchSettlement.js';
import { isValidQrrReference, isValidScorReference } from '../payments/reference.js';
import { isAllZeroQrrReference } from '../sales/qrbill.js';
import { bookToday } from '../time/day.js';
import { judgePostedCancel, expectationRefusal } from '../automation/cancelPostedFire.js';
import { createHash } from 'node:crypto';
import { moveStatus, tryMoveStatus } from '../customization/process/statusDoor.js';
import { beginOwnFields, ownFieldsTold } from '../customization/ownValues.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { EXPENSE_ACCOUNT_TYPES, RESERVED_EXPENSE_ACCOUNTS, WITHOUT_BILL_ACCOUNT_TYPES } from './purchaseAccounts.js';
import { fillBillLinesFromItems, withFillWarnings } from './billLineFill.js';
import { icDuplicateVerdict, icFixedRefusalOfBill, icTellBooked, recordIcOverride } from './icInbox.js';

export { RESERVED_EXPENSE_ACCOUNTS };

/** 2000 Kreditoren, from A14's one role map. A17 states no account number of its own. */
const PAYABLE_ACCOUNT = ROLE_ACCOUNT_NUMBER.payable;

/**
 * `journal_entry.source` for a vendor bill.
 *
 * Its OWN source and not `manual`, because `list_journal` filters on it and because a Kreditoren
 * posting is a distinct business event from a hand-typed entry. It is deliberately NOT added to
 * `POST_ENTRY_SOURCES` (the agent-facing allow-list on `post_entry`), which is what makes P3
 * structural here: a caller cannot mint an entry claiming to be a vendor bill without a bill row
 * behind it, exactly as `reversal` and `close` are kept off that boundary.
 */
const PURCHASE_SOURCE = 'purchase';

export interface CreateVendorBillInput {
  /** US-G00.10: the record's own fields by field key (`customization/ownValues.ts`). */
  customFields?: Record<string, unknown>;
  vendorId: string;
  billDate: string;
  dueDate?: string;
  /** The Leistungsdatum. Defaults to the bill date, which is what prices the VAT (A06). */
  supplyDate?: string;
  vendorReference?: string;
  currency?: string;
  /** Rappen, positive. The figure on the paper bill. */
  amountMinor: number;
  /** True (the default) when `amountMinor` is the gross: a paper bill states its total. */
  amountIsGross?: boolean;
  taxCode?: string | null;
  /**
   * D340 point 3 (bills-vat): the VAT as the paper prints it, where it is a few Rappen off the computed one. The amount
   * entered stays; the other figure follows. Within `bills.vat_change_max_rappen` (0, the default: never).
   */
  taxAmountMinor?: number | null;
  expenseAccountId: string;
  costCenterId?: string;
  /**
   * B03, the project cost dimension: the B00 project this purchase belongs to. A REPORTING tag,
   * exactly like `costCenterId` beside it: it prices nothing and appears on no journal leg.
   */
  projectId?: string;
  receiptRef?: string;
  /** The rate to convert into base currency. Absent, §H-FX resolves it for the bill date. */
  fxRate?: string;
  /**
   * D237 (kr-use-capture-ref): the payment reference printed on the QR-bill, kept apart from the invoice
   * number. `qrr` (27 digits, a QR-IBAN bill) or `scor` (ISO 11649 RF); `none` with a message only. A
   * malformed reference is refused (kr-pay-invalid-scor), never sent as free text.
   */
  paymentReferenceKind?: string;
  paymentReference?: string;
  /** D237: the QR-bill's message (Ustrd), sent as `Strd/AddtlRmtInf` beside a structured reference. */
  paymentMessage?: string;
  /** D237 (kr-head-note, kr-head-owner): a title, an internal note, the person responsible. */
  title?: string;
  note?: string;
  ownerActor?: string;
  /** D237 (kr-dup-bill): record a bill whose number this supplier already used, under `bills.duplicate_check = refuse`. */
  confirmDuplicate?: boolean;
  /** D237 (kr-head-received-date): the Eingangsdatum; under `bills.vat_period_date = received_date` it dates the posting. */
  receivedDate?: string;
  /** A45: the bill's lines (1 to 100). Present, they replace `amountMinor`, `taxCode` and `expenseAccountId`. */
  lines?: VendorBillLineInput[];
  /** D237 / A45 US-A45.6 (kr-line-retention): a Garantierückbehalt, in minor units or basis points of the gross; 0 clears. */
  retentionMinor?: number | null;
  retentionRateBp?: number | null;
  /**
   * The figures as the paper prints them, read separately (minor units, the bill's currency): net, VAT, total.
   * Given, they are held against each other and against the bill as computed (`./printedFigures.ts`), and a
   * disagreement is refused `figures_disagree` before anything is written. Pass all three whenever a document
   * was read: net + VAT = total is the only check that sees a one-Rappen misread.
   */
  printedTotals?: PrintedTotals;
  /**
   * D342 point 6 (bills-nobill, A17 US-A17.35): something to pay that no supplier billed: a tax, a deposit, a private draw. It
   * books `expenseAccountId` against 2000 without VAT, may name a liability or equity account, and its `title` says
   * what it is. Only while `creditor_payments.without_bill` is `on`; set at creation, never changed.
   */
  withoutBill?: boolean;
  idempotencyKey: string;
}

export interface PostVendorBillInput {
  vendorBillId: string;
  idempotencyKey: string;
  /**
   * Optional: the `approvalFingerprint` of the bill as the person saw it (`get_vendor_bill`, the list, a checked
   * save echo, the `capture_commit` answer). When sent, the bill posts only if its fingerprint read INSIDE the
   * posting transaction is the same; otherwise the call refuses `approval_version_mismatch` and writes nothing.
   * Absent, the call behaves as before (D172 default for agents: no new refusal for an existing caller).
   */
  expectedFingerprint?: string;
}

export interface AttachReceiptInput {
  vendorBillId: string;
  receiptRef: string;
  idempotencyKey: string;
}

export interface VoidVendorBillInput {
  vendorBillId: string;
  reason?: string;
  date?: string;
  idempotencyKey: string;
  /** K0 re-critic R2-L1: the status the caller decided on; a bill that moved since refuses `status_changed`. */
  expectStatus?: string;
}

/** Abort a write transaction with a structured cause, so nothing is memoised on a rejection. */
export class BillAbort {
  constructor(public readonly result: Result) {}
}

export function runGuarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof BillAbort) return e.result;
    throw e;
  }
}

function isPositiveMinor(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

interface AccountRow {
  id: string;
  number: string;
  name: string;
  type: string;
  archived: number;
}

function readAccount(ctx: WorkspaceContext, id: unknown): AccountRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as AccountRow | undefined;
}

/**
 * Resolve 2000 Kreditoren, or say which number to restore.
 *
 * Looked up by NUMBER through A14's role map rather than hard-coded here, so the payable account has
 * ONE definition in the repo and a workspace that archived it is told exactly what is missing instead
 * of having a posting invent an account the Treuhänder never approved.
 */
function resolvePayableAccount(ctx: WorkspaceContext): AccountRow | Result {
  const row = ctx.store.db
    .prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, PAYABLE_ACCOUNT) as AccountRow | undefined;
  if (row === undefined || row.archived === 1) {
    return err('needs_account', {
      role: 'payable',
      number: PAYABLE_ACCOUNT,
      reason: row === undefined ? 'missing' : 'archived',
    });
  }
  return row;
}

/**
 * The vendor, and why a customer-only contact is REFUSED rather than accepted.
 *
 * Booking a purchase against a party that is only a customer is the mirror of a defect this repo has
 * already recorded on the sales side (an invoice issued to a vendor-role contact breaks the 1100
 * reconciliation). The fix a caller needs is one call to `contacts_tag`, so the rejection names it.
 * A MERGE TOMBSTONE is refused with the survivor named, exactly as A14 refuses one for a payment's
 * counterparty: `contact_id` on a bill is re-pointed by a merge, but a caller who names a retired id
 * should be told which one is live rather than silently redirected.
 */
function resolveVendor(ctx: WorkspaceContext, vendorId: unknown): { id: string; name: string } | Result {
  if (typeof vendorId !== 'string' || vendorId.length === 0) {
    return err('needs_vendor', { field: 'vendorId', reason: 'missing' });
  }
  const row = ctx.store.db
    .prepare('SELECT id, name, party_role, archived, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, vendorId) as
    | { id: string; name: string; party_role: string; archived: number; merged_into_id: string | null }
    | undefined;
  // §H-TENANT: a foreign contact and a nonexistent one get the SAME answer, so no id is probeable
  // across tenants.
  if (row === undefined) return err('needs_vendor', { field: 'vendorId', reason: 'unknown' });
  const erased = erasedContactRefusal(ctx, vendorId, 'vendorId');
  if (erased !== null) return erased;
  if (row.merged_into_id !== null) {
    return err('needs_vendor', {
      field: 'vendorId',
      reason: 'merged',
      vendorId,
      survivorId: resolveContactRef(ctx, vendorId)?.id ?? row.merged_into_id,
    });
  }
  if (row.archived === 1) return err('needs_vendor', { field: 'vendorId', reason: 'archived' });
  if (row.party_role !== 'vendor' && row.party_role !== 'both') {
    return err('needs_vendor', {
      field: 'vendorId',
      reason: 'party_role',
      partyRole: row.party_role,
      hint: 'a bill is owed to a vendor: give this contact the vendor role (contacts_tag) or name another',
    });
  }
  return { id: row.id, name: row.name };
}

/**
 * The tax code, checked for SIDE before anything is booked.
 *
 * A06's input branch will happily book an output, zero-rated or exempt code: `deductible` is false for
 * all three, so the whole gross folds into the expense account carrying a trace that reports on ESTV
 * Ziffer 302, 220 or 230. Those Ziffern are statements about TURNOVER. A purchase reported there is a
 * wrong filed figure that balances perfectly, which is exactly the class of defect that survives
 * review, so the code is refused at the door with the kinds a purchase admits named.
 */
function guardTaxCodeSide(ctx: WorkspaceContext, taxCode: string | null, supplyDate: string): Result | null {
  if (taxCode === null || taxCode === 'none') return null;
  const resolved = resolveTax(ctx, { taxCode, supplyDate });
  if (!resolved.ok) return resolved;
  const kind = resolved.kind as string;
  if (!isVendorBillTaxKind(kind)) {
    return err('needs_input_tax_code', {
      field: 'taxCode',
      taxCode,
      kind,
      allowedKinds: [...VENDOR_BILL_TAX_KINDS],
      hint: 'an output, zero-rated or exempt code describes turnover; a purchase carries an input, Bezugsteuer or Einfuhrsteuer code, or none at all',
    });
  }
  return null;
}

/**
 * D237 (kr-use-null-code, kr-use-capture-vat, Fehler): THE BILL'S `needs_tax_code` CHOKEPOINT. In a
 * VAT-registered workspace a bill without a code booked 0 % Vorsteuer without a word (a null code is no
 * tax in A06). Every bill now names its code on purpose, `none` ("keine MWST") included, the same rule the
 * sales side's `needsTaxCode` applies to a line. A workspace that is not registered keeps today's
 * behaviour. VAT calculation is never a setting (04 §3), so neither is this guard. Read at create, at
 * post (a draft written before D237) and at the migrated write.
 */
export function refuseMissingTaxCode(
  ctx: WorkspaceContext,
  taxCode: string | null | undefined,
  day: string,
  context: Record<string, unknown> = {},
): Result | null {
  if (typeof taxCode === 'string' && taxCode.trim().length > 0) return null;
  if (!vatRegisteredOn(ctx, day)) return null;
  return err('needs_tax_code', {
    ...context,
    field: 'taxCode',
    hint: "name the input code the bill carries (VST-M, VST-I, BEZUG, IMPORT) or 'none' for a bill without MWST, on purpose: a bill without a code books no Vorsteuer",
  });
}

/** D237: the payment reference a bill may carry, validated once for create, edit and capture. */
export function validatePaymentReference(
  kind: unknown,
  reference: unknown,
  message: unknown,
): { kind: 'qrr' | 'scor' | 'none' | null; reference: string | null; message: string | null } | Result {
  if (message !== undefined && message !== null && (typeof message !== 'string' || message.length > 140)) {
    return err('invalid_input', { field: 'paymentMessage', reason: 'text of at most 140 characters (SIX Ustrd)' });
  }
  const text = typeof message === 'string' && message.trim().length > 0 ? message.trim() : null;
  if (kind === undefined || kind === null) {
    if (reference !== undefined && reference !== null) return err('invalid_input', { field: 'paymentReferenceKind', reason: 'missing' });
    return { kind: null, reference: null, message: text };
  }
  if (kind !== 'qrr' && kind !== 'scor' && kind !== 'none') {
    return err('invalid_input', { field: 'paymentReferenceKind', allowed: ['qrr', 'scor', 'none'] });
  }
  if (kind === 'none') return { kind, reference: null, message: text };
  if (typeof reference !== 'string' || reference.trim().length === 0) {
    return err('invalid_payment_reference', { field: 'paymentReference', kind, reason: 'missing' });
  }
  const compact = reference.replace(/\s+/g, '').toUpperCase();
  const valid = kind === 'qrr' ? isValidQrrReference(compact) : isValidScorReference(compact);
  if (!valid) {
    return err('invalid_payment_reference', {
      field: 'paymentReference',
      kind,
      reference,
      reason: kind === 'qrr' ? (isAllZeroQrrReference(compact) ? 'qrr_all_zeros' : 'qrr_check_digit') : 'scor_check_digit',
      hint: kind === 'qrr'
        ? isAllZeroQrrReference(compact)
          ? 'a QR reference of zeros only is not allowed (SIX IG v2.3); ask the supplier for the bill again'
          : 'a QR reference has 27 digits and a check digit; copy it from the payment part again'
        : 'an RF creditor reference (ISO 11649) failed its check digits; copy it from the bill again',
    });
  }
  return { kind, reference: compact, message: text };
}

/**
 * D237 (kr-dup-bill): the live bills of this supplier that carry exactly this invoice number (case and outer spaces
 * aside). The import SKIPS on it and `refuse` refuses on it, so it stays narrow: a skipped or refused bill is a missing
 * bill. The wider look is `possibleDuplicates`, which only names.
 */
export function billsWithSameNumber(ctx: WorkspaceContext, vendorId: string, vendorReference: string | undefined | null, exceptId?: string): string[] {
  if (typeof vendorReference !== 'string' || vendorReference.trim().length === 0) return [];
  // Over the merge IDENTITY: a duplicate filed under a merged-away supplier is still the same supplier's.
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId);
  const rows = ctx.store.db
    .prepare(
      `SELECT id FROM vendor_bill
        WHERE workspace_id = ? AND contact_id IN (${identity.map(() => '?').join(', ')}) AND status <> 'void'
          AND UPPER(TRIM(vendor_reference)) = UPPER(TRIM(?)) AND id <> ?
        ORDER BY created_at, rowid`,
    )
    .all(ctx.workspaceId, ...identity, vendorReference, exceptId ?? '') as { id: string }[];
  return rows.map((r) => r.id);
}

/** Why an earlier bill looks like the same one (US-A17.19). A reason names, it never refuses by itself. */
export type DuplicateReason = 'same_number' | 'similar_number' | 'same_amount_and_day';
export interface PossibleDuplicate {
  vendorBillId: string;
  vendorReference: string | null;
  /** The strongest first. */
  reasons: DuplicateReason[];
}

/**
 * The groups of letters and digits in an invoice number: «2026/0815», «2026-0815» and «2026 / 0815» are the same
 * three ways. Without the separators («20260815») it is only SIMILAR, because «1-12» and «11-2» would meet there too.
 * Leading zeros count: «0815» is not «815». Invisible format characters do not. A number of signs only has no groups
 * and is the same as itself alone.
 */
export function numberGroups(vendorReference: string | null | undefined): string[] {
  return typeof vendorReference === 'string' ? (normalizeText(vendorReference, 'NFKC').replace(/\p{Cf}/gu, '').toUpperCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) : [];
}

interface DuplicateProbe {
  vendorReference?: string | null | undefined;
  /** Left out where only the number is asked about (a corrected reference). */
  billDate?: string;
  currency?: string;
  grossMinor?: number;
}

/** US-A17.19 (kr-dup-bill): the live bills of this supplier that may be the same bill, each with its reasons. */
function possibleDuplicates(ctx: WorkspaceContext, vendorId: string, probe: DuplicateProbe, exceptId?: string): PossibleDuplicate[] {
  const wanted = numberGroups(probe.vendorReference);
  const written = typeof probe.vendorReference === 'string' ? probe.vendorReference.trim() : '';
  const bySum = probe.billDate !== undefined && probe.currency !== undefined && probe.grossMinor !== undefined;
  if (written === '' && !bySum) return [];
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId);
  const rows = ctx.store.db
    .prepare(
      `SELECT id, vendor_reference, bill_date, currency, gross_minor FROM vendor_bill
        WHERE workspace_id = ? AND contact_id IN (${identity.map(() => '?').join(', ')}) AND status <> 'void' AND id <> ?
        ORDER BY created_at, rowid`,
    )
    .all(ctx.workspaceId, ...identity, exceptId ?? '') as { id: string; vendor_reference: string | null; bill_date: string; currency: string; gross_minor: number }[];
  const found: PossibleDuplicate[] = [];
  for (const row of rows) {
    const reasons: DuplicateReason[] = [];
    const theirs = numberGroups(row.vendor_reference);
    if (written !== '' && row.vendor_reference?.trim().toUpperCase() === written.toUpperCase()) reasons.push('same_number');
    else if (wanted.length > 0 && theirs.length > 0) {
      if (theirs.join('\u0000') === wanted.join('\u0000')) reasons.push('same_number');
      else if (theirs.join('') === wanted.join('')) reasons.push('similar_number');
    }
    if (bySum && row.bill_date === probe.billDate && row.currency === probe.currency && row.gross_minor === probe.grossMinor) reasons.push('same_amount_and_day');
    if (reasons.length > 0) found.push({ vendorBillId: row.id, vendorReference: row.vendor_reference, reasons });
  }
  // The strongest first, the newest first among equals, and never more than an answer can carry.
  const rank = (d: PossibleDuplicate): number => (d.reasons.includes('same_number') ? 0 : d.reasons.includes('similar_number') ? 1 : 2);
  return found.reverse().sort((a, b) => rank(a) - rank(b)).slice(0, POSSIBLE_DUPLICATES_MAX);
}
/** The most earlier bills one answer names. */
const POSSIBLE_DUPLICATES_MAX = 20;

/** The supplier of a bill as it stands today, through a merge. */
function supplierOf(ctx: WorkspaceContext, bill: { contact_id: string }): string {
  return resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id;
}

/** The two members an answer carries when an earlier bill may be the same one; nothing at all when none is. */
function duplicateAnswer(duplicates: PossibleDuplicate[]): { possibleDuplicateOf?: string[]; possibleDuplicates?: PossibleDuplicate[] } {
  return duplicates.length > 0 ? { possibleDuplicateOf: duplicates.map((d) => d.vendorBillId), possibleDuplicates: duplicates } : {};
}

/**
 * US-A17.19 (kr-dup-bill): `bills.duplicate_check`. `warn` answers the earlier bills beside the result, `refuse`
 * refuses until the caller confirms (`confirmDuplicate`), `off` checks nothing. `refuse` refuses exactly what it always
 * did, the number as written (case and outer spaces aside): not every door can confirm (the import, a captured bill, a
 * recurring bill, a waiting proposal), so anything wider would shut out a bill that is fine. The wider look is named.
 */
function duplicateGate(
  ctx: WorkspaceContext, vendorId: string, probe: DuplicateProbe, confirmed: boolean, exceptId?: string,
): { refused: Result } | { duplicates: PossibleDuplicate[] } {
  const mode = getSetting<string>(ctx, 'bills.duplicate_check');
  if (mode === 'off') return { duplicates: [] };
  const sameNumber = mode === 'refuse' && !confirmed ? billsWithSameNumber(ctx, vendorId, probe.vendorReference, exceptId) : [];
  if (sameNumber.length > 0) {
    return {
      refused: err('possible_duplicate', {
        ...(exceptId !== undefined ? { vendorBillId: exceptId } : {}),
        vendorReference: probe.vendorReference,
        duplicateOf: sameNumber,
        hint: 'this supplier already sent a bill with this number; pass confirmDuplicate:true if it is a different bill',
      }),
    };
  }
  return { duplicates: possibleDuplicates(ctx, vendorId, probe, exceptId) };
}

/**
 * US-A46.97: the same question over the inbox of a group company, inside the write's transaction, so of two bills at once
 * the second meets the first. A refusal throws and leaves nothing.
 */
function icGate(ctx: WorkspaceContext, prepared: PreparedBill, vendorReference: string | null | undefined, confirmed: boolean, own: { exceptBillId?: string; ownCaptureId?: string } = {}): ReturnType<typeof icDuplicateVerdict> {
  const verdict = icDuplicateVerdict(ctx, { vendorId: prepared.vendor.id, vendorReference, currency: prepared.currency, grossMinor: prepared.figures.grossMinor, netMinor: prepared.figures.netMinor, ...own }, confirmed);
  if (verdict.refused !== undefined) throw new BillAbort(verdict.refused);
  return verdict;
}

/**
 * One `confirmDuplicate` answers both looks, so a refusal of the first names what the second would ask as well: the
 * partner's invoice, where its paper is filed, its draft and its bills (US-A46.97).
 */
function bothQuestions(ctx: WorkspaceContext, refused: Result, prepared: PreparedBill, vendorReference: string | null | undefined, own: { exceptBillId?: string; ownCaptureId?: string } = {}): Result {
  const partner = icDuplicateVerdict(ctx, { vendorId: prepared.vendor.id, vendorReference, currency: prepared.currency, grossMinor: prepared.figures.grossMinor, netMinor: prepared.figures.netMinor, ...own }, false).refused as (Result & Record<string, unknown>) | undefined;
  if (partner === undefined) return refused;
  const first = refused as Result & Record<string, unknown>;
  const ids = (r: Record<string, unknown>): unknown[] => (Array.isArray(r.duplicateOf) ? r.duplicateOf : []);
  return { ...partner, ...first, duplicateOf: [...new Set([...ids(first), ...ids(partner)])], hint: `${String(first.hint)}; ${String(partner.hint)}` } as Result;
}

/** Both looks at an earlier bill in one answer: the supplier's own numbers, and the partner's inbox. */
function duplicatesTold(duplicates: PossibleDuplicate[], verdict: ReturnType<typeof icDuplicateVerdict>): Record<string, unknown> {
  const byNumber = duplicateAnswer(duplicates);
  const ids = [...new Set([...(byNumber.possibleDuplicateOf ?? []), ...(verdict.answer.possibleDuplicateOf ?? [])])];
  return { ...verdict.answer, ...byNumber, ...(ids.length > 0 ? { possibleDuplicateOf: ids } : {}) };
}

/** What a prepared bill is compared by. */
function duplicateProbeOf(prepared: { billDate: string; currency: string; figures: BillFigures }, vendorReference: string | null | undefined): DuplicateProbe {
  return { vendorReference, billDate: prepared.billDate, currency: prepared.currency, grossMinor: prepared.figures.grossMinor };
}

/** D340 (bills-typo): `{ unusualValues }` for a write's answer when a date or the rate looks mistyped, else nothing. */
function typoAnswer(ctx: WorkspaceContext, input: CreateVendorBillInput, prepared: { billDate: string; dueDate: string; supplyDate: string; currency: string }): Record<string, unknown> {
  const unusual = unusualBillValues(ctx, {
    billDate: prepared.billDate,
    dueDate: prepared.dueDate,
    supplyDate: prepared.supplyDate,
    receivedDate: input.receivedDate ?? null,
    currency: prepared.currency,
    fxRate: input.fxRate ?? null,
  });
  return unusual.length > 0 ? { unusualValues: unusual } : {};
}

/** D237: the payment reference, message and head fields of a draft, written right after its insert. */
function writeBillExtras(ctx: WorkspaceContext, id: string, input: CreateVendorBillInput): Result | null {
  const ref = validatePaymentReference(input.paymentReferenceKind, input.paymentReference, input.paymentMessage);
  if ('ok' in ref) return ref;
  ctx.store.db
    .prepare(
      `UPDATE vendor_bill SET payment_reference_kind = ?, payment_reference = ?, payment_message = ?,
              title = ?, note = ?, owner_actor = ?, received_date = ?, tax_stated_minor = ?, without_bill = ? WHERE workspace_id = ? AND id = ?`,
    )
    .run(ref.kind, ref.reference, ref.message, input.title ?? null, input.note ?? null, input.ownerActor ?? null, input.receivedDate ?? null, input.taxAmountMinor ?? null, input.withoutBill === true ? 1 : 0, ctx.workspaceId, id);
  return null;
}

/** D342 point 6: a payment without a bill is a new kind of row, so the company switches it on first. */
function withoutBillGate(ctx: WorkspaceContext, input: CreateVendorBillInput): Result | null {
  if (input.withoutBill === undefined || input.withoutBill === false) return null;
  if (typeof input.withoutBill !== 'boolean') return err('invalid_input', { field: 'withoutBill' });
  if (getSetting<string>(ctx, 'creditor_payments.without_bill') === 'on') return null;
  return err('setting_off', { setting: 'creditor_payments.without_bill', field: 'withoutBill', hint: 'the company has not switched payments without a bill on' });
}

/** What a payment without a bill cannot carry: it is one amount on one account, with a purpose instead of a number. */
function withoutBillShape(input: CreateVendorBillInput): Result | null {
  const refused = (field: string, reason: string): Result => err('invalid_input', { field, reason, withoutBill: true });
  if (typeof input.title !== 'string' || input.title.trim() === '') return refused('title', 'say what is paid: there is no bill that does');
  if (input.lines !== undefined) return refused('lines', 'one amount on one account');
  if (input.printedTotals !== undefined) return refused('printedTotals', 'nothing was printed');
  if ((input.taxCode ?? 'none') !== 'none') return refused('taxCode', 'input VAT needs a bill');
  if ((input.taxAmountMinor ?? null) !== null) return refused('taxAmountMinor', 'input VAT needs a bill');
  if ((input.retentionMinor ?? null) !== null || (input.retentionRateBp ?? null) !== null) return refused('retentionMinor', 'a retention needs a bill');
  if (input.projectId !== undefined) return refused('projectId', 'a project counts bills');
  return null;
}

/** An account the company keeps its money on: moving money between two of them is a transfer, not a debt. */
function isOwnMoneyAccount(ctx: WorkspaceContext, accountId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 AS p FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ? LIMIT 1').get(ctx.workspaceId, accountId) !== undefined;
}

/** D237 (kr-ch-uid-check): a Swiss UID (CHE plus nine digits) and its mod-11 check digit, offline (A07's rule). */
const UID_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4] as const;
export function swissUidValid(raw: string): boolean {
  const compact = raw.toUpperCase().replace(/(?<!\s)\s*(MWST|TVA|IVA|HR)\s*$/, '').replace(/[^A-Z0-9]/g, '');
  if (!/^CHE\d{9}$/.test(compact)) return false;
  const digits = compact.slice(3);
  let sum = 0;
  for (let i = 0; i < 8; i += 1) sum += (UID_WEIGHTS[i] as number) * Number(digits[i]);
  const remainder = 11 - (sum % 11);
  if (remainder === 10) return false;
  return (remainder === 11 ? 0 : remainder) === Number(digits[8]);
}

/** `vendors.uid_check`: `off` (default), `warn` (the bill carries the warning), `refuse`. */
function uidCheck(ctx: WorkspaceContext, vendorId: string): { warning: string | null } | Result {
  const mode = getSetting<string>(ctx, 'vendors.uid_check') ?? 'off';
  if (mode === 'off') return { warning: null };
  const row = ctx.store.db.prepare('SELECT vat_number FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, vendorId) as { vat_number: string | null } | undefined;
  const uid = row?.vat_number?.trim() ?? '';
  if (uid === '' || swissUidValid(uid)) return { warning: null };
  if (mode === 'refuse') return err('invalid_vendor_uid', { vendorId, uid, hint: 'the supplier\'s UID fails its format or check digit: correct it on the contact' });
  return { warning: 'vendor_uid_invalid' };
}

/** `bills.required_on_post`: the members a bill must carry before it posts (a draft may be incomplete). */
function missingRequired(ctx: WorkspaceContext, bill: VendorBillRow): string | null {
  const raw = String(getSetting<string>(ctx, 'bills.required_on_post') ?? '');
  const wanted = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  const has: Record<string, boolean> = {
    receipt: bill.without_bill === 1 || bill.receipt_ref !== null || (ctx.store.db.prepare("SELECT 1 AS p FROM stored_file WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? LIMIT 1").get(ctx.workspaceId, bill.id) !== undefined),
    vendor_reference: bill.without_bill === 1 || bill.vendor_reference !== null && bill.vendor_reference.trim() !== '',
    due_date: bill.due_date !== null,
    supply_date: bill.supply_date !== null,
    title: (bill.title ?? '').trim() !== '',
  };
  for (const w of wanted) if (has[w] === false) return w;
  return null;
}

/**
 * The default due date of a bill recorded without one (D163, owner pick 04.10.2026): the bill date
 * plus the vendor's own Zahlungsfrist, else the workspace default, else 0 days. The ONE derivation in
 * `core/setup/paymentTerms.ts`, the same function a sales invoice is issued through; a vendor whose
 * terms are 0 is due on the bill date even when a workspace default is set.
 */
function defaultDueDate(ctx: WorkspaceContext, vendorId: string, billDate: string): string {
  return dueDateFor(ctx, { contactId: vendorId, documentDate: billDate });
}

/** The computed figures a bill stores, all from A06 and none of them arithmetic of A17's own. */
interface BillFigures {
  netMinor: number;
  taxAmountMinor: number;
  grossMinor: number;
  payableMinor: number;
  lines: VatJournalLine[];
  vorsteuerDeductible: boolean;
  kind: string;
  formLine: string | null;
  rateBp: number;
}

/**
 * Compute the figures and the legs for one bill, through A06 and only A06.
 *
 * `payableMinor` is read off the legs rather than assumed: it is the sum of what the counter account
 * is CREDITED, which is the gross for ordinary Vorsteuer, the net for Bezugsteuer and the assessed tax
 * for Einfuhrsteuer. Deriving it from the legs means the debt and the ledger cannot disagree even when
 * a future A05 kind books a shape neither of them anticipated.
 */
/** D340 point 3: a refused VAT difference names the setting and the company's own limit, never only the engine's cap. */
function withVatChangeSetting(ctx: WorkspaceContext, refused: Result): Result {
  if (refused.ok || refused.error !== 'vat_change_too_large') return refused;
  const maxMinor = getSetting<number>(ctx, 'bills.vat_change_max_rappen');
  return { ...refused, maxMinor, setting: 'bills.vat_change_max_rappen' } as Result;
}

function figuresFor(
  ctx: WorkspaceContext,
  input: {
    amountMinor: number;
    amountIsGross: boolean;
    taxCode: string | null;
    supplyDate: string;
    expenseAccountId: string;
    payableAccountId: string;
    costCenterId?: string | undefined;
    /** D340 point 3 (bills-vat): the VAT as the paper states it, within `bills.vat_change_max_rappen`. */
    statedTaxMinor?: number | null | undefined;
  },
): BillFigures | Result {
  // D237: "keine MWST" is stored on the bill as the deliberate `none` (so a later post sees the choice was
  // made), and priced as no code, so the legs and their trace are exactly what a bill without one booked.
  if (input.taxCode === 'none') input = { ...input, taxCode: null };
  const computed = computeLineTax(ctx, {
    amountMinor: input.amountMinor,
    amountIsGross: input.amountIsGross,
    taxCode: input.taxCode,
    supplyDate: input.supplyDate,
    statedTaxMinor: input.statedTaxMinor ?? null,
  });
  if (!computed.ok) return withVatChangeSetting(ctx, computed);
  const changedFrom = computed.computedTaxMinor as number | undefined;
  const maxMinor = getSetting<number>(ctx, 'bills.vat_change_max_rappen');
  if (changedFrom !== undefined && Math.abs((computed.taxMinor as number) - changedFrom) > maxMinor) {
    return withVatChangeSetting(ctx, err('vat_change_too_large', { statedMinor: computed.taxMinor, computedMinor: changedFrom, maxMinor }));
  }

  let lines: VatJournalLine[];
  try {
    lines = buildVatLines(ctx, {
      counterAccount: input.payableAccountId,
      revenueOrExpenseAccount: input.expenseAccountId,
      amountMinor: input.amountMinor,
      amountIsGross: input.amountIsGross,
      taxCode: input.taxCode,
      direction: 'input',
      supplyDate: input.supplyDate,
      statedTaxMinor: input.statedTaxMinor ?? null,
      ...(input.costCenterId !== undefined ? { costCenterId: input.costCenterId } : {}),
    });
  } catch (e) {
    // `buildVatLines` throws a structured cause (a missing 1170/1171/2200, an unknown code) rather
    // than returning a Result. Surfaced as a P9 rejection so the caller reads a code, not a stack.
    const message = e instanceof Error ? e.message : String(e);
    if (message.startsWith('missing_vat_account:')) {
      return err('needs_account', { role: 'vatAccount', number: message.split(': ')[1] ?? null, reason: 'missing' });
    }
    return err('vat_build_failed', { reason: message });
  }

  const payableMinor = lines
    .filter((l) => l.account === input.payableAccountId)
    .reduce((n, l) => n + (l.credit ?? 0) - (l.debit ?? 0), 0);

  return {
    netMinor: computed.netMinor as number,
    taxAmountMinor: computed.taxMinor as number,
    grossMinor: computed.grossMinor as number,
    payableMinor,
    lines,
    // Under Saldo (MWSTG Art. 37) the flat rate already imputes input tax, so nothing is separately
    // reclaimable and the expense books gross. That is REPORTED rather than refused: the booking is
    // correct and the operator is entitled to know the Vorsteuer was not split out.
    vorsteuerDeductible: computed.deductible as boolean,
    kind: computed.kind as string,
    formLine: (computed.formLine as string | null) ?? null,
    rateBp: computed.rateBp as number,
  };
}

/** Everything `createVendorBill` and `recordExpense` both validate, resolved once. */
interface PreparedBill {
  vendor: { id: string; name: string };
  expense: AccountRow;
  payable: AccountRow;
  billDate: string;
  dueDate: string;
  supplyDate: string;
  currency: string;
  amountIsGross: boolean;
  taxCode: string | null;
  figures: BillFigures;
  /** A45: the priced lines of a bill with lines. */
  priced?: PricedLine[];
  /** The printed-figures check, when the caller stated `printedTotals`. */
  figuresCheck?: FiguresCheckStatus;
}

/** The printed-figures check of a prepared bill: the bill with its status, or the refusal. */
function withPrintedCheck(ctx: WorkspaceContext, input: CreateVendorBillInput, prepared: PreparedBill): PreparedBill | Result {
  if (input.printedTotals === undefined) return prepared;
  const f = prepared.figures;
  const checked = checkPrintedFigures(
    input.printedTotals,
    { netMinor: f.netMinor, taxAmountMinor: f.taxAmountMinor, grossMinor: f.grossMinor, payableMinor: f.payableMinor },
    getSetting<number>(ctx, 'belege.vat_delta_tolerance_rappen'),
    prepared.priced !== undefined ? null : prepared.amountIsGross ? 'total' : 'net',
  );
  if ('ok' in checked) return checked;
  return { ...prepared, figuresCheck: checked.status };
}

/** A45: one line's own checks (account, cost centre, project, the input-side code), as a head-only bill is checked. */
function checkBillLine(ctx: WorkspaceContext, line: VendorBillLineInput, field: string, supplyDate: string): Result | null {
  const acc = readAccount(ctx, line.accountId);
  if (acc === undefined || acc.archived === 1) return err('needs_account', { field: `${field}.accountId`, reason: acc === undefined ? 'unknown' : 'archived' });
  if (!EXPENSE_ACCOUNT_TYPES.has(acc.type)) return err('needs_account', { field: `${field}.accountId`, reason: 'not_an_expense_or_asset_account', accountNumber: acc.number });
  if (RESERVED_EXPENSE_ACCOUNTS.has(acc.number)) return err('needs_account', { field: `${field}.accountId`, reason: 'reserved_account', accountNumber: acc.number });
  if (line.costCenterId !== undefined) {
    const cc = ctx.store.db.prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.costCenterId) as { archived: number } | undefined;
    if (cc === undefined || cc.archived === 1) return err('invalid_reference', { field: `${field}.costCenterId` });
  }
  if (line.projectId !== undefined && readProject(ctx, line.projectId) === undefined) return err('invalid_reference', { field: `${field}.projectId` });
  if (line.splits !== undefined && line.splits.length > 0) {
    if (getSetting<string>(ctx, 'bills.line_split') !== 'on') return err('invalid_input', { field: `${field}.splits`, reason: 'bills.line_split is off' });
    for (const [k, sp] of line.splits.entries()) {
      // D285 wo-bill-project (F10): a split's project is checked as the line's is.
      if (sp.projectId !== undefined && readProject(ctx, sp.projectId) === undefined) return err('invalid_reference', { field: `${field}.splits[${k}].projectId` });
      if (sp.costCenterId === undefined) continue;
      const cc = ctx.store.db.prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, sp.costCenterId) as { archived: number } | undefined;
      if (cc === undefined || cc.archived === 1) return err('invalid_reference', { field: `${field}.splits[${k}].costCenterId` });
    }
  }
  const missing = refuseMissingTaxCode(ctx, line.taxCode, supplyDate);
  if (missing) return { ...missing, field: `${field}.taxCode` } as Result;
  return guardTaxCodeSide(ctx, line.taxCode, supplyDate);
}

/** A45: price a bill's lines through `figuresFor`, one line at a time (no second pricing path). */
function linesFigures(
  ctx: WorkspaceContext,
  lines: unknown,
  amountIsGross: boolean,
  supplyDate: string,
  payableId: string,
): LinesFigures | Result {
  return priceLines(
    lines,
    payableId,
    (l) => {
      const f = figuresFor(ctx, {
        amountMinor: l.amountMinor,
        amountIsGross,
        taxCode: l.taxCode,
        supplyDate,
        expenseAccountId: l.accountId,
        payableAccountId: payableId,
        ...(l.costCenterId !== undefined ? { costCenterId: l.costCenterId } : {}),
        statedTaxMinor: l.statedTaxMinor,
      });
      return 'ok' in f ? f : f;
    },
    (line, field) => checkBillLine(ctx, line, field, supplyDate),
  );
}

function asBillFigures(f: LinesFigures): BillFigures {
  return {
    netMinor: f.netMinor,
    taxAmountMinor: f.taxAmountMinor,
    grossMinor: f.grossMinor,
    payableMinor: f.payableMinor,
    lines: f.lines,
    vorsteuerDeductible: f.vorsteuerDeductible,
    kind: f.hasInputTax ? 'input' : 'none',
    formLine: null,
    rateBp: 0,
  };
}

/**
 * D285 wo-project-cc (`billing.project_cost_centre`, off by default): the input with the project's cost centre filled in
 * where a head, line or split names a project and no cost centre. Applied before `prepare` by every writer, so the
 * stored draft and the posting carry the same cost centre. A cost centre the bill names always wins.
 */
function withProjectCostCentre(ctx: WorkspaceContext, input: CreateVendorBillInput): CreateVendorBillInput {
  if (getSetting<string>(ctx, 'billing.project_cost_centre') !== 'on') return input;
  {
    const headCc = input.costCenterId ?? (typeof input.projectId === 'string' ? projectCostCenterDefault(ctx, input.projectId) : undefined);
    input = { ...input, ...(headCc !== undefined ? { costCenterId: headCc } : {}) };
    if (Array.isArray(input.lines)) {
      input = {
        ...input,
        lines: input.lines.map((raw) => {
          if (raw === null || typeof raw !== 'object') return raw;
          const l = raw as VendorBillLineInput;
          // The line's own project first; a line for the head's project takes the head's cost centre (the one the bill
          // names, else the project's); a line for no project is left as it is.
          const lineCc =
            l.costCenterId ??
            (typeof l.projectId === 'string' ? projectCostCenterDefault(ctx, l.projectId) : typeof input.projectId === 'string' ? input.costCenterId : undefined);
          const splits = Array.isArray(l.splits)
            ? l.splits.map((sp) => (sp !== null && typeof sp === 'object' && sp.costCenterId === undefined && sp.projectId !== undefined ? { ...sp, ...(projectCostCenterDefault(ctx, sp.projectId) !== undefined ? { costCenterId: projectCostCenterDefault(ctx, sp.projectId) as string } : {}) } : sp))
            : l.splits;
          return { ...l, ...(lineCc !== undefined ? { costCenterId: lineCc } : {}), ...(splits !== undefined ? { splits } : {}) };
        }),
      };
    }
  }
  return input;
}

function prepare(ctx: WorkspaceContext, input: CreateVendorBillInput): PreparedBill | Result {
  // A45: a bill with lines takes its head account and amount from them; the head-only checks below still run.
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines) || input.lines.length === 0) return err('invalid_input', { field: 'lines', reason: 'one to a hundred lines' });
    const first = input.lines[0] as VendorBillLineInput | undefined;
    input = { ...input, expenseAccountId: typeof first?.accountId === 'string' ? first.accountId : '', amountMinor: 1, taxCode: typeof first?.taxCode === 'string' ? first.taxCode : null };
  }
  const withoutBill = input.withoutBill === true;
  const shape = withoutBill ? withoutBillShape(input) : null;
  if (shape !== null) return shape;
  const guard =
    requireString(input.vendorId, 'vendorId') ??
    requireDate(input.billDate, 'billDate') ??
    optionalDate(input.dueDate, 'dueDate') ??
    optionalDate(input.supplyDate, 'supplyDate') ??
    requireString(input.expenseAccountId, 'expenseAccountId') ??
    optionalId(input.costCenterId, 'costCenterId') ??
    optionalId(input.projectId, 'projectId') ??
    optionalText(input.vendorReference, 'vendorReference') ??
    optionalText(input.receiptRef, 'receiptRef') ??
    optionalText(input.title, 'title') ??
    optionalText(input.note, 'note') ??
    optionalText(input.ownerActor, 'ownerActor') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!isPositiveMinor(input.amountMinor)) return err('invalid_input', { field: 'amountMinor' });
  const refCheck = validatePaymentReference(input.paymentReferenceKind, input.paymentReference, input.paymentMessage);
  if ('ok' in refCheck) return refCheck;
  if (input.amountIsGross !== undefined && typeof input.amountIsGross !== 'boolean') {
    return err('invalid_input', { field: 'amountIsGross' });
  }
  if (input.taxCode !== undefined && input.taxCode !== null && typeof input.taxCode !== 'string') {
    return err('invalid_input', { field: 'taxCode' });
  }
  // N01 critic (pre-existing defect): the declared fxRate is a decimal string or absent; a foreign bill
  // stores it and posts at it (needs_fx_rate tells a caller to pass one).
  if (input.fxRate !== undefined && input.fxRate !== null && parseRate(input.fxRate) === null) {
    return err('invalid_input', { field: 'fxRate' });
  }
  const printedShape = printedTotalsRefusal(input.printedTotals);
  if (printedShape) return printedShape;

  const vendor = resolveVendor(ctx, input.vendorId);
  if ('ok' in vendor) return vendor;
  if (input.receivedDate !== undefined) {
    const bad = optionalDate(input.receivedDate, 'receivedDate');
    if (bad) return bad;
    if (input.receivedDate < input.billDate) return err('invalid_input', { field: 'receivedDate', reason: 'a bill is received on or after its date' });
  }
  const uid = uidCheck(ctx, vendor.id);
  if ('ok' in uid) return uid;

  const expense = readAccount(ctx, input.expenseAccountId);
  if (expense === undefined || expense.archived === 1) {
    return err('needs_account', { field: 'expenseAccountId', reason: expense === undefined ? 'unknown' : 'archived' });
  }
  if (!(withoutBill ? WITHOUT_BILL_ACCOUNT_TYPES : EXPENSE_ACCOUNT_TYPES).has(expense.type)) {
    // A purchase is a cost or a capitalised asset. Debiting revenue or equity with a supplier bill
    // balances and reports nonsense, and the operator cannot see it in the totals.
    return err('needs_account', {
      field: 'expenseAccountId',
      reason: withoutBill ? 'an_income_account' : 'not_an_expense_or_asset_account',
      accountNumber: expense.number,
      accountType: expense.type,
    });
  }
  if (RESERVED_EXPENSE_ACCOUNTS.has(expense.number) || (withoutBill && isOwnMoneyAccount(ctx, expense.id))) {
    // 1170 and 1171 are asset accounts, so they PASS the type check, and booking the cost side of a
    // bill onto one would silently double the Vorsteuer figure this module then reads back off the
    // entry. 2000 would corrupt the payable the same way, and 2200 would put purchase tax on the
    // output line. Refused by NUMBER, which is where those four accounts are already defined once.
    return err('needs_account', {
      field: 'expenseAccountId',
      reason: 'reserved_account',
      accountNumber: expense.number,
      hint: 'the Kreditoren and MWST accounts are booked by the engine; name the cost or asset account the purchase belongs to',
    });
  }

  if (input.costCenterId !== undefined) {
    const cc = ctx.store.db
      .prepare('SELECT id, archived FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.costCenterId) as { id: string; archived: number } | undefined;
    if (cc === undefined || cc.archived === 1) {
      return err('invalid_reference', { field: 'costCenterId' });
    }
  }

  // §H-TENANT via readProject (workspace-fenced): a cross-tenant or unknown project is refused the
  // same way, so no project id is probeable through a bill.
  if (input.projectId !== undefined && readProject(ctx, input.projectId) === undefined) {
    return err('invalid_reference', { field: 'projectId' });
  }

  const payable = resolvePayableAccount(ctx);
  if ('ok' in payable) return payable;

  const billDate = input.billDate;
  const supplyDate = input.supplyDate ?? billDate;
  const taxCode = withoutBill ? 'none' : input.taxCode ?? null;
  const missingCode = refuseMissingTaxCode(ctx, taxCode, supplyDate);
  if (missingCode) return missingCode;
  const sideErr = guardTaxCodeSide(ctx, taxCode, supplyDate);
  if (sideErr) return sideErr;

  const base = baseCurrencyOf(ctx);
  const currency = input.currency ?? base;
  if (typeof currency !== 'string') return err('invalid_input', { field: 'currency' });

  const amountIsGross = input.amountIsGross ?? true;
  if (input.lines !== undefined && (input.taxAmountMinor ?? null) !== null) {
    return err('invalid_input', { field: 'taxAmountMinor', reason: 'bill_has_lines', hint: 'each line states its own taxAmountMinor' });
  }
  const figures = figuresFor(ctx, {
    amountMinor: input.amountMinor,
    amountIsGross,
    taxCode,
    supplyDate,
    expenseAccountId: expense.id,
    payableAccountId: payable.id,
    ...(input.costCenterId !== undefined ? { costCenterId: input.costCenterId } : {}),
    statedTaxMinor: input.taxAmountMinor,
  });
  if ('ok' in figures) return figures;

  if (input.lines !== undefined) {
    const lf = linesFigures(ctx, input.lines, amountIsGross, supplyDate, payable.id);
    if ('ok' in lf) return lf;
    const headAccount = readAccount(ctx, lf.headAccountId) as AccountRow;
    return withPrintedCheck(ctx, input, {
      vendor,
      expense: headAccount,
      payable,
      billDate,
      dueDate: input.dueDate ?? defaultDueDate(ctx, vendor.id, billDate),
      supplyDate,
      currency,
      amountIsGross,
      taxCode: lf.headTaxCode,
      figures: asBillFigures(lf),
      priced: lf.priced,
    });
  }

  return withPrintedCheck(ctx, input, {
    vendor,
    expense,
    payable,
    billDate,
    dueDate: input.dueDate ?? defaultDueDate(ctx, vendor.id, billDate),
    supplyDate,
    currency,
    amountIsGross,
    taxCode,
    figures,
  });
}

// --- createVendorBill -----------------------------------------------------------------------------

/**
 * Write a DRAFT bill. No posting, no ledger effect, nothing in a period lock's way.
 *
 * This is the agent's entry point (P8): an agent drafts and a human posts, so the two-step pair is
 * what keeps an unattended caller draft-first by default. `recordExpense` is the human one-shot.
 */
export function createVendorBill(ctx: WorkspaceContext, input: CreateVendorBillInput, from: { captureId?: string; ownFieldsFollow?: boolean } = {}): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;

  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['create_vendor_bill', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'create_vendor_bill');
  if (replayed !== undefined) return replayed;

  // The raw key is unique per workspace at the DB layer, which is STRONGER than the memo above: the
  // memo replays an identical retry, this refuses a key reused for a DIFFERENT bill. Checked here so
  // the refusal is a P9 Result naming the bill that already holds the key rather than a driver
  // constraint escaping as a throw.
  const holder = ctx.store.db
    .prepare('SELECT id FROM vendor_bill WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (holder !== undefined) {
    return err('idempotency_key_conflict', {
      idempotencyKey: input.idempotencyKey,
      vendorBillId: holder.id,
      reason: 'this key already created a different bill; a retry must repeat the same input',
    });
  }

  const off = withoutBillGate(ctx, input);
  if (off !== null) return off;
  const fill = fillBillLinesFromItems(ctx, input);
  input = withProjectCostCentre(ctx, fill.input);
  const prepared = prepare(ctx, input);
  if ('ok' in prepared) return withFillWarnings(prepared, fill.warnings);
  const dup = duplicateGate(ctx, prepared.vendor.id, duplicateProbeOf(prepared, input.vendorReference), input.confirmDuplicate === true);
  if ('refused' in dup) return bothQuestions(ctx, dup.refused, prepared, input.vendorReference, from.captureId === undefined ? {} : { ownCaptureId: from.captureId });

  // `runGuarded`: a receipt refusal (R1) thrown from `insertDraft` rolls the bill back, never memoised.
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_vendor_bill', () => {
      const partner = icGate(ctx, prepared, input.vendorReference, input.confirmDuplicate === true, from.captureId === undefined ? {} : { ownCaptureId: from.captureId });
      const id = insertDraft(ctx, input, prepared, from.ownFieldsFollow);
      recordIcOverride(ctx, id, partner);
      ctx.audit.record({
        entityKind: 'vendor_bill',
        entityId: id,
        action: 'create',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      return ok({
        vendorBill: vendorBillEcho(ctx, id),
        vendorBillId: id,
        ...ownFieldsTold(ctx, 'vendor_bill', id),
        ...duplicatesTold(dup.duplicates, partner),
        ...typoAnswer(ctx, input, prepared),
        ...(prepared.figuresCheck !== undefined ? { figuresCheck: prepared.figuresCheck } : {}),
        ...(fill.warnings.length > 0 ? { warnings: fill.warnings } : {}),
      });
    }),
  );
}

function insertDraft(ctx: WorkspaceContext, input: CreateVendorBillInput, prepared: PreparedBill, ownFieldsFollow = false): string {
  const id = ctx.ids.next('vbill');
  ctx.store.db
    .prepare(
      `INSERT INTO vendor_bill
         (id, workspace_id, contact_id, bill_date, due_date, supply_date, vendor_reference, currency,
          amount_is_gross, net_minor, tax_code, tax_amount_minor, gross_minor, payable_minor,
          expense_account_id, cost_center_id, project_id, receipt_ref, status, base_net_minor, base_tax_minor,
          base_gross_minor, base_payable_minor, fx_rate, entry_id, reversal_entry_id, void_reason,
          idempotency_key, created_by, created_at, posted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft',
               NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL, ?, ?, ?, NULL)`,
    )
    .run(
      id,
      ctx.workspaceId,
      prepared.vendor.id,
      prepared.billDate,
      prepared.dueDate,
      prepared.supplyDate,
      input.vendorReference ?? null,
      prepared.currency,
      prepared.amountIsGross ? 1 : 0,
      prepared.figures.netMinor,
      prepared.taxCode,
      prepared.figures.taxAmountMinor,
      prepared.figures.grossMinor,
      prepared.figures.payableMinor,
      prepared.expense.id,
      input.costCenterId ?? null,
      input.projectId ?? null,
      input.receiptRef ?? null,
      // N01 critic: the caller's rate for a foreign bill (read by postBillRow as its explicit rate).
      foreignRate(ctx, prepared.currency, input.fxRate),
      input.idempotencyKey,
      ctx.actor,
      ctx.clock.now(),
    );
  const extras = writeBillExtras(ctx, id, input);
  if (extras !== null) throw new BillAbort(extras);
  if (prepared.priced !== undefined) writeLines(ctx, id, prepared.priced);
  const retention = writeRetention(ctx, id, input);
  if (retention !== null) throw new BillAbort(retention);
  linkPointedReceipt(ctx, input.receiptRef, id);
  // The copy of a corrected bill says what that bill says, no start value and no question of its own (`carryBeside`).
  if (ownFieldsFollow) return id;
  const own = beginOwnFields(ctx, 'vendor_bill', input.customFields);
  if (!own.ok) throw new BillAbort(own);
  own.store(id);
  return id;
}

/**
 * R1 (N02): a `receiptRef` that names a STORED file of this workspace is the bill's receipt, so the file
 * is linked to the bill (the OR 958f floor follows it) through `linkFile`, whose receipt guard judges a
 * receipt that already evidences another live booking. A reference that names no stored file (a paper
 * archive number) stays a pointer: there are no bytes to judge. Throws `BillAbort` on a refusal.
 */
function linkPointedReceipt(ctx: WorkspaceContext, receiptRef: string | undefined, vendorBillId: string): void {
  if (typeof receiptRef !== 'string' || receiptRef.length === 0) return;
  const linked = linkReceiptPointer(ctx, receiptRef, 'vendor_bill', vendorBillId);
  if (linked !== undefined && !linked.ok) throw new BillAbort(linked);
}

// --- postVendorBill -------------------------------------------------------------------------------

/**
 * Post an existing draft: the ONE place a vendor bill reaches the ledger.
 *
 * The figures are RE-COMPUTED from the stored input rather than replayed from the stored output, and
 * that is deliberate: a draft can sit for a week, and if the workspace's VAT method or a rate era
 * changed in between, the booking must be the one that is correct at the supply date now, not the one
 * a stale preview cached. The stored figures are then refreshed to match what was actually posted, so
 * the row and the entry agree by construction.
 */
export function postVendorBill(ctx: WorkspaceContext, input: PostVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const expected = input.expectedFingerprint;
  if (expected !== undefined && (typeof expected !== 'string' || expected.trim() === '')) {
    return err('invalid_input', { field: 'expectedFingerprint', reason: 'a non-empty fingerprint string, as the bill read answers it' });
  }

  const scopedKey = JSON.stringify(['post_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  // Critic 18.12.2026 F4 sweep (defect repair): the read and the guards run in the IMMEDIATE transaction that posts,
  // so the figures posted are the row as it stands at commit, never a snapshot another writer changed.
  return runGuarded(() => ctx.store.tx(() => {
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'post_vendor_bill');
  if (replayed !== undefined) return replayed;

  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  // A REPLAY UNDER A DIFFERENT KEY IS NOT AN ERROR TO HIDE: it is the one shape that would
  // double-post, and it is refused with the entry the bill already carries so the caller can see
  // there is nothing left to do.
  if (bill.status === 'posted') {
    return err('already_posted', { vendorBillId: bill.id, entryId: bill.entry_id });
  }
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  // Round 4 (defect repair, the last instance of the class): the person's Buchen books the bill they saw or
  // nothing. Compared inside this IMMEDIATE transaction, so no other connection writes between it and the post.
  if (expected !== undefined) {
    const actual = approvalFingerprintOf(ctx, bill);
    if (actual !== expected) {
      return err('approval_version_mismatch', {
        vendorBillId: bill.id,
        expectedFingerprint: expected,
        actualFingerprint: actual,
        hint: 'the bill changed after it was read; read it again and post what it says now',
      });
    }
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'post_vendor_bill', () => {
      const posted = postBillRow(ctx, bill);
      if (!posted.ok) throw new BillAbort(posted);
      settleBillMatches(ctx, bill.id); // D236 e16: a draft's preview match consumes now (the match slice's seam)
      followItemCostOnBillPost(ctx, bill.id); // D236 ek-use-item-cost on_bill (the W3PO slice's seam; a no-op unless set)
      // US-A17.19: another bill may have arrived since the draft. Named, never refused here: `refuse` asked at the draft.
      const duplicates = getSetting<string>(ctx, 'bills.duplicate_check') === 'off'
        ? []
        : possibleDuplicates(ctx, supplierOf(ctx, bill), { vendorReference: bill.vendor_reference, billDate: bill.bill_date, currency: bill.currency, grossMinor: bill.gross_minor }, bill.id);
      return duplicates.length > 0 ? ok({ ...(posted as Record<string, unknown>), ...duplicateAnswer(duplicates) }) : posted;
    });
  }));
}

/**
 * The shared post: used by `postVendorBill` and, unchanged, by `recordExpense`.
 *
 * ONE implementation, which is what makes the spec's §8 claim ("`recordExpense` produces an identical
 * posting to a separate create + post pair") a property of the code rather than a promise about it.
 */
/**
 * What a bill WOULD post, computed and never written: the entry date (under the active `bills.vat_period_date`),
 * the journal lines with their accounts, VAT codes, rates, amounts and dimensions, the retention leg and the FX
 * rate. `postBillRow` posts exactly this plan, and `approvalFingerprintOf` hashes it, so the approval fingerprint
 * derives from what posts and a new posting input cannot be left out of it (critic 18.12.2026, F1/F3).
 */
interface BillPostingPlan {
  entryDate: string;
  figures: BillFigures;
  base: string;
  fx: { rate: string };
  payableAccountId: string;
}

/**
 * The day a bill books on (D237, kr-head-received-date): the bill date, or under `bills.vat_period_date` = received_date
 * the Eingangsdatum where the bill carries one, and with it the Vorsteuer period. The posting and the seal of a year
 * (`checklists/yearDrafts.ts`) both ask here, so a year never waits for another day than the one that books.
 */
export function billPostingDay(ctx: WorkspaceContext, bill: { readonly bill_date: string; readonly received_date?: string | null }): string {
  return getSetting<string>(ctx, 'bills.vat_period_date') === 'received_date' ? (bill.received_date ?? bill.bill_date) : bill.bill_date;
}

/** The day a booked bill's entry carries. */
function billPostingDayOf(ctx: WorkspaceContext, bill: VendorBillRow): string {
  return (ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, bill.entry_id) as { date: string }).date;
}

function planBillPosting(ctx: WorkspaceContext, bill: VendorBillRow): BillPostingPlan | Result {
  const payable = resolvePayableAccount(ctx);
  if ('ok' in payable) return payable;
  // D237 (kr-head-required, off by default): the members a bill must carry before it posts.
  const missing = missingRequired(ctx, bill);
  if (missing !== null) return err('missing_required_field', { vendorBillId: bill.id, field: missing, hint: 'bills.required_on_post asks for it before the bill posts' });
  // The rate still follows the supply date and the FX rate the bill date.
  const entryDate = billPostingDay(ctx, bill);

  const supplyDate = bill.supply_date ?? bill.bill_date;
  // A45: a bill with lines is priced from its stored lines, each through the checks a head-only bill passes.
  const stored = storedLines(ctx, bill.id);
  const marker = markerOf(ctx, bill.id);
  const unfit = marker === undefined ? null : markedBillRefusal(ctx, marker, bill, stored, retentionOf(ctx, bill.id));
  if (unfit !== null) return unfit;
  const lined = stored.length > 0 ? linesFigures(ctx, linesAsInput(stored), bill.amount_is_gross === 1, supplyDate, payable.id) : null;
  if (lined !== null && 'ok' in lined) return lined;
  if (lined === null) {
    const missingCode = refuseMissingTaxCode(ctx, bill.tax_code, supplyDate, { vendorBillId: bill.id });
    if (missingCode) return missingCode;
    const sideErr = guardTaxCodeSide(ctx, bill.tax_code, supplyDate);
    if (sideErr) return sideErr;
  }

  let figures = lined !== null ? asBillFigures(lined) : figuresFor(ctx, {
    amountMinor: bill.amount_is_gross === 1 ? bill.gross_minor : bill.net_minor,
    amountIsGross: bill.amount_is_gross === 1,
    taxCode: bill.tax_code,
    supplyDate,
    expenseAccountId: bill.expense_account_id,
    payableAccountId: payable.id,
    ...(bill.cost_center_id !== null ? { costCenterId: bill.cost_center_id } : {}),
    statedTaxMinor: bill.tax_stated_minor,
  });
  if ('ok' in figures) return figures;

  // D237 / A45 US-A45.6 (kr-line-retention): the Garantierückbehalt is credited to the retention account instead of
  // 2000; the cost and the VAT stay on the full amount, the payable is the gross less the retention.
  const retained = retentionOf(ctx, bill.id);
  if (retained > 0) {
    const account = retentionAccount(ctx);
    if (account === null) return err('needs_account', { setting: 'bills.retention_account', vendorBillId: bill.id, reason: 'the bill withholds a retention but retention is off' });
    if ('ok' in account) return account;
    if (bill.currency !== baseCurrencyOf(ctx)) return err('retention_book_currency_only', { vendorBillId: bill.id, currency: bill.currency });
    if (retained >= figures.payableMinor) return err('invalid_input', { field: 'retentionMinor', vendorBillId: bill.id, amountMinor: retained, payableMinor: figures.payableMinor, reason: 'less than what the bill owes' });
    const at = figures.lines.findIndex((l) => l.account === payable.id && (l.credit ?? 0) >= retained);
    if (at < 0) return err('invalid_input', { field: 'retentionMinor', vendorBillId: bill.id, reason: 'no payable credit to withhold it from' });
    const lines = figures.lines.map((l, i) => (i === at ? { ...l, credit: (l.credit ?? 0) - retained } : l));
    lines.splice(at + 1, 0, { account: account.id, credit: retained } as (typeof lines)[number]);
    figures = { ...figures, lines, payableMinor: figures.payableMinor - retained };
  }

  // §H-FX at the BILL date (MWSTV Art. 45 Abs. 1 on the purchase side). No admissible rate means the
  // whole post is refused with the pair, the date and the verb that fixes it, never converted at a
  // guess.
  const base = baseCurrencyOf(ctx);
  const resolution = resolveFxRate(ctx, {
    currency: bill.currency,
    date: bill.bill_date,
    ...(bill.fx_rate !== null ? { explicitRate: bill.fx_rate } : {}),
  });
  if (!resolution.ok) return resolution;
  const fx = resolution.resolved;
  // erf-V10: the bill that replaces a voided one (`correct_vendor_bill`) keeps the codes that one had booked for the
  // same day of supply; another code, or another day, is a new choice and is judged by the ledger.
  const replaced = bill.replaces_bill_id ? readVendorBillRow(ctx, bill.replaces_bill_id) : undefined;
  // Outside the VAT duty it deducts nothing anew, whatever the voided bill did (US-A05.12).
  if (replaced !== undefined && (replaced.supply_date ?? replaced.bill_date) === supplyDate && !outsideVatDuty(ctx, supplyDate)) {
    const codes = billTaxCodes(ctx, replaced);
    for (const line of figures.lines) if (typeof line.taxCode === 'string' && codes.has(line.taxCode)) carryTaxCode(line);
  }
  return { entryDate, figures, base, fx, payableAccountId: payable.id };
}

/**
 * The columns the approval fingerprint leaves out, and only these: the words, the workflow stamps and the
 * bookkeeping of the row itself. EVERY OTHER COLUMN of `vendor_bill`, `vendor_bill_line`, `bill_retention`
 * and the payee columns of `creditor_bank_profile` is hashed, so a column added later is covered by default
 * (test/purchase/approval-race.test.mjs changes each covered column one at a time and expects a new fingerprint).
 */
export const APPROVAL_FINGERPRINT_IGNORES = {
  vendor_bill: [
    'workspace_id', 'title', 'note', 'owner_actor', 'receipt_ref', 'status', 'entry_id', 'reversal_entry_id', 'void_reason',
    'posted_at', 'idempotency_key', 'created_by', 'created_at', 'approved_by', 'approved_at', 'rejected_reason',
    'rejected_by', 'rejected_at', 'hold_reason', 'held_by', 'held_at', 'replaces_bill_id', 'written_off_minor',
  ],
  vendor_bill_line: ['id', 'workspace_id', 'vendor_bill_id', 'text', 'created_at'],
  bill_retention: ['id', 'workspace_id', 'vendor_bill_id', 'created_by', 'created_at'],
  creditor_bank_profile: [
    'id', 'workspace_id', 'contact_id', 'updated_by', 'updated_at', 'pending_iban', 'pending_is_qr_iban', 'pending_by',
    'pending_at', 'pending_source', 'confirmed', 'payment_hold_reason',
  ],
} as const;

function withoutIgnored(table: keyof typeof APPROVAL_FINGERPRINT_IGNORES, row: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (row === undefined) return null;
  const ignored: readonly string[] = APPROVAL_FINGERPRINT_IGNORES[table];
  return Object.fromEntries(Object.entries(row).filter(([k]) => !ignored.includes(k)).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
}

/**
 * The approval fingerprint (`vbf2:`) of one bill: a digest of what approving it would DO, so
 * `approve_vendor_bill` can prove the bill it posts is the bill the approver saw (paper critic 18.12.2026:
 * the Studio and `till mcp` write the same file).
 *
 * Two halves, both hashed:
 *  - THE WOULD-BE POSTING, `planBillPosting`, the very plan `postBillRow` posts: the entry date under the
 *    active `bills.vat_period_date`, every journal line (account, debit, credit, VAT code, rate, cost centre,
 *    the VAT trace), the retention leg and the FX rate. A setting, a rate table or a new posting input that
 *    changes the posting changes the fingerprint without anyone listing it here (critic F1). An unpostable bill
 *    hashes its refusal instead.
 *  - THE ROWS, every column of the bill, its lines, its retention and the payee's IBAN profile except the
 *    words and workflow stamps in `APPROVAL_FINGERPRINT_IGNORES`: the payee, the payment reference and message,
 *    the due date, a line's project and item (which the journal does not carry, critic F3 and Low).
 *
 * §H-TENANT on every read.
 */
export function approvalFingerprintOf(ctx: WorkspaceContext, bill: VendorBillRow): string {
  const plan = planBillPosting(ctx, bill);
  const posting =
    'ok' in plan
      ? { unpostable: plan }
      : {
          date: plan.entryDate,
          currency: bill.currency,
          base: plan.base,
          fxRate: plan.fx.rate,
          payable: plan.figures.payableMinor,
          lines: plan.figures.lines,
        };
  const db = ctx.store.db;
  const lines = (db
    .prepare('SELECT * FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY position, id')
    .all(ctx.workspaceId, bill.id) as Record<string, unknown>[]).map((l) => withoutIgnored('vendor_bill_line', l));
  const retention = db.prepare('SELECT * FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, bill.id) as Record<string, unknown> | undefined;
  // The payee as a payment run finds it: through the merge identity (pain001 resolves the survivor the same way).
  const payeeId = resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id;
  const payee = db.prepare('SELECT * FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?').get(ctx.workspaceId, payeeId) as Record<string, unknown> | undefined;
  const facts = {
    posting,
    bill: withoutIgnored('vendor_bill', bill as unknown as Record<string, unknown>),
    lines,
    retention: withoutIgnored('bill_retention', retention),
    payee: withoutIgnored('creditor_bank_profile', payee),
    // A47 (M12): an approved bill never becomes an Anzahlung unseen. Only a marked bill has the key, so no other changes.
    ...(markerOf(ctx, bill.id) !== undefined ? { prepayment: markerOf(ctx, bill.id) } : {}),
  };
  return `vbf2:${createHash('sha256').update(JSON.stringify(facts)).digest('hex')}`;
}

/**
 * THE AMOUNT A BILL'S SECOND-PERSON THRESHOLD COMPARES (D237 kr-appr-threshold), in Rappen of the base currency: the
 * payable (the gross LESS a Garantierückbehalt, as `planBillPosting` books it), converted at the plan's rate (the
 * bill's own `fx_rate`, else the rate table of the bill date) with `Math.round`, the bill's mode since D237.
 *
 * ONE expression, and only here (A44 step 1, critic H1, 20.12.2026): the posting chokepoint (`postBillRow`) and the
 * approval engine's preview (`approvals/fingerprint.ts`, through `billApprovalAmount`) both call it, so «Weg zeigen»
 * can never compare another amount than the one that refuses `needs_approval`. A typed amount of the bill kind is
 * converted by the same function. `test/approvals/bill-amount-census.test.mjs` fails if a second computation appears.
 */
export function billApprovalBaseMinor(payableMinor: number, currency: string, base: string, rate: string): number {
  return currency === base ? payableMinor : Math.round(payableMinor * Number(rate));
}

/**
 * The compared amount of one draft bill as the chokepoint would compute it now, or the refusal its posting plan
 * answers (no admissible rate: `needs_fx_rate`; retention off: `needs_account`; ...). A READ: it writes nothing.
 */
export function billApprovalAmount(ctx: WorkspaceContext, bill: VendorBillRow): Result<{ amountBaseMinor: number }> {
  const plan = planBillPosting(ctx, bill);
  if ('ok' in plan) return plan as Result<never>;
  return ok({ amountBaseMinor: billApprovalBaseMinor(plan.figures.payableMinor, bill.currency, plan.base, plan.fx.rate) });
}

/** A draft bill as the payment proposal names it (A18 US-A18.22): no debt in the books yet, and why. */
export interface DraftBillToPay {
  billId: string;
  vendorId: string;
  vendorName: string | null;
  vendorReference: string | null;
  currency: string;
  amountMinor: number;
  dueDate: string | null;
  runRefusal: null;
  notBooked: 'not_approved' | 'approval_rejected' | 'draft';
}

/**
 * What a draft would owe once booked, in its currency and in the book's, and whether the posting would keep it until a
 * second person approves it: the plan the posting would run, so its payable is the amount and the threshold's measure.
 * A draft that cannot post yet (a code or a rate is missing) still owes its sum less the Garantierückbehalt, and no francs
 * are said for it. A Rückbehalt not smaller than the sum is a mistake the posting refuses: then the sum is named whole,
 * never a figure below zero.
 */
export function draftOwedOf(ctx: WorkspaceContext, row: VendorBillRow): { owedMinor: number; baseMinor: number | null; waits: boolean } {
  const plan = planBillPosting(ctx, row);
  if ('ok' in plan) {
    const retained = retentionOf(ctx, row.id);
    return { owedMinor: retained < row.payable_minor ? row.payable_minor - retained : row.payable_minor, baseMinor: null, waits: false };
  }
  const threshold = getSetting<number>(ctx, 'bills.approval_threshold_minor') ?? 0;
  const baseMinor = billApprovalBaseMinor(plan.figures.payableMinor, row.currency, plan.base, plan.fx.rate);
  return { owedMinor: plan.figures.payableMinor, baseMinor, waits: threshold > 0 && reachesThresholdIn(ctx, baseMinor, threshold) };
}

/**
 * Every draft bill with the amount it would owe once booked. `not_approved`: `bills.approval_threshold_minor` keeps it
 * from posting until a second person approves (the chokepoint's own amount and rule); `approval_rejected`: that person
 * sent it back; `draft`: nobody booked it yet. A READ, no ceiling. §H-TENANT: scoped to the workspace.
 */
export function listDraftBillsToPay(ctx: WorkspaceContext, vendorId?: string): DraftBillToPay[] {
  const identity = vendorId === undefined ? null : mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId);
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM vendor_bill WHERE workspace_id = ? AND status = 'draft'${identity === null ? '' : ` AND contact_id IN (${identity.map(() => '?').join(', ')})`} ORDER BY due_date, rowid`,
    )
    .all(ctx.workspaceId, ...(identity ?? [])) as VendorBillRow[];
  return rows.map((row) => {
    const party = resolveContactRef(ctx, row.contact_id);
    const { owedMinor, waits } = draftOwedOf(ctx, row);
    return {
      billId: row.id,
      vendorId: party?.id ?? row.contact_id,
      vendorName: party?.name ?? null,
      vendorReference: row.vendor_reference,
      currency: row.currency,
      amountMinor: owedMinor,
      dueDate: row.due_date,
      runRefusal: null,
      notBooked: (row.rejected_reason ?? null) !== null ? 'approval_rejected' : waits ? 'not_approved' : 'draft',
    };
  });
}

/** The text of a bill's entry; a payment without a bill has no number, so its purpose says what it is. */
function billEntryText(bill: VendorBillRow): string {
  if (bill.without_bill !== 1) return `Kreditorenrechnung ${bill.vendor_reference ?? bill.id}`;
  return `Zahlung ohne Rechnung: ${bill.title ?? bill.id}`;
}

function postBillRow(ctx: WorkspaceContext, bill: VendorBillRow): Result {
  // US-A46.94: a bill made from the paper before the item was taken may carry other figures; it is corrected first.
  const fixed = icFixedRefusalOfBill(ctx, bill.id) ?? icTellBooked(ctx, bill.id);
  if (fixed !== null) return { ...fixed, vendorBillId: bill.id };
  const plan = planBillPosting(ctx, bill);
  if ('ok' in plan) return plan;
  const { entryDate, figures, base, fx } = plan;

  // D237 (kr-appr-threshold, off by default): above `bills.approval_threshold_minor` (base currency) a bill posts
  // only through `approve_vendor_bill` by a person other than its drafter. Checked HERE, the one posting
  // chokepoint, so `record_expense` cannot post around it.
  const threshold = getSetting<number>(ctx, 'bills.approval_threshold_minor') ?? 0;
  if (threshold > 0 && (bill.approved_at ?? null) === null) {
    const baseAmount = billApprovalBaseMinor(figures.payableMinor, bill.currency, base, fx.rate);
    // D284 point 5: «ab» everywhere (`approvals.threshold_rule`, default `from`: this amount and more).
    if (reachesThresholdIn(ctx, baseAmount, threshold)) {
      return err('needs_approval', {
        vendorBillId: bill.id,
        thresholdMinor: threshold,
        amountMinor: baseAmount,
        hint: 'a bill above the threshold is posted by a second person with approve_vendor_bill (record_expense cannot post it); record it as a draft',
      });
    }
  }

  // MINTED, never derived from the bill id. `invoice-post-<documentId>` was computable by anyone
  // holding the document id, and any post-capable caller could occupy the slot first (A11's own
  // note). The bill's `entry_id` remains the link between the two.
  const postingKey = `vendor-bill-post-${bill.id}-${ctx.ids.next('vbk')}`;
  const posted = postEvent(ctx, 'vendor bill posted', {
    date: entryDate,
    source: PURCHASE_SOURCE,
    ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
    description: billEntryText(bill),
    idempotencyKey: postingKey,
    lines: figures.lines,
    ...(statesConversionBasis({ currency: bill.currency, baseCurrency: base })
      ? { currency: bill.currency, fxRate: fx.rate }
      : {}),
  });
  if (!posted.ok) return posted;
  const entryId = posted.entryId;

  const mismatch = verifyEntryIsOurs(ctx, entryId, {
    date: entryDate,
    lines: figures.lines,
  });
  if (mismatch !== null) {
    return err('posting_verification_failed', {
      vendorBillId: bill.id,
      entryId,
      mismatch,
      reason: 'the entry under this posting key is not this bill: refusing to post against it',
    });
  }

  // THE BASE FIGURES ARE READ OFF THE POSTED ENTRY, never recomputed, and the three rules are:
  //
  //   base_gross   = the entry's total base DEBIT, less what the bill's own lines take back on the credit side: a
  //                  discount line, and the transfers of a line split over cost centres, book there too
  //                  (`billBaseGross`). Universal across every A05 kind: an ordinary
  //                  Vorsteuer bill debits net + tax, a Bezugsteuer bill debits net + the deduction
  //                  leg (or net + tax into the cost when it is not deductible), an Einfuhrsteuer
  //                  bill debits the assessed tax, and each of those IS that bill's gross.
  //   base_tax     = the base movement on 1170 + 1171, which is A02's own stated rule ("the CHF
  //                  figure an MWST filing needs is already stored as a value, the base movement on
  //                  2200 / 1170, never recomputed"). It is ZERO under Saldo, and that is the fact
  //                  rather than a gap: MWSTG Art. 37 imputes input tax into the flat rate, so
  //                  nothing was booked to Vorsteuer and `vorsteuerDeductible:false` says why.
  //   base_net     = base_gross - base_tax, so the three are internally consistent by construction
  //                  instead of each being rounded independently against the others.
  //
  // §H-FX converts once per SIDE on the side total and allocates back by largest remainder, so a
  // per-line multiplication is NOT what the ledger holds, and a Kreditoren reconciliation built on one
  // would be a Rappen out on a foreign bill.
  const basePayable = Math.abs(baseMovementOn(ctx, entryId, plan.payableAccountId));
  // Signed: a discount on input VAT alone (an Einfuhrsteuer given back) leaves the bill's VAT below zero.
  const baseTax =
    baseMovementOn(ctx, entryId, accountIdByNumber(ctx, ROLE_ACCOUNT_NUMBER.inputVat)) +
    baseMovementOn(ctx, entryId, accountIdByNumber(ctx, ROLE_ACCOUNT_NUMBER.inputVatInvestment));
  const baseGross = billBaseGross(ctx, entryId, plan.payableAccountId, bill.id);

  // Critic 18.12.2026 F4 sweep (defect repair): the flip must touch exactly the one draft row. Zero rows means the
  // bill was posted or voided under this call, and the entry just written would double the debt: refuse, and the
  // caller's abort rolls the entry back (every caller runs this inside its transaction and throws on a refusal).
  // K6: the post through the one status door (`draft -> posted`), guarded on `draft` exactly as before.
  const flipped = tryMoveStatus(ctx, {
    family: 'vendor_bill',
    id: bill.id,
    from: 'draft',
    to: 'posted',
    set: {
      net_minor: figures.netMinor,
      tax_amount_minor: figures.taxAmountMinor,
      gross_minor: figures.grossMinor,
      payable_minor: figures.payableMinor,
      base_net_minor: baseGross - baseTax,
      base_tax_minor: baseTax,
      base_gross_minor: baseGross,
      base_payable_minor: basePayable,
      fx_rate: statesConversionBasis({ currency: bill.currency, baseCurrency: base }) ? fx.rate : null,
      entry_id: entryId,
      posted_at: ctx.clock.now(),
    },
  }).moved
    ? 1
    : 0;
  if (flipped !== 1) {
    const now = readVendorBillRow(ctx, bill.id);
    return err(now?.status === 'void' ? 'already_void' : 'already_posted', { vendorBillId: bill.id, entryId: now?.entry_id ?? null });
  }

  const supplierPrepaymentId = recordPrepaymentOfBill(ctx, readVendorBillRow(ctx, bill.id) as VendorBillRow, entryDate);

  // N02 US-N02.4 (D63): the bill is posted evidence from this write on, so every Beleg already linked
  // to it gets its OR 958f floor in this same transaction (`src/core/files/postedFloor.ts`).
  deriveStatutoryOnPost(ctx, 'vendor_bill', bill.id);

  ctx.audit.record({
    entityKind: 'vendor_bill',
    entityId: bill.id,
    action: 'post',
    actor: ctx.actor,
    at: ctx.clock.now(),
  });

  // A47: the supplier's open Anzahlungen, named or set off, before the echo reads what is left open.
  const prepayments = setOffOnPosting(ctx, bill.id);

  return ok({
    vendorBillId: bill.id,
    entryId,
    ...prepayments,
    vendorBill: vendorBillEcho(ctx, bill.id),
    ...(supplierPrepaymentId !== null ? { supplierPrepaymentId } : {}),
    // Said out loud, because MWSTG Art. 37 is the difference between reclaiming the Vorsteuer and
    // booking it as a cost, and an operator on Saldo is entitled to see which happened. A bill whose lines carry no
    // input tax at all names that and not the method (P-vsreason).
    vorsteuerDeductible: figures.vorsteuerDeductible,
    ...(figures.vorsteuerDeductible ? {} : { vorsteuerReason: figures.kind === 'none' ? 'no_input_tax' : 'saldo_method' }),
  });
}

/** An account id by its KMU number, or null. §H-TENANT on the lookup. */
function accountIdByNumber(ctx: WorkspaceContext, number: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * A bill's base gross, off its entry: everything booked except what is owed for it (the payable, a Garantierückbehalt, the
 * output VAT of a Bezugsteuer line), debit less credit. Without a discount and without a split it is the entry's total base
 * debit. No line books cost on the first and the last (`checkBillLine`); the retention account counts as owed only where the
 * bill withholds one, because nothing else keeps a cost off it.
 */
function billBaseGross(ctx: WorkspaceContext, entryId: string, payableAccountId: string, billId: string): number {
  const retention = retentionOf(ctx, billId) > 0 ? retentionAccount(ctx) : null;
  const owed = [payableAccountId, accountIdByNumber(ctx, ROLE_ACCOUNT_NUMBER.outputVat), retention !== null && !('ok' in retention) ? retention.id : null];
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(base_debit_minor - base_credit_minor), 0) AS total
         FROM journal_line INDEXED BY journal_line_entry WHERE entry_id = ? AND account_id NOT IN (SELECT value FROM json_each(?))`,
    )
    .get(entryId, JSON.stringify(owed.filter((id) => id !== null))) as { total: number };
  return row.total;
}

/** The net BASE movement on one account within one entry. Zero when the account is absent. */
function baseMovementOn(ctx: WorkspaceContext, entryId: string, accountId: string | null): number {
  if (accountId === null) return 0;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(base_debit_minor - base_credit_minor), 0) AS net
         FROM journal_line INDEXED BY journal_line_entry WHERE entry_id = ? AND account_id = ?`,
    )
    .get(entryId, accountId) as { net: number };
  return row.net;
}

/**
 * Read back what A02 actually wrote and refuse anything that is not the posting we planned.
 *
 * The FULL line set as a multiset, plus the date and the source, and not one aggregate: a summed
 * payable says nothing about the counter-accounts, nothing about credits on the same account, and
 * nothing about the date. An independent critic walked through A11's one-aggregate version of this
 * check three ways, and this is the shape that replaced it.
 */
function verifyEntryIsOurs(
  ctx: WorkspaceContext,
  entryId: string,
  expected: { date: string; lines: readonly VatJournalLine[] },
): Record<string, unknown> | null {
  const entry = ctx.store.db
    .prepare('SELECT id, status, date, source FROM journal_entry WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, entryId) as { id: string; status: string; date: string; source: string } | undefined;
  if (entry === undefined) return { reason: 'entry_absent' };
  if (entry.status !== 'posted') return { reason: 'entry_not_posted', status: entry.status };
  if (entry.source !== PURCHASE_SOURCE) return { reason: 'wrong_source', source: entry.source };
  if (entry.date !== expected.date) return { reason: 'wrong_date', date: entry.date };

  const rows = ctx.store.db
    .prepare(
      `SELECT account_id, debit_minor, credit_minor FROM journal_line INDEXED BY journal_line_entry
        WHERE entry_id = ?`,
    )
    .all(entryId) as { account_id: string; debit_minor: number; credit_minor: number }[];
  const key = (a: string, d: number, c: number) => `${a}|${d}|${c}`;
  const want = new Map<string, number>();
  for (const l of expected.lines) {
    const k = key(l.account, l.debit ?? 0, l.credit ?? 0);
    want.set(k, (want.get(k) ?? 0) + 1);
  }
  for (const r of rows) {
    const k = key(r.account_id, r.debit_minor, r.credit_minor);
    const n = want.get(k);
    if (n === undefined) return { reason: 'unexpected_line', accountId: r.account_id };
    if (n === 1) want.delete(k);
    else want.set(k, n - 1);
  }
  if (want.size > 0) return { reason: 'missing_line', count: want.size };

  const totals = ctx.store.db
    .prepare(
      'SELECT COALESCE(SUM(base_debit_minor),0) AS d, COALESCE(SUM(base_credit_minor),0) AS c FROM journal_line WHERE entry_id = ?',
    )
    .get(entryId) as { d: number; c: number };
  if (totals.d !== totals.c) return { reason: 'unbalanced', debitMinor: totals.d, creditMinor: totals.c };
  return null;
}

// --- recordExpense --------------------------------------------------------------------------------

/**
 * The human one-shot: create and post in ONE transaction (US-A17.1).
 *
 * A thin composition and not a second implementation: it inserts the same draft row
 * `createVendorBill` inserts and calls the same `postBillRow` `postVendorBill` calls. If the post is
 * refused, the whole transaction rolls back and no draft is left behind, which is the difference
 * between a one-shot and two calls a caller has to clean up after.
 *
 * This is the write surface A06 §5 names as A17's VAT-carrying tool, and the entry that retires
 * `record_expense` from `PENDING_TOOLS`.
 */
export function recordExpense(ctx: WorkspaceContext, input: CreateVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['record_expense', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'record_expense');
  if (replayed !== undefined) return replayed;

  const holder = ctx.store.db
    .prepare('SELECT id FROM vendor_bill WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (holder !== undefined) {
    return err('idempotency_key_conflict', {
      idempotencyKey: input.idempotencyKey,
      vendorBillId: holder.id,
      reason: 'this key already created a different bill; a retry must repeat the same input',
    });
  }

  const off = withoutBillGate(ctx, input);
  if (off !== null) return off;
  const fill = fillBillLinesFromItems(ctx, input);
  input = withProjectCostCentre(ctx, fill.input);
  const prepared = prepare(ctx, input);
  if ('ok' in prepared) return withFillWarnings(prepared, fill.warnings);
  const dup = duplicateGate(ctx, prepared.vendor.id, duplicateProbeOf(prepared, input.vendorReference), input.confirmDuplicate === true);
  if ('refused' in dup) return bothQuestions(ctx, dup.refused, prepared, input.vendorReference);

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'record_expense', () => {
      const partner = icGate(ctx, prepared, input.vendorReference, input.confirmDuplicate === true);
      const id = insertDraft(ctx, input, prepared);
      recordIcOverride(ctx, id, partner);
      const bill = readVendorBillRow(ctx, id);
      if (bill === undefined) throw new BillAbort(err('not_found', { vendorBillId: id }));
      const posted = postBillRow(ctx, bill);
      // The throw is the ONLY way to roll a better-sqlite3 transaction back, so a rejection
      // discovered after the draft insert leaves no draft and memoises nothing.
      if (!posted.ok) throw new BillAbort(posted);
      ctx.audit.record({
        entityKind: 'vendor_bill',
        entityId: id,
        action: 'create',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      const lacks = ownFieldsTold(ctx, 'vendor_bill', id);
      const checked = { ...(prepared.figuresCheck !== undefined ? { figuresCheck: prepared.figuresCheck } : {}), ...typoAnswer(ctx, input, prepared), ...lacks };
      const told = duplicatesTold(dup.duplicates, partner);
      const answer = Object.keys(told).length > 0 || Object.keys(checked).length > 0
        ? ok({ ...(posted as Record<string, unknown>), ...checked, ...told })
        : posted;
      return withFillWarnings(answer, fill.warnings);
    }),
  );
}

/**
 * N01 US-N01.3 (D158): what `recordExpense` would refuse, decided WITHOUT writing, for the transport seam
 * to run before it drafts a governed call. The same steps in the same order: the key guard, the replay
 * (a key the verb would replay passes: undefined), the key held by another bill, `prepare` (vendor,
 * expense account, cost centre, project, payable, the tax code's side, the figures), the bill-date rate
 * `postBillRow` resolves, and the posting itself through A02's own pre-write half (`previewPostingLines`:
 * line validation, the VAT gate, the period check). An agent's expense on an archived account or into a
 * locked period is refused here and never queued as a Vorschlag the approval could only fail.
 */
export function prevalidateRecordExpense(ctx: WorkspaceContext, input: CreateVendorBillInput): Result | undefined {
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['record_expense', input.idempotencyKey]);
  if (ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'record_expense') !== undefined) return undefined;
  const holder = ctx.store.db
    .prepare('SELECT id FROM vendor_bill WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (holder !== undefined) {
    return err('idempotency_key_conflict', {
      idempotencyKey: input.idempotencyKey,
      vendorBillId: holder.id,
      reason: 'this key already created a different bill; a retry must repeat the same input',
    });
  }
  const off = withoutBillGate(ctx, input);
  if (off !== null) return off;
  const fill = fillBillLinesFromItems(ctx, input);
  input = withProjectCostCentre(ctx, fill.input);
  const prepared = prepare(ctx, input);
  if ('ok' in prepared) return withFillWarnings(prepared, fill.warnings);
  // The rate `postBillRow` will use: the caller's for a foreign bill (`insertDraft` stores it), else the store's.
  const explicitRate = foreignRate(ctx, prepared.currency, input.fxRate);
  const resolution = resolveFxRate(ctx, { currency: prepared.currency, date: prepared.billDate, ...(explicitRate !== null ? { explicitRate } : {}) });
  if (!resolution.ok) return resolution;
  const foreign = statesConversionBasis({ currency: prepared.currency, baseCurrency: baseCurrencyOf(ctx) });
  const preview = previewPostingLines(ctx, {
    date: prepared.billDate,
    source: PURCHASE_SOURCE,
    ...(input.vendorReference !== undefined ? { ref: input.vendorReference } : {}),
    description: input.withoutBill === true ? `Zahlung ohne Rechnung: ${input.title ?? ''}` : `Kreditorenrechnung ${input.vendorReference ?? 'Entwurf'}`,
    lines: prepared.figures.lines,
    ...(foreign ? { currency: prepared.currency, fxRate: resolution.resolved.rate } : {}),
  });
  return preview.ok ? undefined : preview.error;
}

/** The caller's rate to store on a FOREIGN bill (a base-currency bill converts nothing), else null. */
function foreignRate(ctx: WorkspaceContext, currency: string, fxRate: string | null | undefined): string | null {
  if (typeof fxRate !== 'string' || fxRate.trim() === '') return null;
  return statesConversionBasis({ currency, baseCurrency: baseCurrencyOf(ctx) }) ? fxRate.trim() : null;
}

// --- attachReceipt --------------------------------------------------------------------------------

/**
 * Attach the Buchungsbeleg reference to a bill, draft or posted.
 *
 * A17 stores a POINTER and not a file: the file lifecycle is E00's, and a receipt store A17 invented
 * would be a second one. OR 958f Abs. 1 requires the Belege to be kept for ten years; what this
 * column does is make the bill say WHICH one, so the retention rail has something to hold.
 *
 * It is the one write that touches a posted row, and it moves exactly one column. The DB trigger
 * permits that column and refuses every accounting one, so this cannot become an edit path.
 */
export function attachReceipt(ctx: WorkspaceContext, input: AttachReceiptInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.receiptRef, 'receiptRef') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['attach_receipt', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'attach_receipt');
  if (replayed !== undefined) return replayed;

  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });

  // N01 critic finding 2 (N02 US-N02.4): a receiptRef that names a stored file of this workspace IS the
  // Beleg, so it is linked to the bill in the same transaction as the pointer. On a posted bill the link
  // derives the OR 958f floor at once; on a draft the posting hook attaches it when the bill posts. A ref
  // that names no stored file (a path, an archive number) stays the plain pointer it always was.
  // Security review (re-link hijack): only an unlinked file, or one already on this bill, is linked; a
  // file filed against another record is refused here, before anything is written.
  const receiptFile = ctx.store.db
    .prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.receiptRef) as { id: string } | undefined;
  if (receiptFile !== undefined) {
    const elsewhere = refuseReceiptLink(ctx, receiptFile.id, 'vendor_bill', bill.id);
    if (elsewhere !== undefined) return elsewhere;
  }

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'attach_receipt', () => {
      ctx.store.db
        .prepare('UPDATE vendor_bill SET receipt_ref = ? WHERE workspace_id = ? AND id = ?')
        .run(input.receiptRef, ctx.workspaceId, bill.id);
      // R1: the link goes through the receipt guard (`linkReceiptPointer` -> `linkFile`).
      linkPointedReceipt(ctx, input.receiptRef, bill.id);
      ctx.audit.record({
        entityKind: 'vendor_bill',
        entityId: bill.id,
        action: 'update',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      return ok({ vendorBillId: bill.id, receiptRef: input.receiptRef, vendorBill: vendorBillEcho(ctx, bill.id) });
    }),
  );
}

// --- voidVendorBill -------------------------------------------------------------------------------

/**
 * Correct a bill the only way an append-only ledger permits: post its reversal (§H-AUDIT, OR 957a).
 *
 * A DRAFT has no entry, so voiding one books nothing and simply retires the record. That is the
 * discard path, and it leaves the row saying what happened to it rather than deleting it.
 *
 * A bill with any settlement against it is REFUSED (`already_settled`). Reversing the purchase entry
 * under a payment that cleared it would leave the payment allocated to a bill that no longer exists in
 * the books, and 2000 Kreditoren would carry the difference silently. A14's `reverse_payment` is the
 * first step, and the rejection says so.
 */
export function voidVendorBill(ctx: WorkspaceContext, input: VoidVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['void_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  // Critic 18.12.2026 F4 sweep (defect repair): read, guards and the flip in ONE IMMEDIATE transaction, the flip
  // guarded on the status read, so a draft posted on another connection meanwhile is never voided without its
  // reversal (which left 2000 carrying a debt the open list no longer showed).
  return runGuarded(() => ctx.store.tx(() => {
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'void_vendor_bill');
  if (replayed !== undefined) return replayed;

  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  // K0 re-critic R2-L1: a stated expectation (the rule-drafted void Vorschlag states the status it saw) is judged first,
  // under this transaction's lock. Not stated: not judged.
  const unexpected = expectationRefusal(input, 'vendorBillId', bill.id, { status: bill.status });
  if (unexpected !== null) return unexpected;
  if (bill.status === 'void') {
    return err('already_void', { vendorBillId: bill.id, reversalEntryId: bill.reversal_entry_id });
  }

  const settled = settledOnVendorBill(ctx, bill.id);
  if (settled > 0) {
    return err('already_settled', {
      vendorBillId: bill.id,
      settledMinor: settled,
      hint: markerOf(ctx, bill.id) === undefined
        ? 'reverse the payment first (reverse_payment), then void the bill'
        : 'reverse the payment first (reverse_payment), then void the bill; paid in part and the supplier will not deliver: a credit note for the unpaid part (create_vendor_credit), set off against this bill, then write_off_supplier_prepayment for what was paid',
    });
  }
  // Critic 2511 rc67 S1 (class sweep): a bill in a live run is paid by the file at the bank; voided beside it, the
  // run's settlement is refused and the money the bank sends cannot be recorded.
  const liveRun = liveRunOfBill(ctx, bill.id);
  if (liveRun !== null) {
    return err('in_payment_run', { vendorBillId: bill.id, batchId: liveRun, hint: 'take the bill out of the run (remove_payment_batch_item) or discard the run, then void the bill' });
  }
  // D237 (kr-line-retention): the retention released to 2000 is its own open item; it is voided first.
  const releasedAs = liveRetentionRelease(ctx, bill.id);
  if (releasedAs !== null) {
    return err('retention_released', { vendorBillId: bill.id, releaseBillId: releasedAs, hint: 'void the released retention bill first' });
  }

  // D237 (kr-use-migrated-void, Fehler; decision 21): a migrated bill posted nothing of its own (its debt is
  // part of A04's aggregate 2000 opening line), so flipping it to void left 2000 carrying a debt the open
  // list no longer showed. It is refused and the Ausbuchung against 2000 is named, which books the
  // correction the open list and the ledger then agree on.
  if (bill.status === 'posted' && bill.origin === 'migrated') {
    return err('migrated_needs_writeoff', {
      vendorBillId: bill.id,
      hint: 'a carried-forward bill has no entry to reverse; write it off with write_off_migrated_vendor_bill, which books 2000 against the account you name',
    });
  }

  // A47: a use of the Anzahlung this bill recorded, or a set-off of another one on it, comes first, and its days hold.
  const bookedOn = bill.entry_id === null ? bill.bill_date : billPostingDayOf(ctx, bill);
  const date = input.date ?? (bill.status === 'posted' ? voidDayAfterPrepayment(ctx, bill, bookToday(ctx), bookedOn) : bookToday(ctx));
  const heldBy = bill.status === 'posted' ? voidHeldByPrepayment(ctx, bill, date, bookedOn) : null;
  if (heldBy !== null) return heldBy;

  // K0 fix-rule-cancel: a posted bill's reversal inside a G01 rule firing or its retry follows
  // `automation.cancel_posted` (refused by default, a Vorschlag a person releases under `propose`, run under `allow`).
  // After every guard above, so a void they refuse is refused for that reason; before the memo, so a person's release
  // replays the void fresh. A draft books nothing and is not concerned.
  if (bill.status === 'posted') {
    const judged = judgePostedCancel(
      ctx,
      'void_vendor_bill',
      {
        vendorBillId: bill.id,
        idempotencyKey: input.idempotencyKey,
        ...(input.date !== undefined ? { date: input.date } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      },
      { vendorBillId: bill.id, status: bill.status },
    );
    if (judged !== null) return judged;
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'void_vendor_bill', () => {
      let reversalId: string | null = null;
      if (bill.status === 'posted' && bill.entry_id !== null) {
        const reversed = reverseOwnedEntry(ctx, {
          entryId: bill.entry_id,
          date,
          idempotencyKey: JSON.stringify(['vendor_bill_reversal', bill.id]),
        }, VENDOR_BILL_REVERSAL_OWNER);
        if (!reversed.ok) throw new BillAbort(reversed);
        reversalId = reversed.reversalId;
        // D237 (kr-use-reclass, kr-use-vat-correct): a corrected bill voids to zero only when every correction
        // entry is reversed with its posting, newest first.
        for (const correctionEntryId of correctionEntryIds(ctx, bill.id)) {
          const undone = reverseOwnedEntry(ctx, {
            entryId: correctionEntryId,
            date,
            idempotencyKey: JSON.stringify(['vendor_bill_correction_reversal', bill.id, correctionEntryId]),
          }, VENDOR_BILL_REVERSAL_OWNER);
          if (!undone.ok) throw new BillAbort(undone);
        }
      }
      // K6: the void through the one status door (draft or posted `-> void`), guarded on the status judged.
      const flipped = tryMoveStatus(ctx, { family: 'vendor_bill', id: bill.id, from: bill.status, to: 'void', set: { reversal_entry_id: reversalId, void_reason: input.reason ?? null } }).moved ? 1 : 0;
      if (flipped !== 1) throw new BillAbort(err('already_void', { vendorBillId: bill.id, status: readVendorBillRow(ctx, bill.id)?.status ?? null }));
      const prepayment = reversalId === null ? undefined : prepaymentOfBill(ctx, bill.id);
      if (prepayment !== undefined) {
        moveStatus(ctx, { family: 'supplier_prepayment', id: prepayment.id, from: prepayment.status, to: 'void', set: { reversal_entry_id: reversalId, void_date: date } });
        ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: prepayment.id, action: 'reverse', actor: ctx.actor, at: ctx.clock.now() });
      }
      settleBillMatches(ctx, bill.id); // D236 e16: a voided bill gives back what its match held (the match slice's seam)
      ctx.audit.record({
        entityKind: 'vendor_bill',
        entityId: bill.id,
        action: 'reverse',
        actor: ctx.actor,
        at: ctx.clock.now(),
      });
      return ok({
        vendorBillId: bill.id,
        reversalEntryId: reversalId,
        voidedAt: date,
        vendorBill: vendorBillEcho(ctx, bill.id),
      });
    });
  }));
}

// --- G21: the migrated open-item (Kreditor) writer ----------------------------------------------

export interface CreateMigratedVendorBillInput {
  /** The already-mapped vendor (validated here for the vendor role); written to `contact_id`. */
  vendorId: string;
  /** The SOURCE system's own bill number, stored verbatim as `vendor_reference`. */
  vendorReference: string;
  billDate: string;
  dueDate?: string | null;
  supplyDate?: string | null;
  currency: string;
  netMinor: number;
  taxAmountMinor: number;
  grossMinor: number;
  /** What the migrated bill OWES, and therefore what a payment settles (the AP mirror of an AR open
   *  amount). Its sum against the 2000 opening line is the `ap_control` tie-out. */
  payableMinor: number;
  taxCode?: string | null;
  /** The cost account the row was mapped to (G10). A migrated bill posts NOTHING, so this leg is
   *  never booked; the column is stored because A17's schema requires it and the Kreditoren list
   *  shows it. */
  expenseAccountId: string;
  /** Base-currency figures, resolved by the caller through §H-FX (identity for a base-currency row). */
  baseNetMinor: number;
  baseTaxMinor: number;
  baseGrossMinor: number;
  basePayableMinor: number;
  fxRate?: string | null;
}

/**
 * Write a migrated open Kreditor DIRECTLY at `status='posted'`, `origin='migrated'`, `entry_id` NULL,
 * posting NOTHING (US-G21.2). The AP mirror of `createMigratedDocument`: `postVendorBill` is
 * structurally bypassed, `postEntry` is never called, and the bill's only ledger effect is the
 * aggregate 2000 Kreditoren line A04 already posted. Its `payable_minor` is the debt A14 settles and
 * the figure the `ap_control` tie-out sums against 2000.
 *
 * Runs inside a transaction the CALLER (`importOpenItems`) opened, which owns the idempotency key and
 * the mapping guards; this validates the vendor role and the cost account and does the write.
 */
export function createMigratedVendorBill(ctx: WorkspaceContext, input: CreateMigratedVendorBillInput): Result {
  const vendor = resolveVendor(ctx, input.vendorId);
  if ('ok' in vendor) return vendor;
  const expense = readAccount(ctx, input.expenseAccountId);
  if (expense === undefined || expense.archived === 1) {
    return err('needs_account', { field: 'expenseAccountId', reason: expense === undefined ? 'unknown' : 'archived' });
  }
  for (const [field, value] of [
    ['netMinor', input.netMinor],
    ['taxAmountMinor', input.taxAmountMinor],
    ['grossMinor', input.grossMinor],
    ['payableMinor', input.payableMinor],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      return err('invalid_input', { field, reason: 'integer Rappen, not negative' });
    }
  }
  // D237 (kr-use-migrated-guard, Fehler): a carried-forward bill is checked the way a new one is. Its code is
  // an input-side code (or none), the figures add up, and a bill with tax names its code.
  const day = input.supplyDate ?? input.billDate;
  const migratedCode = input.taxCode ?? null;
  if (input.taxAmountMinor > 0 && (migratedCode === null || migratedCode === 'none' || migratedCode.trim() === '')) {
    return err('needs_tax_code', { field: 'taxCode', vendorReference: input.vendorReference, reason: 'tax_without_code' });
  }
  const migratedSide = guardTaxCodeSide(ctx, migratedCode, day);
  if (migratedSide) return migratedSide;
  if (input.netMinor + input.taxAmountMinor !== input.grossMinor) {
    return err('figures_do_not_add_up', {
      vendorReference: input.vendorReference,
      netMinor: input.netMinor,
      taxAmountMinor: input.taxAmountMinor,
      grossMinor: input.grossMinor,
      reason: 'net plus tax must equal gross',
    });
  }
  if (input.payableMinor > input.grossMinor) {
    return err('figures_do_not_add_up', { vendorReference: input.vendorReference, payableMinor: input.payableMinor, grossMinor: input.grossMinor, reason: 'the open amount cannot exceed the gross' });
  }

  const id = ctx.ids.next('vbill');
  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO vendor_bill
         (id, workspace_id, contact_id, bill_date, due_date, supply_date, vendor_reference, currency,
          amount_is_gross, net_minor, tax_code, tax_amount_minor, gross_minor, payable_minor,
          expense_account_id, cost_center_id, project_id, receipt_ref, status, origin, base_net_minor,
          base_tax_minor, base_gross_minor, base_payable_minor, fx_rate, entry_id, reversal_entry_id,
          void_reason, idempotency_key, created_by, created_at, posted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'posted', 'migrated', ?, ?, ?, ?, ?, NULL, NULL,
               NULL, NULL, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      vendor.id,
      input.billDate,
      input.dueDate ?? null,
      input.supplyDate ?? null,
      input.vendorReference,
      input.currency,
      input.netMinor,
      input.taxCode ?? null,
      input.taxAmountMinor,
      input.grossMinor,
      input.payableMinor,
      expense.id,
      input.baseNetMinor,
      input.baseTaxMinor,
      input.baseGrossMinor,
      input.basePayableMinor,
      input.fxRate ?? null,
      ctx.actor,
      at,
      at,
    );

  ctx.audit.record({
    entityKind: 'vendor_bill',
    entityId: id,
    action: 'create',
    actor: ctx.actor,
    at: ctx.clock.now(),
  });

  return ok({ vendorBillId: id, vendorBill: vendorBillEcho(ctx, id) });
}

// --- D237: edit a draft, correct a reference, hold, write off a migrated bill ---------------------------

export interface UpdateVendorBillDraftInput extends Partial<Omit<CreateVendorBillInput, 'idempotencyKey' | 'receiptRef'>> {
  vendorBillId: string;
  idempotencyKey: string;
  /**
   * Optional compare-and-set (critic round 2, R2-F1): the `approvalFingerprint` of the draft as the caller
   * last showed it. When sent, the draft is changed only if its fingerprint read INSIDE the writing
   * transaction is still that one; otherwise the call refuses `approval_version_mismatch` and stores nothing.
   * The echo of a checked save is then the shown draft plus this edit, and nothing else. Absent, the call
   * behaves as before (D172: agents and older callers keep today's behaviour; the Studio always sends it).
   */
  expectedFingerprint?: string;
}

/**
 * US-D00.14a: on a draft with lines the account, the amount and the code stand on the LINES and the head only repeats
 * them. A head value that differs could not be stored (the lines overwrite it) and was answered `ok`: refused by name.
 * Null when the draft has no lines or the call asks none of them to change.
 */
function headFieldOfLines(ctx: WorkspaceContext, bill: VendorBillRow, input: UpdateVendorBillDraftInput): Result | null {
  const lineCount = storedLines(ctx, bill.id).length;
  if (lineCount === 0) return null;
  const gross = bill.amount_is_gross === 1;
  const stored: Partial<Record<keyof UpdateVendorBillDraftInput, unknown>> = {
    expenseAccountId: bill.expense_account_id,
    amountMinor: gross ? bill.gross_minor : bill.net_minor,
    // Alone it changes how the lines' own amounts are read, which is a true edit; beside an amount it is that amount's.
    ...(input.amountMinor !== undefined ? { amountIsGross: gross } : {}),
    taxCode: bill.tax_code, // the lines' one code, `none` included, else `mixed`
  };
  for (const field of Object.keys(stored) as (keyof typeof stored)[]) {
    const asked = field === 'taxCode' && input.taxCode === null ? 'none' : input[field];
    if (asked !== undefined && asked !== stored[field]) {
      return err('invalid_input', { field, reason: 'bill_has_lines', vendorBillId: bill.id, lineCount, hint: 'this draft has lines, and its account, amount and VAT code are theirs: send lines to change them' });
    }
  }
  return null;
}

/**
 * The stored stated VAT, the head's and each line's, survives an edit that changes neither the amount, its reading, the
 * code, the currency nor the VAT rate of the day it is priced at.
 */
function statedStillHolds(ctx: WorkspaceContext, bill: VendorBillRow, input: UpdateVendorBillDraftInput): boolean {
  const gross = bill.amount_is_gross === 1;
  const same = (asked: unknown, stored: unknown): boolean => asked === undefined || asked === stored;
  const day = bill.supply_date ?? bill.bill_date;
  const newDay = input.supplyDate ?? bill.supply_date ?? input.billDate ?? bill.bill_date;
  const rateOn = (code: string, on: string): unknown => {
    const priced = computeLineTax(ctx, { amountMinor: 10_000, amountIsGross: false, taxCode: code, supplyDate: on });
    return priced.ok ? priced.rateBp : null;
  };
  const codes = [bill.tax_code, ...storedLines(ctx, bill.id).map((l) => l.tax_code)].filter((c): c is string => c !== null && c !== 'none' && c !== 'mixed');
  return (
    codes.every((c) => day === newDay || (rateOn(c, newDay) !== null && rateOn(c, day) === rateOn(c, newDay))) &&
    same(input.amountMinor, gross ? bill.gross_minor : bill.net_minor) &&
    same(input.amountIsGross, gross) &&
    same(input.taxCode, bill.tax_code) &&
    same(input.currency, bill.currency) &&
    input.lines === undefined
  );
}

/**
 * D237 (kr-use-draft-edit): change a DRAFT in place instead of voiding it and capturing it again. Every
 * field `create_vendor_bill` takes (but the receipt, which `attach_receipt` owns) may be given; what is
 * not given keeps its stored value. The merged bill runs through the same `prepare` as a new one (the tax
 * code chokepoint, the side guard, the figures from A06), so a draft can never be edited into a shape a
 * new bill would be refused in. A posted or void bill is refused `not_a_draft`: its correction is a
 * reversal (or, for the reference only, `update_vendor_bill_reference`).
 */
export function updateVendorBillDraft(ctx: WorkspaceContext, input: UpdateVendorBillDraftInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const expected = input.expectedFingerprint;
  if (expected !== undefined && (typeof expected !== 'string' || expected.trim() === '')) {
    return err('invalid_input', { field: 'expectedFingerprint', reason: 'a non-empty fingerprint string, as the bill read answers it' });
  }
  const scopedKey = JSON.stringify(['update_vendor_bill_draft', input.vendorBillId, input.idempotencyKey]);
  // R2-F1: the replay recall, the read, every guard, the fingerprint comparison and the write run in ONE
  // IMMEDIATE transaction, so no other connection (the Studio and `till mcp` share the file) commits between
  // the comparison and the write. A refusal returns before the memo: it stores nothing.
  return runGuarded(() =>
    ctx.store.tx(() => {
      const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'update_vendor_bill_draft');
      if (replayed !== undefined) return replayed;

      const bill = readVendorBillRow(ctx, input.vendorBillId);
      if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
      if (bill.status !== 'draft') {
        return err('not_a_draft', {
          vendorBillId: bill.id,
          status: bill.status,
          hint: 'a posted bill is corrected by a reversal; its number and payment reference by update_vendor_bill_reference',
        });
      }
      if (expected !== undefined) {
        const actual = approvalFingerprintOf(ctx, bill);
        if (actual !== expected) {
          return err('approval_version_mismatch', {
            vendorBillId: bill.id,
            expectedFingerprint: expected,
            actualFingerprint: actual,
            hint: 'the draft changed after it was read; read it again and edit what it says now',
          });
        }
      }
      const billed = (input as { withoutBill?: unknown }).withoutBill;
      if (billed !== undefined && billed !== (bill.without_bill === 1)) return err('invalid_input', { field: 'withoutBill', reason: 'said when the draft was created: void it and create it anew' });
      if (bill.without_bill === 1 && ((input.retentionMinor ?? 0) !== 0 || (input.retentionRateBp ?? 0) !== 0)) {
        return err('invalid_input', { field: 'retentionMinor', reason: 'a retention needs a bill', withoutBill: true });
      }
      const marker = markerOf(ctx, bill.id);
      const figures = (['amountMinor', 'amountIsGross', 'taxCode', 'taxAmountMinor', 'lines'] as const).find((k) => input[k] !== undefined);
      if (marker?.input_vat === 'on_final_bill' && figures !== undefined) {
        return err('invalid_input', {
          field: figures,
          reason: 'its input VAT is claimed on the final bill, so the VAT the paper prints is not on this draft',
          prepaymentInvoice: true,
          hint: 'void the draft (void_vendor_bill) and record the Anzahlungsrechnung again (create_supplier_prepayment_invoice)',
        });
      }
      const headOnly = input.lines === undefined ? headFieldOfLines(ctx, bill, input) : null;
      if (headOnly !== null) return headOnly;
      const keepStated = statedStillHolds(ctx, bill, input);
      const keptLines = linesAsInput(storedLines(ctx, bill.id));
      if (!keepStated) for (const line of keptLines) delete line.taxAmountMinor;
      const pick = <K extends keyof UpdateVendorBillDraftInput>(k: K, stored: unknown): unknown => (input[k] !== undefined ? input[k] : stored ?? undefined);
      let merged: CreateVendorBillInput = {
        vendorId: pick('vendorId', resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id) as string,
        billDate: pick('billDate', bill.bill_date) as string,
        ...(pick('dueDate', bill.due_date) !== undefined ? { dueDate: pick('dueDate', bill.due_date) as string } : {}),
        ...(pick('supplyDate', bill.supply_date) !== undefined ? { supplyDate: pick('supplyDate', bill.supply_date) as string } : {}),
        ...(pick('vendorReference', bill.vendor_reference) !== undefined ? { vendorReference: pick('vendorReference', bill.vendor_reference) as string } : {}),
        currency: pick('currency', bill.currency) as string,
        amountMinor: pick('amountMinor', bill.amount_is_gross === 1 ? bill.gross_minor : bill.net_minor) as number,
        amountIsGross: pick('amountIsGross', bill.amount_is_gross === 1) as boolean,
        taxCode: (input.taxCode !== undefined ? input.taxCode : bill.tax_code) ?? null,
        expenseAccountId: pick('expenseAccountId', bill.expense_account_id) as string,
        ...(pick('costCenterId', bill.cost_center_id) !== undefined ? { costCenterId: pick('costCenterId', bill.cost_center_id) as string } : {}),
        ...(pick('projectId', bill.project_id) !== undefined ? { projectId: pick('projectId', bill.project_id) as string } : {}),
        ...(pick('fxRate', bill.fx_rate) !== undefined ? { fxRate: pick('fxRate', bill.fx_rate) as string } : {}),
        ...(pick('paymentReferenceKind', bill.payment_reference_kind) !== undefined ? { paymentReferenceKind: pick('paymentReferenceKind', bill.payment_reference_kind) as string } : {}),
        ...(pick('paymentReference', bill.payment_reference) !== undefined ? { paymentReference: pick('paymentReference', bill.payment_reference) as string } : {}),
        ...(pick('paymentMessage', bill.payment_message) !== undefined ? { paymentMessage: pick('paymentMessage', bill.payment_message) as string } : {}),
        // R2-F1 (found writing the test): the Eingangsdatum was not merged, so EVERY edit that did not name it
        // (the drawer's own save included) wrote NULL and moved the posting date back to the bill date under
        // `bills.vat_period_date = received_date`, and an edit that named it was dropped. What is not given keeps its value.
        ...(pick('receivedDate', bill.received_date) !== undefined ? { receivedDate: pick('receivedDate', bill.received_date) as string } : {}),
        ...(pick('title', bill.title) !== undefined ? { title: pick('title', bill.title) as string } : {}),
        ...(pick('note', bill.note) !== undefined ? { note: pick('note', bill.note) as string } : {}),
        ...(pick('ownerActor', bill.owner_actor) !== undefined ? { ownerActor: pick('ownerActor', bill.owner_actor) as string } : {}),
        ...(input.confirmDuplicate !== undefined ? { confirmDuplicate: input.confirmDuplicate } : {}),
        // D340 point 3: a stated VAT belongs to the figures it was typed beside; new ones start from the computed tax.
        ...(input.taxAmountMinor !== undefined ? { taxAmountMinor: input.taxAmountMinor } : keepStated ? { taxAmountMinor: bill.tax_stated_minor ?? null } : {}),
        // A45: new lines replace the draft's; without them a draft with lines keeps its own.
        ...(input.lines !== undefined ? { lines: input.lines } : keptLines.length > 0 ? { lines: keptLines } : {}),
        ...(input.printedTotals !== undefined ? { printedTotals: input.printedTotals } : {}),
        ...(bill.without_bill === 1 ? { withoutBill: true } : {}),
        idempotencyKey: input.idempotencyKey,
      };
      // US-D00.14a: only lines the edit names can be open; the draft's stored lines carry both values.
      const fill = fillBillLinesFromItems(ctx, merged);
      const prepared = prepare(ctx, (merged = withProjectCostCentre(ctx, fill.input)));
      if ('ok' in prepared) return withFillWarnings(prepared, fill.warnings);
      const dup = duplicateGate(ctx, prepared.vendor.id, duplicateProbeOf(prepared, merged.vendorReference), merged.confirmDuplicate === true, bill.id);
      if ('refused' in dup) return bothQuestions(ctx, dup.refused, prepared, merged.vendorReference, { exceptBillId: bill.id });

      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'update_vendor_bill_draft', () => {
        // An edit that leaves supplier, number, currency and sum alone asks nothing again: it was answered when the bill was made.
        const same = prepared.vendor.id === supplierOf(ctx, bill) && (merged.vendorReference ?? null) === bill.vendor_reference && prepared.currency === bill.currency && prepared.figures.grossMinor === bill.gross_minor;
        const partner = icGate(ctx, prepared, merged.vendorReference, same || merged.confirmDuplicate === true, { exceptBillId: bill.id });
        if (!same) recordIcOverride(ctx, bill.id, partner);
        const changed = ctx.store.db
          .prepare(
            `UPDATE vendor_bill
                SET contact_id = ?, bill_date = ?, due_date = ?, supply_date = ?, vendor_reference = ?, currency = ?,
                    amount_is_gross = ?, net_minor = ?, tax_code = ?, tax_amount_minor = ?, gross_minor = ?, payable_minor = ?,
                    expense_account_id = ?, cost_center_id = ?, project_id = ?, fx_rate = ?
              WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
          )
          .run(
            prepared.vendor.id,
            prepared.billDate,
            prepared.dueDate,
            prepared.supplyDate,
            merged.vendorReference ?? null,
            prepared.currency,
            prepared.amountIsGross ? 1 : 0,
            prepared.figures.netMinor,
            prepared.taxCode,
            prepared.figures.taxAmountMinor,
            prepared.figures.grossMinor,
            prepared.figures.payableMinor,
            prepared.expense.id,
            merged.costCenterId ?? null,
            merged.projectId ?? null,
            foreignRate(ctx, prepared.currency, merged.fxRate),
            ctx.workspaceId,
            bill.id,
          ).changes;
        if (changed !== 1) {
          const now = readVendorBillRow(ctx, bill.id);
          throw new BillAbort(err('not_a_draft', { vendorBillId: bill.id, status: now?.status ?? null }));
        }
        const extras = writeBillExtras(ctx, bill.id, merged);
        if (extras !== null) throw new BillAbort(extras);
        if (prepared.priced !== undefined) writeLines(ctx, bill.id, prepared.priced);
        const retention = writeRetention(ctx, bill.id, input as CreateVendorBillInput);
        if (retention !== null) throw new BillAbort(retention);
        // US-A46.94: a bill of a partner's invoice keeps the sender's figures; one corrected to them is told to the partner.
        const fixed = icFixedRefusalOfBill(ctx, bill.id) ?? icTellBooked(ctx, bill.id);
        if (fixed !== null) throw new BillAbort(fixed);
        if (marker !== undefined) {
          const unfit = markedBillChanged(ctx, marker, retentionOf(ctx, bill.id));
          if (unfit !== null) throw new BillAbort(unfit);
        }
        ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
        return ok({
          vendorBillId: bill.id,
          vendorBill: vendorBillEcho(ctx, bill.id),
          ...duplicatesTold(dup.duplicates, partner),
          ...typoAnswer(ctx, merged, prepared),
          ...(prepared.figuresCheck !== undefined ? { figuresCheck: prepared.figuresCheck } : {}),
          ...(fill.warnings.length > 0 ? { warnings: fill.warnings } : {}),
        });
      });
    }),
  );
}

export interface UpdateVendorBillReferenceInput {
  vendorBillId: string;
  vendorReference?: string | null;
  paymentReferenceKind?: string | null;
  paymentReference?: string | null;
  paymentMessage?: string | null;
  reason?: string;
  idempotencyKey: string;
}

/**
 * D237 (kr-use-ref-edit): correct the invoice number or the payment reference of a draft OR a posted bill
 * without voiding it. Neither is an accounting column (the posted-bill trigger does not freeze them): the
 * number is how the bill is found and the reference is what a run sends. The entry keeps the number it was
 * posted with; the bill's audit records the change. A bill in a live run is refused `in_payment_run`: the
 * run carries the old reference, so take the bill out of the run first. A void bill is refused.
 */
export function updateVendorBillReference(ctx: WorkspaceContext, input: UpdateVendorBillReferenceInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (input.vendorReference !== undefined && input.vendorReference !== null && (typeof input.vendorReference !== 'string' || input.vendorReference.length > 200)) {
    return err('invalid_input', { field: 'vendorReference' });
  }
  const scopedKey = JSON.stringify(['update_vendor_bill_reference', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'update_vendor_bill_reference');
  if (replayed !== undefined) return replayed;
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  const run = liveRunOfBill(ctx, bill.id);
  if (run !== null) {
    return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'take the bill out of the run (remove_payment_batch_item) or discard the run, then correct the reference' });
  }
  const touchesRef = input.paymentReferenceKind !== undefined || input.paymentReference !== undefined || input.paymentMessage !== undefined;
  const ref = validatePaymentReference(
    input.paymentReferenceKind !== undefined ? input.paymentReferenceKind : bill.payment_reference_kind ?? null,
    input.paymentReference !== undefined ? input.paymentReference : bill.payment_reference ?? null,
    input.paymentMessage !== undefined ? input.paymentMessage : bill.payment_message ?? null,
  );
  if ('ok' in ref) return ref;
  const vendorReference = input.vendorReference !== undefined ? (input.vendorReference === null || input.vendorReference.trim() === '' ? null : input.vendorReference.trim()) : bill.vendor_reference;
  const duplicates = vendorReference !== bill.vendor_reference && getSetting<string>(ctx, 'bills.duplicate_check') !== 'off'
    ? possibleDuplicates(ctx, supplierOf(ctx, bill), { vendorReference }, bill.id)
    : [];
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'update_vendor_bill_reference', () => {
    ctx.store.db
      .prepare('UPDATE vendor_bill SET vendor_reference = ?, payment_reference_kind = ?, payment_reference = ?, payment_message = ? WHERE workspace_id = ? AND id = ?')
      .run(vendorReference, touchesRef ? ref.kind : bill.payment_reference_kind ?? null, touchesRef ? ref.reference : bill.payment_reference ?? null, touchesRef ? ref.message : bill.payment_message ?? null, ctx.workspaceId, bill.id);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'update_reference', actor: ctx.actor, at: ctx.clock.now() });
    return ok({
      vendorBillId: bill.id,
      before: { vendorReference: bill.vendor_reference, paymentReferenceKind: bill.payment_reference_kind ?? null, paymentReference: bill.payment_reference ?? null },
      vendorBill: vendorBillEcho(ctx, bill.id),
      ...duplicateAnswer(duplicates),
    });
  });
}

export interface SetVendorBillHoldInput {
  vendorBillId: string;
  /** true holds, false releases. `reason` is needed where `bills.hold_reason` is `typed`. */
  hold: boolean;
  reason?: string;
  idempotencyKey: string;
}

/**
 * D237 (kr-pay-hold-bill): a Zahlungssperre, with its reason where one is given or asked for (`bills.hold_reason`). A held bill stays out of every payment run
 * (`create_payment_batch` refuses it `bill_on_hold`, `list_payable` shows it held) until released. A bill
 * already in a live run is refused `in_payment_run`: take it out of the run first. Draft or posted.
 */
export function setVendorBillHold(ctx: WorkspaceContext, input: SetVendorBillHoldInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (typeof input.hold !== 'boolean') return err('invalid_input', { field: 'hold' });
  const scopedKey = JSON.stringify(['set_vendor_bill_hold', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'set_vendor_bill_hold');
  if (replayed !== undefined) return replayed;
  const unsaid = saysNoReason(input.reason);
  if (input.hold && unsaid && holdReasonAsked(ctx)) {
    return err('needs_reason', { field: 'reason', setting: 'bills.hold_reason', hint: 'a hold names its reason, so whoever releases it knows why it was set' });
  }
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  if (input.hold) {
    const run = liveRunOfBill(ctx, bill.id);
    if (run !== null) return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'take the bill out of the run first' });
  }
  // D342 (buy-proof): missing papers hold the bill by themselves; letting this one through names why where the company asks.
  // ONE LIFT TAKES ONE HOLD: a hold somebody set goes first and alone. The papers hold the bill on, and are let through by a
  // press of their own, because the waiver is a row for good and nobody was asked about it here.
  const papersHold = !input.hold && papersOwedFor(ctx, bill).holds;
  const ownHold = (bill.hold_reason ?? '') !== '';
  const waives = papersHold && !ownHold;
  if (waives && unsaid && holdReasonAsked(ctx)) {
    return err('needs_reason', { field: 'reason', because: 'vendor_papers', setting: 'bills.hold_reason', hint: 'the supplier owes papers: say why this bill is paid without them' });
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'set_vendor_bill_hold', () => {
    const at = ctx.clock.now();
    // Held already and nothing new to say: the hold that stands keeps its reason, its day and its person.
    if (input.hold && unsaid && (bill.hold_reason ?? '') !== '') return ok({ vendorBillId: bill.id, held: true, vendorBill: vendorBillEcho(ctx, bill.id) });
    if (waives) waivePapersForBill(ctx, bill.id, unsaid ? '' : (input.reason as string).trim());
    ctx.store.db
      .prepare('UPDATE vendor_bill SET hold_reason = ?, held_by = ?, held_at = ? WHERE workspace_id = ? AND id = ?')
      .run(input.hold ? (unsaid ? HOLD_WITHOUT_REASON : (input.reason as string).trim()) : null, input.hold ? ctx.actor : null, input.hold ? at : null, ctx.workspaceId, bill.id);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: input.hold ? 'hold' : 'release', actor: ctx.actor, at });
    return ok({ vendorBillId: bill.id, held: input.hold || (papersHold && ownHold), vendorBill: vendorBillEcho(ctx, bill.id) });
  });
}

export interface WriteOffMigratedVendorBillInput {
  vendorBillId: string;
  /** The account the correction books against 2000 (for a bill carried forward in error: the opening balance account). */
  offsetAccountId: string;
  reason: string;
  date?: string;
  idempotencyKey: string;
}

/**
 * D237 (kr-use-migrated-void, Fehler; decision 21): the Ausbuchung of a carried-forward bill. It books its
 * open amount Dr 2000 Kreditoren / Cr the account the person names, at the date given (default today),
 * and voids the bill with that entry as its `reversal_entry_id`. So the open list and account 2000 move
 * together: before the date the bill is open and 2000 holds its debt, from the date neither does.
 * Refused for a native bill (its correction is `void_vendor_bill`), for a bill with nothing open, and
 * for an offset account that is the payable or a VAT account. The reason is required (OR 957a).
 */
export function writeOffMigratedVendorBill(ctx: WorkspaceContext, input: WriteOffMigratedVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.offsetAccountId, 'offsetAccountId') ??
    requireString(input.reason, 'reason') ??
    optionalDate(input.date, 'date') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['write_off_migrated_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  // Critic 18.12.2026 F4 sweep (defect repair): read, guards and the flip in ONE IMMEDIATE transaction, the flip
  // guarded on the status read, so two write-offs on two connections never book the open amount twice.
  return runGuarded(() => ctx.store.tx(() => {
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'write_off_migrated_vendor_bill');
  if (replayed !== undefined) return replayed;

  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.origin !== 'migrated') return err('not_migrated', { vendorBillId: bill.id, hint: 'a bill booked in TILL is voided with void_vendor_bill' });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  // Critic 2511 rc67 S1 (class sweep): the open amount a live run pays is not written off beside it.
  const liveRun = liveRunOfBill(ctx, bill.id);
  if (liveRun !== null) {
    return err('in_payment_run', { vendorBillId: bill.id, batchId: liveRun, hint: 'take the bill out of the run (remove_payment_batch_item) or discard the run, then write it off' });
  }
  const offset = readAccount(ctx, input.offsetAccountId);
  if (offset === undefined || offset.archived === 1) return err('needs_account', { field: 'offsetAccountId', reason: offset === undefined ? 'unknown' : 'archived' });
  if (offset.number === PAYABLE_ACCOUNT || offset.number === ROLE_ACCOUNT_NUMBER.inputVat || offset.number === ROLE_ACCOUNT_NUMBER.inputVatInvestment) {
    return err('needs_account', { field: 'offsetAccountId', reason: 'reserved_account', accountNumber: offset.number });
  }
  const payable = resolvePayableAccount(ctx);
  if ('ok' in payable) return payable;
  const paid = settledOnVendorBill(ctx, bill.id);
  // What 2000 still holds for it, to the Rappen, or the write-off leaves the rounding of its part payments behind.
  const openBase = openBaseOf(ctx, bill, paid);
  if (openBase <= 0) return err('nothing_open', { vendorBillId: bill.id, hint: 'the bill is settled; nothing is left to write off' });
  const date = input.date ?? bookToday(ctx);

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'write_off_migrated_vendor_bill', () => {
      const posted = postEvent(ctx, 'migrated vendor bill written off', {
        date,
        source: PURCHASE_SOURCE,
        ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
        description: `Ausbuchung übernommene Kreditorenrechnung ${bill.vendor_reference ?? bill.id}: ${input.reason.trim()}`,
        idempotencyKey: `vendor-bill-writeoff-${bill.id}-${ctx.ids.next('vbk')}`,
        lines: [
          { account: payable.id, debit: openBase },
          { account: offset.id, credit: openBase },
        ],
      });
      if (!posted.ok) throw new BillAbort(posted);
      // K6: the write-off's void through the one status door (`posted -> void`), guarded on the status judged.
      const flipped = tryMoveStatus(ctx, { family: 'vendor_bill', id: bill.id, from: bill.status, to: 'void', set: { reversal_entry_id: posted.entryId, void_reason: input.reason.trim(), written_off_minor: bill.payable_minor - paid } }).moved ? 1 : 0;
      if (flipped !== 1) throw new BillAbort(err('already_void', { vendorBillId: bill.id }));
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'write_off', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorBillId: bill.id, entryId: posted.entryId, writtenOffBaseMinor: openBase, vendorBill: vendorBillEcho(ctx, bill.id) });
    });
  }));
}

// --- D237 (kr-appr-threshold, kr-appr-reject): the second person ---------------------------------------------

export interface ApproveVendorBillInput {
  vendorBillId: string;
  idempotencyKey: string;
  /**
   * Optional: the `approvalFingerprint` of the bill as the approver saw it (`get_vendor_bill`, the list, a
   * draft's echo). When sent, the bill posts only if its fingerprint read INSIDE the posting transaction is
   * the same; otherwise the call refuses `approval_version_mismatch` and books nothing. Absent, the call
   * behaves as before (D278: no new refusal for an existing caller).
   */
  expectedFingerprint?: string;
}

/**
 * A person other than the drafter approves a draft bill, and the approval POSTS it (the one chokepoint,
 * `postBillRow`). A governed seat never approves (`person_only`); the drafter is refused `approval_by_drafter`.
 * Below the threshold it simply posts, as `post_vendor_bill` would.
 *
 * THE RACE IT CLOSES (paper critic 18.12.2026, defect repair). The Studio and `till mcp` write the same
 * SQLite file. The bill used to be read and checked BEFORE the transaction and posted from whatever the row
 * said at commit, so a second writer between the two could change the amount under an approval, or post the
 * bill itself first. Now the replay recall, the read, every guard and the fingerprint comparison run inside
 * the ONE IMMEDIATE transaction that writes; the approval UPDATE carries the status guard and must touch
 * exactly one row, or the whole write rolls back as `not_a_draft`.
 */
export function approveVendorBill(ctx: WorkspaceContext, input: ApproveVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const expected = input.expectedFingerprint;
  if (expected !== undefined && (typeof expected !== 'string' || expected.trim() === '')) {
    return err('invalid_input', { field: 'expectedFingerprint', reason: 'a non-empty fingerprint string, as the bill read answers it' });
  }
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'a person approves a bill; an agent drafts it' });
  const scopedKey = JSON.stringify(['approve_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  return runGuarded(() =>
    ctx.store.tx(() => {
      // Inside the IMMEDIATE transaction: no other connection writes between this read and the post.
      const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'approve_vendor_bill');
      if (replayed !== undefined) return replayed;
      const bill = readVendorBillRow(ctx, input.vendorBillId);
      if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
      if (bill.status !== 'draft') return err('not_a_draft', { vendorBillId: bill.id, status: bill.status });
      if (samePerson(ctx.store, ctx.workspaceId, bill.created_by, ctx.actor)) return err('approval_by_drafter', { vendorBillId: bill.id, hint: 'another person approves this bill' });
      if (expected !== undefined) {
        const actual = approvalFingerprintOf(ctx, bill);
        if (actual !== expected) {
          return err('approval_version_mismatch', {
            vendorBillId: bill.id,
            expectedFingerprint: expected,
            actualFingerprint: actual,
            hint: 'the bill changed after it was read; read it again and approve what it says now',
          });
        }
      }
      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'approve_vendor_bill', () => {
        const at = ctx.clock.now();
        const changed = ctx.store.db
          .prepare("UPDATE vendor_bill SET approved_by = ?, approved_at = ?, rejected_reason = NULL WHERE workspace_id = ? AND id = ? AND status = 'draft'")
          .run(ctx.actor, at, ctx.workspaceId, bill.id).changes;
        if (changed !== 1) {
          const now = readVendorBillRow(ctx, bill.id);
          throw new BillAbort(err('not_a_draft', { vendorBillId: bill.id, status: now?.status ?? null }));
        }
        ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'approve', actor: ctx.actor, at });
        const posted = postBillRow(ctx, readVendorBillRow(ctx, bill.id) as VendorBillRow);
        if (!posted.ok) throw new BillAbort(posted);
        return posted;
      });
    }),
  );
}

export interface RejectVendorBillInput {
  vendorBillId: string;
  reason: string;
  idempotencyKey: string;
}

/** A person sends a draft back with a required reason; it stays a draft, the reason shows on it. */
export function rejectVendorBill(ctx: WorkspaceContext, input: RejectVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.reason, 'reason') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (input.reason.trim() === '') return err('invalid_input', { field: 'reason' });
  const scopedKey = JSON.stringify(['reject_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  // Critic round 2, L1: the read, the status guard and the write share ONE IMMEDIATE transaction, and the
  // UPDATE must touch exactly one draft row; a bill another writer approved and posted meanwhile is refused
  // `not_a_draft` and leaves no memo and no `reject` audit row behind.
  return runGuarded(() =>
    ctx.store.tx(() => {
      const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'reject_vendor_bill');
      if (replayed !== undefined) return replayed;
      const bill = readVendorBillRow(ctx, input.vendorBillId);
      if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
      if (bill.status !== 'draft') return err('not_a_draft', { vendorBillId: bill.id, status: bill.status });
      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'reject_vendor_bill', () => {
        const at = ctx.clock.now();
        const changed = ctx.store.db
          .prepare("UPDATE vendor_bill SET rejected_reason = ?, rejected_by = ?, rejected_at = ? WHERE workspace_id = ? AND id = ? AND status = 'draft'")
          .run(input.reason.trim(), ctx.actor, at, ctx.workspaceId, bill.id).changes;
        if (changed !== 1) {
          const now = readVendorBillRow(ctx, bill.id);
          throw new BillAbort(err('not_a_draft', { vendorBillId: bill.id, status: now?.status ?? null }));
        }
        ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'reject', actor: ctx.actor, at });
        return ok({ vendorBillId: bill.id, rejectedReason: input.reason.trim(), vendorBill: vendorBillEcho(ctx, bill.id) });
      });
    }),
  );
}

export { PURCHASE_SOURCE };
export type { VendorBillStatus };
