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

import { writeRetention, retentionOf, retentionAccount, liveRetentionRelease } from './billRetention.js';
import { priceLines, storedLines, linesAsInput, writeLines } from './vendorBillLines.js';
import type { VendorBillLineInput, PricedLine, LinesFigures } from './vendorBillLines.js';
import { isGovernedSeat, samePerson } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalId, optionalText } from '../ledger/inputGuards.js';
import { postEntry, previewPostingLines, statesConversionBasis } from '../ledger/postEntry.js';
import { reverseOwnedEntry, VENDOR_BILL_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { buildVatLines, computeLineTax, paidHoldsTax } from '../vat/applyVat.js';
import type { VatJournalLine } from '../vat/applyVat.js';
import { resolveTax } from '../vat/resolveTax.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { parseRate } from '../fx/rateMath.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { readProject } from '../projects/index.js';
import { isVendorBillTaxKind, VENDOR_BILL_TAX_KINDS } from './enums.js';
import type { VendorBillStatus } from './enums.js';
import { readVendorBillRow, vendorBillEcho, settledOnVendorBill } from './reads.js';
import { correctionEntryIds } from './billCorrections.js';
import type { VendorBillRow } from './reads.js';
import { dueDateFor } from '../setup/paymentTerms.js';
import { deriveStatutoryOnPost } from '../files/postedFloor.js';
import { linkReceiptPointer, refuseReceiptLink } from '../files/files.js';
// D236 Einkauf (match slice, ek-match-draft): the one seam into the three-way match, called at post and void.
import { settleBillMatches } from '../procurement/threeWayMatch.js';
import { followItemCostOnBillPost } from './itemCostFollow.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { refuseVatOutsideDuty } from '../vat/outsideDuty.js';
import { getSetting } from '../settings/settings.js';
import { isValidQrrReference, isValidScorReference } from '../payments/reference.js';
import { isAllZeroQrrReference } from '../sales/qrbill.js';
import { bookToday } from '../time/day.js';

/** 2000 Kreditoren, from A14's one role map. A17 states no account number of its own. */
const PAYABLE_ACCOUNT = ROLE_ACCOUNT_NUMBER.payable;

/** The account TYPES a purchase may be booked to: a cost, or a capitalised asset (15xx). */
const EXPENSE_ACCOUNT_TYPES: ReadonlySet<string> = new Set(['expense', 'asset']);

/**
 * Accounts a supplier bill may never name as its cost side (A17-C3).
 *
 * Two sources, and the choice of NUMBERS over a type rule is stated because it was asked: the chart
 * carries no sub-classification below `asset`/`liability`/`expense`/`income`/`equity`, so no type
 * predicate can admit 1500 Maschinen (a legitimate capitalised purchase) while refusing 1020
 * Bankkonto, and both are `asset`. The numbers are the only vocabulary the seed provides.
 *
 *  1. EVERY number in A14's role map, not four hand-picked members of it. These are the accounts
 *     some engine books as a CONSEQUENCE (settlement, Skonto, write-off, FX, VAT), so a bill's cost
 *     side landing on one folds a purchase into a figure another module derives. 1170/1171 are
 *     `asset` rows and pass the type check above, which is why this list exists at all; the same
 *     sentence is true of 1100 Debitoren, whose corruption breaks A16's OP-Liste reconciliation
 *     (measured by the critic), and of the correction accounts 3800/4900/3805/3806/4906.
 *  2. The liquidity and claims block: 1000 Kassenbestand and 1020 Bankkonto (money accounts: a bill
 *     debiting one invents cash no movement produced, which is exactly what A20/A21 reconcile
 *     against a camt statement), 1109 Wertberichtigung Forderungen (the receivable's contra) and
 *     1176 Guthaben Verrechnungssteuer (a tax claim only its own withholding flow may build).
 *
 * DELIBERATELY NOT RESERVED: 1200 Vorräte, 1300 aktive Rechnungsabgrenzung, 1060 Wertpapiere and
 * the 15xx Anlagevermögen. A stock purchase, a prepaid expense and a capitalised asset are exactly
 * what a supplier bill legitimately books to; over-blocking those would refuse real accounting to
 * protect nothing, since no shipped module derives an invariant from them.
 *
 * The Studio's picker mirrors this set (`app/src/surfaces/Bills/model.ts`), and
 * `test/purchase/studio-bills-fixture.test.mjs` holds the two lists identical.
 */
export const RESERVED_EXPENSE_ACCOUNTS: ReadonlySet<string> = new Set([
  ...Object.values(ROLE_ACCOUNT_NUMBER),
  '1000',
  '1020',
  '1109',
  '1176',
]);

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
  idempotencyKey: string;
}

export interface PostVendorBillInput {
  vendorBillId: string;
  idempotencyKey: string;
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
}

/** Abort a write transaction with a structured cause, so nothing is memoised on a rejection. */
class BillAbort {
  constructor(public readonly result: Result) {}
}

function runGuarded(body: () => Result): Result {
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

/** D237 (kr-dup-bill): the live bills of this supplier that already carry this invoice number. */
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

/**
 * D237 (kr-dup-bill): `bills.duplicate_check`. `warn` answers the earlier bills beside the result, `refuse`
 * refuses until the caller confirms (`confirmDuplicate`), `off` checks nothing.
 */
function duplicateGate(ctx: WorkspaceContext, vendorId: string, input: CreateVendorBillInput): { refused: Result } | { duplicates: string[] } {
  const mode = getSetting<string>(ctx, 'bills.duplicate_check');
  if (mode === 'off') return { duplicates: [] };
  const duplicates = billsWithSameNumber(ctx, vendorId, input.vendorReference);
  if (duplicates.length > 0 && mode === 'refuse' && input.confirmDuplicate !== true) {
    return {
      refused: err('possible_duplicate', {
        vendorReference: input.vendorReference,
        duplicateOf: duplicates,
        hint: 'this supplier already sent a bill with this number; pass confirmDuplicate:true if it is a different bill',
      }),
    };
  }
  return { duplicates };
}

/** D237: the payment reference, message and head fields of a draft, written right after its insert. */
function writeBillExtras(ctx: WorkspaceContext, id: string, input: CreateVendorBillInput): Result | null {
  const ref = validatePaymentReference(input.paymentReferenceKind, input.paymentReference, input.paymentMessage);
  if ('ok' in ref) return ref;
  ctx.store.db
    .prepare(
      `UPDATE vendor_bill SET payment_reference_kind = ?, payment_reference = ?, payment_message = ?,
              title = ?, note = ?, owner_actor = ?, received_date = ? WHERE workspace_id = ? AND id = ?`,
    )
    .run(ref.kind, ref.reference, ref.message, input.title ?? null, input.note ?? null, input.ownerActor ?? null, input.receivedDate ?? null, ctx.workspaceId, id);
  return null;
}

/** D237 (kr-ch-uid-check): a Swiss UID (CHE plus nine digits) and its mod-11 check digit, offline (A07's rule). */
const UID_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4] as const;
export function swissUidValid(raw: string): boolean {
  const compact = raw.toUpperCase().replace(/\s*(MWST|TVA|IVA|HR)\s*$/, '').replace(/[^A-Z0-9]/g, '');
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
    receipt: bill.receipt_ref !== null || (ctx.store.db.prepare("SELECT 1 AS p FROM stored_file WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? LIMIT 1").get(ctx.workspaceId, bill.id) !== undefined),
    vendor_reference: bill.vendor_reference !== null && bill.vendor_reference.trim() !== '',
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
  },
): BillFigures | Result {
  // D237: "keine MWST" is stored on the bill as the deliberate `none` (so a later post sees the choice was
  // made), and priced as no code, so the legs and their trace are exactly what a bill without one booked.
  if (input.taxCode === 'none') input = { ...input, taxCode: null };
  // Bezugsteuer: the supplier charged no Swiss VAT, so what the paper asks for is the base, owed in full, and the tax comes on top.
  if (input.amountIsGross && !paidHoldsTax(ctx, input.taxCode)) input = { ...input, amountIsGross: false };
  const computed = computeLineTax(ctx, {
    amountMinor: input.amountMinor,
    amountIsGross: input.amountIsGross,
    taxCode: input.taxCode,
    supplyDate: input.supplyDate,
  });
  if (!computed.ok) return computed;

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
    kind: 'input',
    formLine: null,
    rateBp: 0,
  };
}

function prepare(ctx: WorkspaceContext, input: CreateVendorBillInput): PreparedBill | Result {
  // A45: a bill with lines takes its head account and amount from them; the head-only checks below still run.
  if (input.lines !== undefined) {
    if (!Array.isArray(input.lines) || input.lines.length === 0) return err('invalid_input', { field: 'lines', reason: 'one to a hundred lines' });
    const first = input.lines[0] as VendorBillLineInput | undefined;
    input = { ...input, expenseAccountId: typeof first?.accountId === 'string' ? first.accountId : '', amountMinor: 1, taxCode: typeof first?.taxCode === 'string' ? first.taxCode : null };
  }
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
  if (!EXPENSE_ACCOUNT_TYPES.has(expense.type)) {
    // A purchase is a cost or a capitalised asset. Debiting revenue or equity with a supplier bill
    // balances and reports nonsense, and the operator cannot see it in the totals.
    return err('needs_account', {
      field: 'expenseAccountId',
      reason: 'not_an_expense_or_asset_account',
      accountNumber: expense.number,
      accountType: expense.type,
    });
  }
  if (RESERVED_EXPENSE_ACCOUNTS.has(expense.number)) {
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
  const taxCode = input.taxCode ?? null;
  const missingCode = refuseMissingTaxCode(ctx, taxCode, supplyDate);
  if (missingCode) return missingCode;
  const sideErr = guardTaxCodeSide(ctx, taxCode, supplyDate);
  if (sideErr) return sideErr;

  const base = baseCurrencyOf(ctx);
  const currency = input.currency ?? base;
  if (typeof currency !== 'string') return err('invalid_input', { field: 'currency' });

  const amountIsGross = input.amountIsGross ?? true;
  const figures = figuresFor(ctx, {
    amountMinor: input.amountMinor,
    amountIsGross,
    taxCode,
    supplyDate,
    expenseAccountId: expense.id,
    payableAccountId: payable.id,
    ...(input.costCenterId !== undefined ? { costCenterId: input.costCenterId } : {}),
  });
  if ('ok' in figures) return figures;

  if (input.lines !== undefined) {
    const lf = linesFigures(ctx, input.lines, amountIsGross, supplyDate, payable.id);
    if ('ok' in lf) return lf;
    const headAccount = readAccount(ctx, lf.headAccountId) as AccountRow;
    return {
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
    };
  }

  return {
    vendor,
    expense,
    payable,
    billDate,
    dueDate: input.dueDate ?? defaultDueDate(ctx, vendor.id, billDate),
    supplyDate,
    currency,
    // Stored as it is priced: under Bezugsteuer the amount of the paper is the base (`figuresFor`).
    amountIsGross: amountIsGross && paidHoldsTax(ctx, taxCode),
    taxCode,
    figures,
  };
}

// --- createVendorBill -----------------------------------------------------------------------------

/**
 * Write a DRAFT bill. No posting, no ledger effect, nothing in a period lock's way.
 *
 * This is the agent's entry point (P8): an agent drafts and a human posts, so the two-step pair is
 * what keeps an unattended caller draft-first by default. `recordExpense` is the human one-shot.
 */
export function createVendorBill(ctx: WorkspaceContext, input: CreateVendorBillInput): Result {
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

  const prepared = prepare(ctx, input);
  if ('ok' in prepared) return prepared;
  const dup = duplicateGate(ctx, prepared.vendor.id, input);
  if ('refused' in dup) return dup.refused;

  // `runGuarded`: a receipt refusal (R1) thrown from `insertDraft` rolls the bill back, never memoised.
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_vendor_bill', () => {
      const id = insertDraft(ctx, input, prepared);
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
        ...(dup.duplicates.length > 0 ? { possibleDuplicateOf: dup.duplicates } : {}),
      });
    }),
  );
}

function insertDraft(ctx: WorkspaceContext, input: CreateVendorBillInput, prepared: PreparedBill): string {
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

  const scopedKey = JSON.stringify(['post_vendor_bill', input.vendorBillId, input.idempotencyKey]);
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

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'post_vendor_bill', () => {
      const posted = postBillRow(ctx, bill);
      if (!posted.ok) throw new BillAbort(posted);
      settleBillMatches(ctx, bill.id); // D236 e16: a draft's preview match consumes now (the match slice's seam)
      followItemCostOnBillPost(ctx, bill.id); // D236 ek-use-item-cost on_bill (the W3PO slice's seam; a no-op unless set)
      return posted;
    }),
  );
}

/**
 * The shared post: used by `postVendorBill` and, unchanged, by `recordExpense`.
 *
 * ONE implementation, which is what makes the spec's §8 claim ("`recordExpense` produces an identical
 * posting to a separate create + post pair") a property of the code rather than a promise about it.
 */
function postBillRow(ctx: WorkspaceContext, bill: VendorBillRow): Result {
  const payable = resolvePayableAccount(ctx);
  if ('ok' in payable) return payable;
  // D237 (kr-head-required, off by default): the members a bill must carry before it posts.
  const missing = missingRequired(ctx, bill);
  if (missing !== null) return err('missing_required_field', { vendorBillId: bill.id, field: missing, hint: 'bills.required_on_post asks for it before the bill posts' });
  // D237 (kr-head-received-date, off by default): under received_date the Eingangsdatum dates the posting, and with it
  // the Vorsteuer period; the rate still follows the supply date and the FX rate the bill date.
  const entryDate = getSetting<string>(ctx, 'bills.vat_period_date') === 'received_date' && (bill.received_date ?? null) !== null ? (bill.received_date as string) : bill.bill_date;

  const supplyDate = bill.supply_date ?? bill.bill_date;
  // A45: a bill with lines is priced from its stored lines, each through the checks a head-only bill passes.
  const stored = storedLines(ctx, bill.id);
  // No bill deducts VAT for a supply of a day on which the company bears none (MWSTG Art. 28 Abs. 1): refused before anything is written.
  const undue = refuseVatOutsideDuty(ctx, stored.length > 0 ? stored.map((l, i) => ({ position: i + 1, taxCode: l.tax_code, day: supplyDate })) : [{ position: 1, taxCode: bill.tax_code, day: supplyDate }], { vendorBillId: bill.id, field: 'taxCode' }, 'purchase');
  if (undue !== null) return undue;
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

  // D237 (kr-appr-threshold, off by default): above `bills.approval_threshold_minor` (base currency) a bill posts
  // only through `approve_vendor_bill` by a person other than its drafter. Checked HERE, the one posting
  // chokepoint, so `record_expense` cannot post around it.
  const threshold = getSetting<number>(ctx, 'bills.approval_threshold_minor') ?? 0;
  if (threshold > 0 && (bill.approved_at ?? null) === null) {
    const baseAmount = bill.currency === base ? figures.payableMinor : Math.round(figures.payableMinor * Number(fx.rate));
    if (baseAmount > threshold) {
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
  const posted = postEntry(ctx, {
    date: entryDate,
    source: PURCHASE_SOURCE,
    ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
    description: `Kreditorenrechnung ${bill.vendor_reference ?? bill.id}`,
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
  //   base_gross   = the entry's total base DEBIT. Universal across every A05 kind: an ordinary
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
  const basePayable = Math.abs(baseMovementOn(ctx, entryId, payable.id));
  const baseTax = Math.abs(
    baseMovementOn(ctx, entryId, accountIdByNumber(ctx, ROLE_ACCOUNT_NUMBER.inputVat)) +
      baseMovementOn(ctx, entryId, accountIdByNumber(ctx, ROLE_ACCOUNT_NUMBER.inputVatInvestment)),
  );
  const baseGross = totalBaseDebit(ctx, entryId);

  // A draft from before 1.0.0-beta.11.3 may still read a Bezugsteuer amount as gross: the figures just booked have it as the base.
  if (bill.amount_is_gross === 1 && stored.length === 0 && !paidHoldsTax(ctx, bill.tax_code)) {
    ctx.store.db.prepare("UPDATE vendor_bill SET amount_is_gross = 0 WHERE workspace_id = ? AND id = ? AND status = 'draft'").run(ctx.workspaceId, bill.id);
  }
  ctx.store.db
    .prepare(
      `UPDATE vendor_bill
          SET status = 'posted', net_minor = ?, tax_amount_minor = ?, gross_minor = ?, payable_minor = ?,
              base_net_minor = ?, base_tax_minor = ?, base_gross_minor = ?, base_payable_minor = ?,
              fx_rate = ?, entry_id = ?, posted_at = ?
        WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
    )
    .run(
      figures.netMinor,
      figures.taxAmountMinor,
      figures.grossMinor,
      figures.payableMinor,
      baseGross - baseTax,
      baseTax,
      baseGross,
      basePayable,
      statesConversionBasis({ currency: bill.currency, baseCurrency: base }) ? fx.rate : null,
      entryId,
      ctx.clock.now(),
      ctx.workspaceId,
      bill.id,
    );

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

  return ok({
    vendorBillId: bill.id,
    entryId,
    vendorBill: vendorBillEcho(ctx, bill.id),
    // Said out loud, because MWSTG Art. 37 is the difference between reclaiming the Vorsteuer and
    // booking it as a cost, and an operator on Saldo is entitled to see which happened.
    vorsteuerDeductible: figures.vorsteuerDeductible,
    ...(figures.vorsteuerDeductible ? {} : { vorsteuerReason: 'saldo_method' }),
  });
}

/** An account id by its KMU number, or null. §H-TENANT on the lookup. */
function accountIdByNumber(ctx: WorkspaceContext, number: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The entry's total base debit, which for a vendor-bill entry is that bill's base gross. */
function totalBaseDebit(ctx: WorkspaceContext, entryId: string): number {
  const row = ctx.store.db
    .prepare(
      'SELECT COALESCE(SUM(base_debit_minor), 0) AS total FROM journal_line INDEXED BY journal_line_entry WHERE entry_id = ?',
    )
    .get(entryId) as { total: number };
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

  const prepared = prepare(ctx, input);
  if ('ok' in prepared) return prepared;
  const dup = duplicateGate(ctx, prepared.vendor.id, input);
  if ('refused' in dup) return dup.refused;

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'record_expense', () => {
      const id = insertDraft(ctx, input, prepared);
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
      return dup.duplicates.length > 0 ? ok({ ...(posted as Record<string, unknown>), possibleDuplicateOf: dup.duplicates }) : posted;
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
  const prepared = prepare(ctx, input);
  if ('ok' in prepared) return prepared;
  const taxed = prepared.priced === undefined ? [prepared.taxCode] : prepared.priced.map((l) => l.taxCode);
  const undue = refuseVatOutsideDuty(ctx, taxed.map((taxCode, i) => ({ position: i + 1, taxCode: taxCode ?? null, day: prepared.supplyDate })), { field: 'taxCode' }, 'purchase');
  if (undue !== null) return undue;
  // The rate `postBillRow` will use: the caller's for a foreign bill (`insertDraft` stores it), else the store's.
  const explicitRate = foreignRate(ctx, prepared.currency, input.fxRate);
  const resolution = resolveFxRate(ctx, { currency: prepared.currency, date: prepared.billDate, ...(explicitRate !== null ? { explicitRate } : {}) });
  if (!resolution.ok) return resolution;
  const foreign = statesConversionBasis({ currency: prepared.currency, baseCurrency: baseCurrencyOf(ctx) });
  const preview = previewPostingLines(ctx, {
    date: prepared.billDate,
    source: PURCHASE_SOURCE,
    ...(input.vendorReference !== undefined ? { ref: input.vendorReference } : {}),
    description: `Kreditorenrechnung ${input.vendorReference ?? 'Entwurf'}`,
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
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'void_vendor_bill');
  if (replayed !== undefined) return replayed;

  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status === 'void') {
    return err('already_void', { vendorBillId: bill.id, reversalEntryId: bill.reversal_entry_id });
  }

  const settled = settledOnVendorBill(ctx, bill.id);
  if (settled > 0) {
    return err('already_settled', {
      vendorBillId: bill.id,
      settledMinor: settled,
      hint: 'reverse the payment first (reverse_payment), then void the bill',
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

  const date = input.date ?? bookToday(ctx);

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'void_vendor_bill', () => {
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
      ctx.store.db
        .prepare(
          "UPDATE vendor_bill SET status = 'void', reversal_entry_id = ?, void_reason = ? WHERE workspace_id = ? AND id = ?",
        )
        .run(reversalId, input.reason ?? null, ctx.workspaceId, bill.id);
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
    }),
  );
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
  const scopedKey = JSON.stringify(['update_vendor_bill_draft', input.vendorBillId, input.idempotencyKey]);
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
  const pick = <K extends keyof UpdateVendorBillDraftInput>(k: K, stored: unknown): unknown => (input[k] !== undefined ? input[k] : stored ?? undefined);
  // From Bezugsteuer to a code whose tax is in the price: the sum of the paper stays what is owed, so it is a gross amount again.
  const leavesBezugsteuer = storedLines(ctx, bill.id).length === 0 && input.amountMinor === undefined && typeof input.taxCode === 'string' && !paidHoldsTax(ctx, bill.tax_code) && paidHoldsTax(ctx, input.taxCode);
  const merged: CreateVendorBillInput = {
    vendorId: pick('vendorId', resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id) as string,
    billDate: pick('billDate', bill.bill_date) as string,
    ...(pick('dueDate', bill.due_date) !== undefined ? { dueDate: pick('dueDate', bill.due_date) as string } : {}),
    ...(pick('supplyDate', bill.supply_date) !== undefined ? { supplyDate: pick('supplyDate', bill.supply_date) as string } : {}),
    ...(pick('vendorReference', bill.vendor_reference) !== undefined ? { vendorReference: pick('vendorReference', bill.vendor_reference) as string } : {}),
    currency: pick('currency', bill.currency) as string,
    amountMinor: pick('amountMinor', bill.amount_is_gross === 1 ? bill.gross_minor : bill.net_minor) as number,
    amountIsGross: pick('amountIsGross', bill.amount_is_gross === 1 || leavesBezugsteuer) as boolean,
    taxCode: (input.taxCode !== undefined ? input.taxCode : bill.tax_code) ?? null,
    expenseAccountId: pick('expenseAccountId', bill.expense_account_id) as string,
    ...(pick('costCenterId', bill.cost_center_id) !== undefined ? { costCenterId: pick('costCenterId', bill.cost_center_id) as string } : {}),
    ...(pick('projectId', bill.project_id) !== undefined ? { projectId: pick('projectId', bill.project_id) as string } : {}),
    ...(pick('fxRate', bill.fx_rate) !== undefined ? { fxRate: pick('fxRate', bill.fx_rate) as string } : {}),
    ...(pick('paymentReferenceKind', bill.payment_reference_kind) !== undefined ? { paymentReferenceKind: pick('paymentReferenceKind', bill.payment_reference_kind) as string } : {}),
    ...(pick('paymentReference', bill.payment_reference) !== undefined ? { paymentReference: pick('paymentReference', bill.payment_reference) as string } : {}),
    ...(pick('paymentMessage', bill.payment_message) !== undefined ? { paymentMessage: pick('paymentMessage', bill.payment_message) as string } : {}),
    ...(pick('title', bill.title) !== undefined ? { title: pick('title', bill.title) as string } : {}),
    ...(pick('note', bill.note) !== undefined ? { note: pick('note', bill.note) as string } : {}),
    ...(pick('ownerActor', bill.owner_actor) !== undefined ? { ownerActor: pick('ownerActor', bill.owner_actor) as string } : {}),
    ...(input.confirmDuplicate !== undefined ? { confirmDuplicate: input.confirmDuplicate } : {}),
    // A45: new lines replace the draft's; without them a draft with lines keeps its own.
    ...(input.lines !== undefined ? { lines: input.lines } : storedLines(ctx, bill.id).length > 0 ? { lines: linesAsInput(storedLines(ctx, bill.id)) } : {}),
    idempotencyKey: input.idempotencyKey,
  };
  const prepared = prepare(ctx, merged);
  if ('ok' in prepared) return prepared;
  const duplicates = getSetting<string>(ctx, 'bills.duplicate_check') === 'off' ? [] : billsWithSameNumber(ctx, prepared.vendor.id, merged.vendorReference, bill.id);
  if (duplicates.length > 0 && getSetting<string>(ctx, 'bills.duplicate_check') === 'refuse' && merged.confirmDuplicate !== true) {
    return err('possible_duplicate', { vendorBillId: bill.id, vendorReference: merged.vendorReference, duplicateOf: duplicates });
  }

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'update_vendor_bill_draft', () => {
      ctx.store.db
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
        );
      const extras = writeBillExtras(ctx, bill.id, merged);
      if (extras !== null) throw new BillAbort(extras);
      if (prepared.priced !== undefined) writeLines(ctx, bill.id, prepared.priced);
      const retention = writeRetention(ctx, bill.id, input as CreateVendorBillInput);
      if (retention !== null) throw new BillAbort(retention);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'update', actor: ctx.actor, at: ctx.clock.now() });
      return ok({
        vendorBillId: bill.id,
        vendorBill: vendorBillEcho(ctx, bill.id),
        ...(duplicates.length > 0 ? { possibleDuplicateOf: duplicates } : {}),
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

/** The live (draft or generated) run that holds this bill, read here so A17 needs no import from A18. */
function liveRunOfBill(ctx: WorkspaceContext, vendorBillId: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT pb.id FROM payment_batch_item pbi
         JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated') LIMIT 1`,
    )
    .get(ctx.workspaceId, vendorBillId) as { id: string } | undefined;
  return row?.id ?? null;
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
    ? billsWithSameNumber(ctx, resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id, vendorReference, bill.id)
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
      ...(duplicates.length > 0 ? { possibleDuplicateOf: duplicates } : {}),
    });
  });
}

export interface SetVendorBillHoldInput {
  vendorBillId: string;
  /** true holds (needs `reason`), false releases. */
  hold: boolean;
  reason?: string;
  idempotencyKey: string;
}

/**
 * D237 (kr-pay-hold-bill): a Zahlungssperre with its reason. A held bill stays out of every payment run
 * (`create_payment_batch` refuses it `bill_on_hold`, `list_payable` shows it held) until released. A bill
 * already in a live run is refused `in_payment_run`: take it out of the run first. Draft or posted.
 */
export function setVendorBillHold(ctx: WorkspaceContext, input: SetVendorBillHoldInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (typeof input.hold !== 'boolean') return err('invalid_input', { field: 'hold' });
  if (input.hold && (typeof input.reason !== 'string' || input.reason.trim().length === 0)) {
    return err('needs_reason', { field: 'reason', hint: 'a hold names its reason, so whoever releases it knows why it was set' });
  }
  const scopedKey = JSON.stringify(['set_vendor_bill_hold', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'set_vendor_bill_hold');
  if (replayed !== undefined) return replayed;
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  if (input.hold) {
    const run = liveRunOfBill(ctx, bill.id);
    if (run !== null) return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'take the bill out of the run first' });
  }
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'set_vendor_bill_hold', () => {
    const at = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE vendor_bill SET hold_reason = ?, held_by = ?, held_at = ? WHERE workspace_id = ? AND id = ?')
      .run(input.hold ? (input.reason as string).trim() : null, input.hold ? ctx.actor : null, input.hold ? at : null, ctx.workspaceId, bill.id);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: input.hold ? 'hold' : 'release', actor: ctx.actor, at });
    return ok({ vendorBillId: bill.id, held: input.hold, vendorBill: vendorBillEcho(ctx, bill.id) });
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
  const basePayable = bill.base_payable_minor ?? bill.payable_minor;
  const openBase = bill.payable_minor === 0 ? 0 : basePayable - Math.round((basePayable * paid) / bill.payable_minor);
  if (openBase <= 0) return err('nothing_open', { vendorBillId: bill.id, hint: 'the bill is settled; nothing is left to write off' });
  const date = input.date ?? bookToday(ctx);

  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'write_off_migrated_vendor_bill', () => {
      const posted = postEntry(ctx, {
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
      ctx.store.db
        .prepare("UPDATE vendor_bill SET status = 'void', reversal_entry_id = ?, void_reason = ? WHERE workspace_id = ? AND id = ?")
        .run(posted.entryId, input.reason.trim(), ctx.workspaceId, bill.id);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'write_off', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ vendorBillId: bill.id, entryId: posted.entryId, writtenOffBaseMinor: openBase, vendorBill: vendorBillEcho(ctx, bill.id) });
    }),
  );
}

// --- D237 (kr-appr-threshold, kr-appr-reject): the second person ---------------------------------------------

export interface ApproveVendorBillInput {
  vendorBillId: string;
  idempotencyKey: string;
}

/**
 * A person other than the drafter approves a draft bill, and the approval POSTS it (the one chokepoint,
 * `postBillRow`). A governed seat never approves (`person_only`); the drafter is refused `approval_by_drafter`.
 * Below the threshold it simply posts, as `post_vendor_bill` would.
 */
export function approveVendorBill(ctx: WorkspaceContext, input: ApproveVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'a person approves a bill; an agent drafts it' });
  const scopedKey = JSON.stringify(['approve_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'approve_vendor_bill');
  if (replayed !== undefined) return replayed;
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status !== 'draft') return err('not_a_draft', { vendorBillId: bill.id, status: bill.status });
  if (samePerson(ctx.store, ctx.workspaceId, bill.created_by, ctx.actor)) return err('approval_by_drafter', { vendorBillId: bill.id, hint: 'another person approves this bill' });
  return runGuarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'approve_vendor_bill', () => {
      const at = ctx.clock.now();
      ctx.store.db
        .prepare("UPDATE vendor_bill SET approved_by = ?, approved_at = ?, rejected_reason = NULL WHERE workspace_id = ? AND id = ? AND status = 'draft'")
        .run(ctx.actor, at, ctx.workspaceId, bill.id);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'approve', actor: ctx.actor, at });
      const posted = postBillRow(ctx, readVendorBillRow(ctx, bill.id) as VendorBillRow);
      if (!posted.ok) throw new BillAbort(posted);
      return posted;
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
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'reject_vendor_bill');
  if (replayed !== undefined) return replayed;
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status !== 'draft') return err('not_a_draft', { vendorBillId: bill.id, status: bill.status });
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'reject_vendor_bill', () => {
    const at = ctx.clock.now();
    ctx.store.db
      .prepare("UPDATE vendor_bill SET rejected_reason = ?, rejected_by = ?, rejected_at = ? WHERE workspace_id = ? AND id = ? AND status = 'draft'")
      .run(input.reason.trim(), ctx.actor, at, ctx.workspaceId, bill.id);
    ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'reject', actor: ctx.actor, at });
    return ok({ vendorBillId: bill.id, rejectedReason: input.reason.trim(), vendorBill: vendorBillEcho(ctx, bill.id) });
  });
}

export { PURCHASE_SOURCE };
export type { VendorBillStatus };
