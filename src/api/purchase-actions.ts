/**
 * A17's seven verbs, defined here and spread into `ACTIONS` as ONE line (the `fxActions` /
 * `itemActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * FIVE WRITES AND TWO READS. Every write carries `idempotencyKey`, because every one of them MINTS or
 * MOVES something: a bill, a posting, a receipt reference, a reversal. None of them belongs in the
 * conformance gate's key-exemption list, which is reserved for absolute state-setting writes where a
 * replay re-asserts the same state.
 *
 * THERE IS NO PAY VERB HERE, and its absence is the design. A bill is settled by A14's
 * `record_payment` / `allocate_payment` with `vendorBillId` on the allocation, exactly as an invoice
 * is settled with `documentId`. A `mark_vendor_bill_paid` would be a second settlement path to keep in
 * sync with A14's, and A17 §6b fixes that it does not exist.
 *
 * As with `fx-actions.ts` and `item-actions.ts`, the helpers arrive as a parameter rather than an
 * import, so the module graph stays acyclic: `registry.ts` imports this file and this file must not
 * import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  createVendorBill,
  recordExpense,
  prevalidateRecordExpense,
  postVendorBill,
  attachReceipt,
  voidVendorBill,
  listVendorBills,
  getVendorBill,
  updateVendorBillDraft,
  updateVendorBillReference,
  setVendorBillHold,
  writeOffMigratedVendorBill,
  approveVendorBill,
  releaseBillRetention,
  rejectVendorBill,
  reclassifyVendorBill,
  vendorBillReclassVat,
  correctVendorBillVat,
  getVendorBillHistory,
  setVendorBillParts,
  listVendorBillParts,
  payableSelection,
  setVendorPaper,
  dropVendorPaper,
  listVendorPapers,
  correctVendorBill,
  changeVendorBillDueDate,
  createVendorCredit,
  postVendorCredit,
  applyVendorCredit,
  releaseVendorCreditApplication,
  refundVendorCredit,
  voidVendorCredit,
  listVendorCredits,
  getVendorCredit,
  createSupplierPrepayment,
  createSupplierPrepaymentInvoice,
  applySupplierPrepayment,
  releaseSupplierPrepaymentApplication,
  refundSupplierPrepayment,
  writeOffSupplierPrepayment,
  releaseSupplierPrepaymentUse,
  voidSupplierPrepayment,
  listSupplierPrepayments,
  importVendorBills,
  linkBillLine,
  createBillSeries,
  pauseBillSeries,
  runDueBillSeries,
  resolveBillSeriesMissed,
  listBillSeries,
  vendorAging,
  vendorSpend,
  vendorStatement,
  vendorVorsteuer,
  exportVendorBills,
  suggestVendorBillCoding,
} from '../core/purchase/index.js';
import { fieldAnswerForReader } from '../core/customization/fields.js';
import { withAttach } from '../core/files/index.js';
import { attachable } from './chat-belege-actions.js';
import type { ActionKind } from './actionKind.js';
// N01 US-N01.1: the expense account takes an id or its number, resolved at the registry input boundary.
import { ACCOUNT_REF } from './input-boundary.js';
import { ATTACH, UNIT_QUANTITY } from './nested-schemas.js';
import { CUSTOM_FIELDS, creatingWithOwnFields, ownFieldsRefusal } from './own-fields.js';

export interface PurchaseActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** D158 / N01 US-N01.3: attach the verb's pure pre-draft validation (`ActionDef.prevalidate`). */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The fields the two capture verbs share, so the one-shot and the draft cannot drift apart. */
function captureFields(h: PurchaseActionHelpers): Record<string, unknown> {
  const { STR, INT, BOOL } = h;
  return {
    vendorId: STR,
    billDate: STR,
    dueDate: STR,
    supplyDate: STR,
    vendorReference: STR,
    currency: STR,
    amountMinor: INT,
    amountIsGross: BOOL,
    taxCode: STR,
    expenseAccountId: ACCOUNT_REF,
    costCenterId: STR,
    projectId: STR,
    receiptRef: STR,
    fxRate: STR,
    // D237: the QR-bill's payment reference and message, the head fields, the duplicate confirmation.
    paymentReferenceKind: STR,
    paymentReference: STR,
    paymentMessage: STR,
    title: STR,
    note: STR,
    ownerActor: STR,
    confirmDuplicate: BOOL,
    // D237 (kr-head-received-date): the Eingangsdatum.
    receivedDate: STR,
    // D237 (kr-line-retention): a Garantierückbehalt in minor units or basis points of the gross (0 clears).
    retentionMinor: INT,
    retentionRateBp: INT,
    // A45 (D237): the bill's lines; present, they replace amountMinor, taxCode and expenseAccountId.
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: STR, amountMinor: INT, ...UNIT_QUANTITY, unitPriceMinor: INT, taxCode: STR, taxAmountMinor: { type: ['integer', 'null'] }, accountId: STR, costCenterId: STR, projectId: STR, itemId: STR, kind: STR,
          splits: { type: 'array', items: { type: 'object', properties: { costCenterId: STR, projectId: STR, percent: { type: 'number' }, amountMinor: INT } } },
        },
      },
    },
    // D340 point 3 (bills-vat): the VAT as printed, a few Rappen off the computed one (null: computed again).
    taxAmountMinor: { type: ['integer', 'null'] },
    // The printed-figures check: the paper's own net, VAT and total, read separately (`printedFigures.ts`).
    printedTotals: { type: 'object', properties: { netMinor: INT, vatMinor: INT, grossMinor: INT, roundingMinor: INT } },
    // D342 point 6 (bills-nobill): a tax, a deposit, a private draw: something to pay that no supplier billed.
    withoutBill: BOOL,
    idempotencyKey: STR,
    // N02 (D183): the receipts to link to the vendor bill in the same transaction.
    attach: ATTACH,
    // N02 R1: a PERSON books a receipt that already evidences a live booking (an agent: human_only).
    bookAgain: BOOL,
    overrideReason: STR,
  };
}

/** N02: the vendor bill an A17 act created, for the attach seam. */
function billOf(r: Result): string | null {
  return r.ok && typeof r.vendorBillId === 'string' ? r.vendorBillId : null;
}

// A45 (D237): amountMinor and expenseAccountId are required unless `lines` carries them (the engine refuses either
// missing without lines, naming the field).
const CAPTURE_REQUIRED = ['vendorId', 'billDate', 'idempotencyKey'];

/** The A17 verbs, in append order. */
export function purchaseActions(h: PurchaseActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, BOOL, INT } = h;
  // D341 (bills-credit): one line per account and VAT code of a supplier credit.
  const CREDIT_LINES = { type: 'array', items: { type: 'object', properties: { billLine: INT, kind: STR, text: STR, amountMinor: INT, taxCode: STR, accountId: STR, costCenterId: STR, taxAmountMinor: INT } } };
  // A47: only an Anzahlungsrechnung with several VAT codes has lines; each books on the prepayment account.
  const PREPAYMENT_LINES = { type: 'array', items: { type: 'object', properties: { amountMinor: INT, taxCode: STR, taxAmountMinor: INT, text: STR }, required: ['amountMinor', 'taxCode'] } };
  const capture = captureFields(h);
  // Whether a supplier billed it is said once, when the row is created.
  const { withoutBill: _saidOnce, ...editable } = capture;

  return [
    attachable(ctxAction(
      'create_vendor_bill',
      'write:correctable:internal',
      'Erfasse eine Kreditorenrechnung als Entwurf (a draft vendor bill: no posting, no ledger effect). amountMinor is integer Rappen and is the GROSS on the paper bill unless amountIsGross is false; taxCode is an input-side code (VST-M, VST-I, BEZUG, IMPORT) or absent for a vendor that charges no MWST. projectId tags the purchase to a B00 project for the B03 Projekterfolg (a reporting dimension like costCenterId: it prices nothing and appears on no journal leg). This is the agent path (P8): draft first, then post_vendor_bill as a separate, deliberate step. When you read the bill off a document, pass printedTotals {netMinor, vatMinor, grossMinor} exactly as printed, each read on its own (and roundingMinor, -2 to 2, only when the paper prints a cash rounding line): TILL holds net + VAT = total and the paper against the bill it computes, and refuses figures_disagree (naming each failed check and its delta) before anything is written, so a misread digit never reaches a payment; under bills.vat_change_max_rappen (default 0) taxAmountMinor takes over a printed VAT that is a few Rappen off, on the bill or on a line; the result says figuresCheck passed (an exact check held), coarse (only the VAT or net within tolerance, a Rappen could still be wrong) or not_checkable. An earlier bill of this supplier that may be the same one is named in possibleDuplicates with its reasons (same_number, similar_number, same_amount_and_day; bills.duplicate_check): read it before you post, and tell the person. Under the setting bills.typo_check = warn (default off) the answer also carries unusualValues when a date or the exchange rate looks mistyped (a future or very old bill date, a due date before the bill, a rate far from the one on file), each with what it was held against: read the paper again and correct the draft; nothing was changed or refused. A bill read off paper with lines goes in with amountIsGross true and the GROSS amount of each line when the paper prints a gross total: TILL rounds the VAT once per line (A06 P2), so net lines can owe a Rappen or two more or less than the total on the paper, which the check refuses. A line that names an itemId and leaves accountId or taxCode open takes the item\'s expense account and input VAT code (setting items.purchase_line.fill; what you state always wins; a foreign supplier\'s goods take none and services BEZUG once the item has a code); an item value that cannot be used is never booked in silence: the line is refused as without it and warnings names item_expense_account_skipped or item_tax_code_skipped with the reason. attach: [{fileId} | {sourcePath}] links each receipt to the bill in the same transaction (sourcePath: a PDF or image under files.source_roots, local TILL only; a receipt that already evidences a live booking refuses receipt_already_booked naming the holders unless a person passes bookAgain (D204: overrideReason optional), files.duplicate_beleg; an agent call is proposed instead); with attach the call is governed by the stricter of its own dial and files_link\'s.',
      ctxSchema({ ...capture, customFields: CUSTOM_FIELDS }, CAPTURE_REQUIRED),
      (ctx, input, deps) => creatingWithOwnFields(ctx, 'vendor_bill', 'create_vendor_bill', input, () => withAttach(ctx, deps.localFiles, 'create_vendor_bill', input, () => createVendorBill(ctx, as(input)), billOf)),
    ), 'create_vendor_bill'),
    // N01 US-N01.3 (D158): a governed seat's expense is screened like a direct call BEFORE it is drafted
    // (`prevalidateRecordExpense`: the capture checks, the rate, and the posting through A02's preview), so
    // an expense the verb would refuse is refused at once and never queued as a Vorschlag.
    attachable(withPrevalidate(ctxAction(
      'record_expense',
      'write:correctable:books',
      'Capture AND post a supplier bill or expense in one step (the human default): the same input as create_vendor_bill, composed with post_vendor_bill in ONE transaction, so a refused posting leaves no draft behind. withoutBill:true (while creditor_payments.without_bill is on) owes something no supplier billed, a tax, a deposit or a private draw: title says what it is, expenseAccountId may be a liability or equity account too, no VAT is booked, and the payment run pays it like a bill. A line with an itemId and no accountId or taxCode takes the item\'s own, exactly as on create_vendor_bill. Posts the expense or asset net plus 1170/1171 Vorsteuer against 2000 Kreditoren gross, stamping the §H-VAT-TRACE the MWST-Abrechnung reads. Under the Saldo method (MWSTG Art. 37) nothing is separately reclaimed and the expense books gross: the result says so with vorsteuerDeductible:false and vorsteuerReason saldo_method; a bill without any input tax code says no_input_tax. expenseAccountId takes the account id or its number (6500). An agent seat whose expense is drafted is refused at draft time with exactly the refusals a direct call gets. attach: [{fileId} | {sourcePath}] links each receipt to the bill in the same transaction, exactly as on create_vendor_bill.',
      ctxSchema({ ...capture, customFields: CUSTOM_FIELDS }, CAPTURE_REQUIRED),
      (ctx, input, deps) => creatingWithOwnFields(ctx, 'vendor_bill', 'record_expense', input, () => withAttach(ctx, deps.localFiles, 'record_expense', input, () => recordExpense(ctx, as(input)), billOf)),
    ), (ctx, input) => ownFieldsRefusal(ctx, 'vendor_bill', 'record_expense', input) ?? prevalidateRecordExpense(ctx, as(input))), 'record_expense'),
    ctxAction(
      'post_vendor_bill',
      'write:correctable:books',
      'Post an existing draft bill to the ledger (bucht die Kreditorenrechnung). The figures are recomputed from the stored input at the supply date, so a draft that sat across a rate change or a VAT-method change books what is correct now rather than what a stale preview cached. Refuses already_posted with the entry the bill already carries, and period_locked when the bill date falls in a locked period. Optional expectedFingerprint: the approvalFingerprint the bill read answered when you looked at it; the bill then posts only if it is still exactly that bill (amount, dates, supplier, payee IBAN, coding, lines), else approval_version_mismatch and nothing is booked. Without it the bill posts as it stands.',
      ctxSchema({ vendorBillId: STR, idempotencyKey: STR, expectedFingerprint: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => postVendorBill(ctx, as(input)),
    ),
    ctxAction(
      'attach_receipt',
      'write:correctable:books',
      'Record which Beleg belongs to a bill (OR 958f: the receipt is kept for ten years, and this is what says WHICH one). A reference, not a file: file storage is E00 and A17 stores the pointer. Permitted on a posted bill, because a Buchungsbeleg is filed after the booking at least as often as before it; it is the only column a posted bill will let you change.',
      ctxSchema({ vendorBillId: STR, receiptRef: STR, idempotencyKey: STR, bookAgain: { type: 'boolean' }, overrideReason: { type: 'string' } }, [
        'vendorBillId',
        'receiptRef',
        'idempotencyKey',
      ]),
      (ctx, input) => attachReceipt(ctx, as(input)),
    ),
    ctxAction(
      'void_vendor_bill',
      'write:correctable:books',
      'Storniere eine Kreditorenrechnung: posts the faithful reversing entry (OR 957a) and flips the bill to void. Never deletes and never edits the original. A DRAFT is simply retired (nothing was booked, so nothing is reversed). A bill with any payment against it is refused with already_settled: reverse the payment first, or 2000 Kreditoren silently carries the difference. Inside an automation rule firing, voiding a posted bill follows the person-only setting automation.cancel_posted: refuse (default) answers posted_cancel_not_automatable; propose voids nothing and answers drafted:true with the actionId of a Vorschlag a person releases (approve_drafted_action); allow voids. A release replays the void with expectStatus, the status the rule saw: a bill that moved since refuses status_changed and stays in the inbox; any caller may state it.',
      ctxSchema({ vendorBillId: STR, reason: STR, date: STR, idempotencyKey: STR, expectStatus: { type: 'string', description: 'The status the caller saw (a Vorschlag release states the one the rule saw): a bill in another status now refuses status_changed and nothing is written.' } }, [
        'vendorBillId',
        'idempotencyKey',
      ]),
      (ctx, input) => voidVendorBill(ctx, as(input)),
    ),
    ctxAction(
      'list_vendor_bills',
      'read',
      'Die Kreditoren: every vendor bill with its open amount, due date, days overdue and aging bucket, plus the tie-back to account 2000. `reconciled` compares two independent derivations (the bills and their allocations against the posted balance of 2000), so a movement A17 does not model shows up as a stated difference rather than as a silently wrong total. status filters the lifecycle (draft/posted/void); settlementStatus filters the derived payment state (unpaid/partly_paid/paid). savedViewId applies a G00 saved view underneath the explicit filters. D237: q searches every bill on the server (supplier invoice number, payment reference, title, id, supplier name, and the gross when the term reads as an amount); minAmountMinor keeps bills whose gross is at least that many minor units; openAsOf (YYYY-MM-DD) keeps the bills that were open on that day, the ones month_end_checklist counts, and the answer then reads as of it: asOf, the totals, the aging and the tie-back to 2000. Each bill keeps today\'s state, which is what can still be paid, and carries the day\'s beside it (openAsOfMinor, displayStatusAsOf, daysOverdueAsOf, bucketAsOf); openCreditMinor is what open supplier credits take off the bills in the closing; worklist: true also says what to do next: each bill carries work.step (post, approve, pay, run, held, later, credit, paid, void) with its marks, and worklist gives the groups with count and sum in the book currency, what suppliers owe (credits: open credit notes, and payments that belong to no bill, with paymentId) and baseOwedMinor; payWithinDays (default 7) is how far pay looks ahead; truncated says the list stopped at its ceiling.',
      ctxSchema({ status: STR, settlementStatus: STR, vendorId: STR, from: STR, to: STR, savedViewId: STR, q: STR, minAmountMinor: INT, openAsOf: STR, worklist: BOOL, payWithinDays: INT }),
      (ctx, input) => listVendorBills(ctx, as(input)),
    ),
    ctxAction(
      'get_vendor_bill',
      'read',
      'Read one vendor bill: its figures and stored input-VAT trace, the journal entry it posted (and the reversal when it has one), its derived settlement status and open amount, and every payment that touched it. A draft names its unusualValues (dates or a rate that look mistyped) under bills.typo_check = warn.',
      ctxSchema({ vendorBillId: STR }, ['vendorBillId']),
      (ctx, input) => getVendorBill(ctx, as(input)),
    ),
    // D237 (area 07 Kreditoren und Zahlungen): edit a draft, correct a reference, hold, write off a
    // carried-forward bill.
    ctxAction(
      'update_vendor_bill_draft',
      'write:correctable:internal',
      'Edit a draft vendor bill in place (Entwurf ändern, D237), instead of voiding it and capturing it again: any field create_vendor_bill takes (not the receipt, attach_receipt owns it); what is not given keeps its value. The merged bill passes every check a new one does (needs_tax_code, the code side, the figures from A06, and printedTotals when given: figures_disagree). A line you name with an itemId and no accountId or taxCode takes the item\'s own, exactly as on create_vendor_bill; lines you leave out keep what they say. On a draft with lines the head account, amount and VAT code are the lines\': without lines in the call, an expenseAccountId, amountMinor or taxCode that differs from the draft is invalid_input (reason bill_has_lines), so send lines; amountIsGross alone says whether the lines\' amounts are gross or net. A posted or void bill is refused not_a_draft. Optional expectedFingerprint: the approvalFingerprint the bill read answered when you looked at it; the draft then changes only if it is still exactly that bill, else approval_version_mismatch and nothing is stored, so the answer\'s approvalFingerprint is what you saw plus your own edit. No ledger effect.',
      ctxSchema({ ...editable, vendorBillId: STR, expectedFingerprint: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => updateVendorBillDraft(ctx, as(input)),
    ),
    ctxAction(
      'update_vendor_bill_reference',
      'write:reversible:internal',
      'Korrigiere Rechnungsnummer oder Zahlungsreferenz (D237) of a draft or a posted bill without voiding it: vendorReference (the supplier\'s invoice number), paymentReferenceKind (qrr, scor, none) with paymentReference, paymentMessage. A malformed QR or RF reference is refused invalid_payment_reference. Neither is an accounting figure, so the posting is untouched. A bill in a live payment run is refused in_payment_run.',
      ctxSchema({ vendorBillId: STR, vendorReference: STR, paymentReferenceKind: STR, paymentReference: STR, paymentMessage: STR, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => updateVendorBillReference(ctx, as(input)),
    ),
    ctxAction(
      'change_vendor_bill_due_date',
      'write:reversible:internal',
      'Verschiebe die Fälligkeit einer gebuchten Kreditorenrechnung (D341, bills-due): the supplier grants more time, and dueDate (YYYY-MM-DD, not before the bill date) becomes the due date of a booked, still open bill. No storno, no posting, no figure moves. The setting bills.due_change decides: off (default) refuses due_change_off, reason wants a reason (needs_reason), free does not. Each change is one row of the bill\'s history (get_vendor_bill_history), and a list, a statement or an export of a past day keeps the date agreed then. A draft is not_posted (update_vendor_bill_draft), a paid bill already_settled, a bill in a live payment run in_payment_run.',
      ctxSchema({ vendorBillId: STR, dueDate: STR, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'dueDate', 'idempotencyKey']),
      (ctx, input) => changeVendorBillDueDate(ctx, as(input)),
    ),
    ctxAction(
      'correct_vendor_bill',
      'write:correctable:books',
      'Korrigiere eine gebuchte Kreditorenrechnung in einem Schritt (D340, bills-fix): the booked bill is voided with its reversing entry (OR 957a, exactly what void_vendor_bill does, and refused where that refuses: already_settled, in_payment_run, retention_released, migrated_needs_writeoff) and a DRAFT with the same content opens: lines, coding as the books say now, dates, rate, references, retention, Skonto, own fields and files. Answers vendorBillId (the draft) and replacesBillId. bookedOn is the day the bill stood on, booksOn the day its untouched copy would book on. Change the draft with update_vendor_bill_draft and post it; nothing new is booked before that. A DISCARDED draft (void, never booked) comes back the same way as a new draft, once, with reversalEntryId and reversedOn null; a second time is refused already_void with replacedByBillId. Both halves or neither: a copy that is refused (the refusal says step: copy) leaves the booked bill standing. The setting bills.correct_booked decides: off (default) refuses correct_off; booking_day reverses on the day the bill was booked, so both cancel in one VAT period (bookingDayLocked says that day is locked and today was taken); today reverses today. A bill of a purchase order (linked, matched, or by a line) is refused unsupported, reason bill_of_an_order: void it and draft it from the order again. A bill with a booked credit note is refused unsupported, reason credit_note: take the credit note back first (void_vendor_credit). notCarried names what does not follow: a reclassification of a bill with several lines, a corrected vat_code its splits forbid, the draft of a vendor_credit for the bill, an asset or a landed_cost made from it. In an automation rule firing it follows automation.cancel_posted as void_vendor_bill does.',
      ctxSchema({ vendorBillId: STR, reason: STR, idempotencyKey: STR, expectStatus: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => fieldAnswerForReader(ctx, 'correct_vendor_bill', correctVendorBill(ctx, as(input))),
    ),
    ctxAction(
      'list_vendor_papers',
      'read',
      'Zeige die Unterlagen, die Lieferanten vor einer Zahlung schulden (D342): per paper its state on asOf (default today): ok, missing or expired, with receivedOn and validUntil; owed counts those not ok; rule is creditor_payments.vendor_papers (off, warn, hold). vendorId narrows to one supplier.',
      ctxSchema({ vendorId: STR, asOf: STR }, []),
      (ctx, input) => listVendorPapers(ctx, as(input)),
    ),
    ctxAction(
      'drop_vendor_paper',
      'write:reversible:internal',
      'Verlange eine Unterlage eines Lieferanten nicht mehr (D342): the paper leaves the list and holds no bill any more; what arrived stays recorded. set_vendor_paper asks for it again.',
      ctxSchema({ paperId: STR, idempotencyKey: STR }, ['paperId', 'idempotencyKey']),
      (ctx, input) => dropVendorPaper(ctx, as(input)),
    ),
    ctxAction(
      'set_vendor_paper',
      'write:reversible:internal',
      'Verlange von einem Lieferanten eine Unterlage oder halte ihren Eingang fest (D342): name asks for a paper (an insurance certificate, a permit); received:true (or receivedOn, default today) with validUntil records that it arrived and the last day it counts. The same name is the same paper, each receipt is kept. While creditor_payments.vendor_papers is warn, the open bills of a supplier that owes a paper say so (papersOwed); under hold they also stay out of every payment run (holdReason) until it is there. No ledger effect.',
      ctxSchema({ vendorId: STR, name: STR, received: BOOL, receivedOn: STR, validUntil: STR, note: STR, idempotencyKey: STR }, ['vendorId', 'name', 'idempotencyKey']),
      (ctx, input) => setVendorPaper(ctx, as(input)),
    ),
    ctxAction(
      'payable_selection',
      'read',
      "The open bills a rule finds today, for a payment run (bills-saved, D342): dueWithinDays (0 due today or earlier, -1 only overdue), vendorIds, currency, minAmountMinor, maxAmountMinor, withSkonto (a Skonto can still be taken today), q (supplier or bill number). savedViewId applies a rule saved with create_saved_view under entityKind payable_item (the same fields in filters); a field named here wins over the saved one, and a field this read does not know is invalid_input, so a rule never finds more than it says. items is what a run takes, off list_payable's own rows; left is what the rule finds and a run refuses, by its code in reason; a bill in a live run is in neither. totalByCurrency sums items per currency. Reads only: create_payment_batch makes the run, one per currency.",
      ctxSchema({ savedViewId: STR, dueWithinDays: INT, vendorIds: { type: 'array', items: STR }, currency: STR, minAmountMinor: INT, maxAmountMinor: INT, withSkonto: BOOL, q: STR }),
      (ctx, input) => payableSelection(ctx, as(input)),
    ),
    ctxAction(
      'list_vendor_bill_parts',
      'read',
      'Zeige die offenen Kreditorenrechnungen, die in Teilbeträgen fällig sind (D342): per bill its parts (dueDate, amountMinor, openMinor), nextDueDate, openMinor, and dueMinor, what is to be paid by dueBy (default today): the parts due by then, else the part due next. create_payment_batch takes that figure as the item\'s amountMinor.',
      ctxSchema({ dueBy: STR }, []),
      (ctx, input) => listVendorBillParts(ctx, as(input)),
    ),
    ctxAction(
      'set_vendor_bill_parts',
      'write:reversible:internal',
      'Vereinbare Teilbeträge für eine gebuchte Kreditorenrechnung (D342, bills-parts): parts lists dueDate and amountMinor of two to sixty parts, ascending, together exactly the payable of the bill (not_the_amount_owed says expectedMinor); an empty list makes it one sum again. No posting moves and the bill stays one bill: payments, Skonto and credit notes close the part due first, and the aging, the statement, the liquidity plan and payable_selection follow the open parts. The setting bills.parts allows it (off by default: parts_off). A draft is not_posted, a paid bill already_settled, a bill in a live run in_payment_run. Each agreement is one row of the history.',
      ctxSchema({ vendorBillId: STR, parts: { type: 'array', items: { type: 'object', properties: { dueDate: STR, amountMinor: INT }, required: ['dueDate', 'amountMinor'] } }, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'parts', 'idempotencyKey']),
      (ctx, input) => setVendorBillParts(ctx, as(input)),
    ),
    ctxAction(
      'set_vendor_bill_hold',
      'write:reversible:internal',
      'Sperre eine Kreditorenrechnung für Zahlungen oder gib sie frei (D237): hold:true keeps the bill out of every payment run (bill_on_hold) and list_payable shows it held; hold:false takes ONE hold off: the one somebody set first; a bill that missing papers hold (creditor_payments.vendor_papers) stays held then (held:true) and is let through by a second call. reason is optional and kept when given; where bills.hold_reason = typed a hold and letting papers pass need one (needs_reason). A hold without a reason reads holdReasonGiven:false. A bill in a live run is refused in_payment_run. No ledger effect.',
      ctxSchema({ vendorBillId: STR, hold: BOOL, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'hold', 'idempotencyKey']),
      (ctx, input) => setVendorBillHold(ctx, as(input)),
    ),
    ctxAction(
      'write_off_migrated_vendor_bill',
      'write:correctable:books',
      'Buche eine übernommene offene Kreditorenrechnung aus (D237): a bill carried forward at the cutover (G21) posted nothing of its own, so void_vendor_bill refuses it (migrated_needs_writeoff). This books its open amount Dr 2000 Kreditoren / Cr offsetAccountId (for a bill carried forward in error, the opening balance account) at date (default today) and voids the bill with that entry, so the open list and account 2000 move together. reason is required.',
      ctxSchema({ vendorBillId: STR, offsetAccountId: ACCOUNT_REF, reason: STR, date: STR, idempotencyKey: STR }, ['vendorBillId', 'offsetAccountId', 'reason', 'idempotencyKey']),
      (ctx, input) => writeOffMigratedVendorBill(ctx, as(input)),
    ),
    // D237 / A45 US-A45.6 (kr-line-retention): the Garantierückbehalt becomes its own open item.
    ctxAction(
      'release_bill_retention',
      'write:correctable:books',
      'Gib den Garantierückbehalt einer Kreditorenrechnung frei (D237, kr-line-retention): debit the retention account (bills.retention_account) and credit 2000 the amount the bill withheld at date (default today), as a new posted bill of the same supplier due on dueDate, no VAT of its own, which a payment run then pays. A bill without a retention is no_retention; one released and not voided is already_released. Undo: void the new bill (void_vendor_bill); the retention is held again.',
      ctxSchema({ vendorBillId: STR, date: STR, dueDate: STR, idempotencyKey: STR }, ['vendorBillId', 'dueDate', 'idempotencyKey']),
      (ctx, input) => releaseBillRetention(ctx, as(input)),
    ),
    // D237 (US-A17.17): the second person on a bill from bills.approval_threshold_minor (D284: «ab», approvals.threshold_rule).
    ctxAction(
      'approve_vendor_bill',
      'write:correctable:books',
      'Gib eine Kreditorenrechnung frei und buche sie (D237, kr-appr-threshold): a person other than the one who drafted it approves the draft, and the approval posts it through the same path as post_vendor_bill. From bills.approval_threshold_minor (off by default; approvals.threshold_rule, default from: the amount itself counts) this is the ONLY way a bill posts: post_vendor_bill and record_expense are refused needs_approval. The drafter is refused approval_by_drafter; a governed seat is refused person_only. Optional expectedFingerprint: the approvalFingerprint the bill read answered when you looked at it; the bill then posts only if it is still exactly that bill (amount, currency, supplier, payee IBAN, coding, lines, due date), else approval_version_mismatch and nothing is booked.',
      ctxSchema({ vendorBillId: STR, idempotencyKey: STR, expectedFingerprint: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => approveVendorBill(ctx, as(input)),
    ),
    ctxAction(
      'reject_vendor_bill',
      'write:reversible:internal',
      'Schicke einen Entwurf einer Kreditorenrechnung mit Begründung zurück (D237, kr-appr-reject): the draft stays a draft and shows the reason (required) and who sent it back; an approval or an edit later clears it. No ledger effect.',
      ctxSchema({ vendorBillId: STR, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'reason', 'idempotencyKey']),
      (ctx, input) => rejectVendorBill(ctx, as(input)),
    ),
    // D237 (US-A17.14): correct a POSTED bill without a storno, and read its chronicle.
    ctxAction(
      'reclassify_vendor_bill',
      'write:correctable:books',
      'Buche eine gebuchte Kreditorenrechnung auf ein anderes Konto oder eine andere Kostenstelle um (D237), auch wenn sie schon bezahlt ist: ONE reclassification entry at date (default today, a closed period is period_locked) moves the expense legs of every line and split from their current account to expenseAccountId and/or costCenterId (null clears it); what is not named stays as booked. A Skonto that a standing payment took on the bill\'s account moves with it, per payment in an entry of its own (skontoMovedMinor, skontoEntryIds) that reverse_payment takes back with the payment; a Skonto that cannot be told apart from another bill\'s, or in another currency than the books, stays and is named in skontoLeft [{ paymentId, reason }]; a Skonto booked on 4900 stays on 4900 and only its cost centre follows. A posted credit note that names the bill keeps its own account and is named in creditNotesLeft. Kreditoren 2000 and the Vorsteuer are untouched and the VAT code stays (correct_vendor_bill_vat owns it): when the new account books the other Vorsteuer Ziffer (400 against 405) the answer names it in vatCode { stands, standsFormLine, proposed, proposedFormLine, followed }, and under bills.reclass_vat_box = follow (the default of a new company; one that existed before keeps name) a move from an account of one Ziffer to one of the other corrects the code in the same call (a refusal of that step is named in vatCode.refusal and the move stands; a bill whose Vorsteuer would change by it is changes_deduction there; under Saldosteuersatz on the booking day it is vat_method_without_input_tax, because no return shows it; the lines of a bill of several lines that stand on the other Ziffer are named with their Vorsteuer and a refusal, whatever the setting). vatBox (follow or name) decides it for this one call, is recorded when it differs from the setting, and vatCode.by says call or setting; vendor_bill_reclass_vat answers it before the booking. The bill keeps its posting and shows the new coding (corrected:true); a void reverses the posting and every correction. A project change is refused (project costing reads the bill itself). reason is recorded.',
      ctxSchema({ vendorBillId: STR, expenseAccountId: ACCOUNT_REF, costCenterId: STR, date: STR, reason: STR, vatBox: STR, idempotencyKey: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => reclassifyVendorBill(ctx, as(input)),
    ),
    ctxAction(
      'vendor_bill_reclass_vat',
      'read',
      'Was eine Umbuchung auf ein anderes Konto für die Vorsteuer-Ziffer der Rechnung bedeutet, before reclassify_vendor_bill books it: vatCode is null while the Ziffer stays right, else { stands, standsFormLine, proposed, proposedFormLine, vorsteuerMinor, follows, setting, refusal? }; vorsteuerMinor is what moves, a Skonto taken already off it. date is the day of the move (default today); what would refuse the move refuses here. follows says what the move does without vatBox (bills.reclass_vat_box); refusal says why the Ziffer cannot go along. Books nothing.',
      ctxSchema({ vendorBillId: STR, expenseAccountId: ACCOUNT_REF, date: STR }, ['vendorBillId', 'expenseAccountId']),
      (ctx, input) => vendorBillReclassVat(ctx, as(input)),
    ),
    ctxAction(
      'correct_vendor_bill_vat',
      'write:correctable:books',
      'Korrigiere den MWST-Code einer gebuchten, auch bezahlten Kreditorenrechnung (D237): ONE correction entry at date (default today, so the Vorsteuer correction lands in the open period, never in a filed one) reverses the bill\'s booked expense and Vorsteuer legs and books the new code\'s legs on the SAME gross; Kreditoren 2000 is untouched. taxCode is an input-side code or none; an output code is needs_input_tax_code; the current code is invalid_input; a code that would change what the supplier is owed (Bezugsteuer, import) is changes_payable. A bill of several lines takes it when they share one code: every account and cost centre keeps its share; lines on several codes, and an Einfuhrsteuer code on several lines (it books no cost to share), are refused unsupported, reason bill_with_lines. A Skonto taken or a credit note posted at the old code is old_code_in_use with its paymentId or vendorCreditId: take that back first; a correction of input tax on a day under Saldosteuersatz is vat_method_without_input_tax, because no return of that day shows it (name an open day under the effective method as date); only a change from Ziffer 405 to 400 or back at the same rate takes a Skonto of standing payments along (skontoEntryIds, taken back when that payment is reversed). Answers the Vorsteuer delta. reason is recorded.',
      ctxSchema({ vendorBillId: STR, taxCode: STR, date: STR, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'taxCode', 'idempotencyKey']),
      (ctx, input) => correctVendorBillVat(ctx, as(input)),
    ),
    ctxAction(
      'get_vendor_bill_history',
      'read',
      'Die Chronik einer Kreditorenrechnung (D237): every event in time order: erfasst, gebucht, Entwurf geändert, Referenz korrigiert, gesperrt, freigegeben, umgebucht, MWST korrigiert, im Zahlungslauf (with the run and its status), bezahlt or Zahlung storniert, storniert, ausgebucht; each with who and when, a correction with its entry and its before and after.',
      ctxSchema({ vendorBillId: STR }, ['vendorBillId']),
      (ctx, input) => getVendorBillHistory(ctx, as(input)),
    ),
    // A49 (D237): the supplier credit note: draft, post, set off, refund, void, read.
    ctxAction(
      'create_vendor_credit',
      'write:correctable:internal',
      'Erfasse eine Lieferantengutschrift als Entwurf (A49, D237): amountMinor is the credit note\'s gross; correctsBillId names the bill it corrects and then defaults the supplier, the VAT code and the account (bills.credit_account: the bill\'s own account or 4900); a bill booked on several accounts does not say which one the credit reduces: needs_account (reason several_accounts) lists accounts [{ accountId, number, netMinor }], name one as expenseAccountId; without a bill, vendorId, taxCode (an input code, or none on purpose) and expenseAccountId are needed. A credit above the corrected bill is invalid_input; an output code is needs_input_tax_code; lines (kind, text, amountMinor, taxCode, accountId, costCenterId, taxAmountMinor) instead of taxCode and expenseAccountId credit several accounts and VAT codes, gross unless amountIsGross is false; billLine (a line of the corrected bill, 1 the first) brings the code, the account and the cost centre of that line; the whole of a bill with several lines, untouched so far, takes back every line without naming one. No code gives back more than the bill booked on it (over_credit with taxCode), and a code credited in full takes back exactly the Vorsteuer the bill booked. currency defaults to the corrected bill\'s: a credit in another currency books at fxRate, else by bills.credit_rate (bill: the rate of the corrected bill, credit_day), without a bill at the rate of its own day (needs_fx_rate when there is none). No ledger effect until post_vendor_credit.',
      ctxSchema(
        {
          vendorId: STR, creditDate: STR, amountMinor: INT, correctsBillId: STR, taxCode: STR, taxAmountMinor: INT, expenseAccountId: ACCOUNT_REF, currency: STR, fxRate: STR,
          vendorReference: STR, text: STR, amountIsGross: BOOL, lines: CREDIT_LINES, idempotencyKey: STR,
        },
        ['creditDate', 'idempotencyKey'],
      ),
      (ctx, input) => createVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'post_vendor_credit',
      'write:correctable:books',
      'Buche eine Lieferantengutschrift (A49, D237): the mirror of a bill on its credit date: debit 2000 Kreditoren the gross, credit the account the net and 1170/1171 the Vorsteuer with a negative trace on the code, so the MWST-Abrechnung of the credit\'s period shows the reduction (MWSTG Art. 41). Under Saldo no Vorsteuer leg. A closed period is period_locked. The open credit then offsets the open bills on the Kreditoren tie-back.',
      ctxSchema({ vendorCreditId: STR, idempotencyKey: STR }, ['vendorCreditId', 'idempotencyKey']),
      (ctx, input) => postVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'apply_vendor_credit',
      'write:correctable:books',
      'Verrechne eine Lieferantengutschrift mit offenen Rechnungen desselben Lieferanten (A49, D237): applications:[{vendorBillId, amountMinor}], each at most the bill\'s and the credit\'s open amount, same supplier and currency. No entry (both sit on 2000), except in another currency when the credit and the bill booked at different rates: then the realised difference books on 4906, or on the supplier account the settings fx.purchase_gain_account and fx.purchase_loss_account name, at date and applications[].entryId names it. Each bill\'s open amount falls and its status derives part-paid or paid; the credit\'s open amount falls. A bill in a live payment run is refused in_payment_run, a date in a locked month period_locked, and a date on which an earlier set-off, released since, still counted is invalid_input (earliestDate). release_vendor_credit_application takes one set-off back; voiding the credit ends all of them.',
      ctxSchema({ vendorCreditId: STR, applications: { type: 'array', items: { type: 'object', properties: { vendorBillId: STR, amountMinor: INT } } }, date: STR, idempotencyKey: STR }, ['vendorCreditId', 'applications', 'idempotencyKey']),
      (ctx, input) => applyVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'release_vendor_credit_application',
      'write:correctable:books',
      'Hebe eine einzelne Verrechnung einer Lieferantengutschrift wieder auf (A49 US-A49.5): applicationId is one entry of applications in get_vendor_credit. The bill and the credit are both open again by its amount, and the set-off stays on record beside its release. Nothing is booked, except for a set-off in another currency that booked an exchange difference (entryId in applications): that entry is reversed at date, and reversalEntryId names it. date (default today) is not before the set-off and not in a locked month (period_locked); reports as of an earlier day still count the set-off. One set-off is released once (already_released); a set-off of a voided credit is already_void; while the bill is in a live payment run it is in_payment_run, naming the run (batchId): take the bill out or discard the run first.',
      ctxSchema({ applicationId: STR, date: STR, reason: STR, idempotencyKey: STR }, ['applicationId', 'idempotencyKey']),
      (ctx, input) => releaseVendorCreditApplication(ctx, as(input)),
    ),
    ctxAction(
      'refund_vendor_credit',
      'write:correctable:books',
      'Buche die Rückzahlung einer Lieferantengutschrift (A49, D237): the supplier paid the credit back: debit bankAccountId (the ledger bank account, 1020 say) and credit 2000 Kreditoren amountMinor at date, at most the credit\'s open amount; a part refund keeps the rest open. For a credit in another currency amountMinor stays in that currency; arrivedBaseMinor is what reached the account in the book currency (without it, converted at the rate of the day), and the realised difference books on 4906. A reversed refund entry reopens the credit.',
      ctxSchema({ vendorCreditId: STR, amountMinor: INT, bankAccountId: ACCOUNT_REF, date: STR, arrivedBaseMinor: INT, idempotencyKey: STR }, ['vendorCreditId', 'amountMinor', 'bankAccountId', 'date', 'idempotencyKey']),
      (ctx, input) => refundVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'void_vendor_credit',
      'write:correctable:books',
      'Storniere eine Lieferantengutschrift (A49, D237): a draft is retired; a posted credit is reversed by a correcting entry at date (default today) and every set-off against a bill is released, so those bills reopen. A refunded credit is refused already_refunded, and one set off against a bill in a live payment run in_payment_run (inRuns names each bill and its run). Inside an automation rule firing, voiding a posted credit follows the person-only setting automation.cancel_posted: refuse (default) answers posted_cancel_not_automatable; propose voids nothing and answers drafted:true with the actionId of a Vorschlag a person releases (approve_drafted_action); allow voids. A release replays the void with expectStatus (and expectSettledMinor where stated), the state the rule saw: a document that moved since refuses status_changed and stays in the inbox; any caller may state them.',
      ctxSchema({ vendorCreditId: STR, date: STR, reason: STR, idempotencyKey: STR, expectStatus: { type: 'string', description: 'The status the caller saw (a Vorschlag release states the one the rule saw): a credit in another status now refuses status_changed and nothing is written.' }, expectSettledMinor: INT }, ['vendorCreditId', 'idempotencyKey']),
      (ctx, input) => voidVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'list_vendor_credits',
      'read',
      'Die Lieferantengutschriften (A49, D237): each credit with its gross, code, status, applied, refunded and open amount and its set-offs (applications: those that stand; releasedApplications: those taken back); vendorId narrows to one supplier (over the merge identity), status to draft, posted or void, openOnly:true to credits with an open amount.',
      ctxSchema({ vendorId: STR, status: STR, openOnly: BOOL }),
      (ctx, input) => listVendorCredits(ctx, as(input)),
    ),
    ctxAction(
      'get_vendor_credit',
      'read',
      'Read one supplier credit note (A49, D237): its figures, its posting and reversal entries, its set-offs against bills (applications: those that stand; releasedApplications: those taken back, with their day) and its open amount.',
      ctxSchema({ vendorCreditId: STR }, ['vendorCreditId']),
      (ctx, input) => getVendorCredit(ctx, as(input)),
    ),
    // A47 (D237): the Anzahlung to a supplier on 1190, its set-off against a bill, its refund.
    ctxAction(
      'create_supplier_prepayment',
      'write:correctable:books',
      'Leiste eine Anzahlung an einen Lieferanten (A47, D237): books debit the prepayment account (bank.anzahlung_supplier_account, 1190 by default) and credit bankAccountId (the ledger bank account, 1020 say) amountMinor at date, and records it on the supplier with an optional purchaseOrderId (required under bills.prepayment_required_link = order), so 1190 has an owner. A non-vendor is needs_vendor; a closed period is period_locked. currency names another currency (default the book\'s): bankAccountId must then be kept in it, and fxRate states the rate (default the recorded rate of the day); 1190 keeps the francs of that rate.',
      ctxSchema({ vendorId: STR, amountMinor: INT, date: STR, bankAccountId: ACCOUNT_REF, currency: STR, fxRate: STR, purchaseOrderId: STR, text: STR, idempotencyKey: STR }, ['vendorId', 'amountMinor', 'date', 'bankAccountId', 'idempotencyKey']),
      (ctx, input) => createSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'create_supplier_prepayment_invoice',
      'write:correctable:internal',
      'Erfasse die Anzahlungsrechnung eines Lieferanten als Entwurf (A47): an ordinary bill draft whose cost side is the prepayment account (bank.anzahlung_supplier_account, 1190 by default). Post, approve, pay and void it with the bill verbs (post_vendor_bill, void_vendor_bill); posting it records the Anzahlung, which apply_supplier_prepayment sets off against the final bill. amountMinor is the total on the paper unless amountIsGross is false; taxCode is a domestic input code or none (BEZUG and IMPORT are refused), taxAmountMinor the VAT as printed; lines only for several codes. When the input VAT is claimed is bills.prepayment_vat (on_final_bill by default: the draft then carries the total without a code and printedInputVatMinor names the VAT on the paper; on_prepayment_invoice: with this invoice, and given back when it is set off). inputVat differs for this one invoice and needs inputVatReason. purchaseOrderId names the order as a whole (required under bills.prepayment_required_link = order). A possible duplicate is answered or refused as for create_vendor_bill (confirmDuplicate).',
      ctxSchema(
        {
          vendorId: STR, billDate: STR, dueDate: STR, supplyDate: STR, receivedDate: STR, vendorReference: STR, amountMinor: INT, amountIsGross: BOOL, taxCode: STR, taxAmountMinor: INT,
          lines: PREPAYMENT_LINES, currency: STR, fxRate: STR, purchaseOrderId: STR, inputVat: { type: 'string', enum: ['on_final_bill', 'on_prepayment_invoice'] }, inputVatReason: STR,
          title: STR, note: STR, receiptRef: STR, paymentReferenceKind: STR, paymentReference: STR, paymentMessage: STR, confirmDuplicate: BOOL, idempotencyKey: STR,
        },
        ['vendorId', 'billDate', 'idempotencyKey'],
      ),
      (ctx, input) => createSupplierPrepaymentInvoice(ctx, as(input)),
    ),
    ctxAction(
      'apply_supplier_prepayment',
      'write:correctable:books',
      'Verrechne eine Anzahlung mit der Rechnung des Lieferanten (A47, D237): debit 2000 Kreditoren and credit 1190 amountMinor (at most the bill\'s and the Anzahlung\'s open amount, same supplier and currency) at date; the bill\'s open amount falls and its status derives. Input VAT the Anzahlung had claimed is given back in the same entry, because the bill claims it; the day is then by default the bill\'s own booking day or the first open day after it (inputVatClaimedTwiceUntil names the days between). Where the bill claims less input VAT than that, needs_vat_choice asks for inputVat: give_back (all of it) or keep (the surplus stays claimed and lowers the bill\'s cost). billShows: rest is for a bill that shows only what is left: its open amount stays and the cost of the Anzahlung is added to it (accountId names the cost account when it has several). In another currency it books at the bill\'s rate and the difference to what 1190 carried on 4906, or on the bill\'s cost under bills.prepayment_fx_difference = cost, in an entry of its own (differenceEntryIds). date defaults to today; one before the bill or the Anzahlung stands in the books, or on which either would be used twice, is invalid_input with its earliestDate. A bill in a live payment run is in_payment_run. A bill on hold is bill_on_hold where bills.hold_stops says so. Undo: release_supplier_prepayment_application with the applicationId; a set-off of a single entry also by reverse_entry.',
      ctxSchema({ supplierPrepaymentId: STR, vendorBillId: STR, amountMinor: INT, date: STR, billShows: { type: 'string', enum: ['full', 'rest'] }, inputVat: { type: 'string', enum: ['give_back', 'keep'] }, accountId: ACCOUNT_REF, idempotencyKey: STR }, ['supplierPrepaymentId', 'vendorBillId', 'amountMinor', 'idempotencyKey']),
      (ctx, input) => applySupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'release_supplier_prepayment_application',
      'write:correctable:books',
      'Hebe eine einzelne Verrechnung einer Anzahlung wieder auf (A47 US-A47.5): applicationId is what apply_supplier_prepayment answered, and one entry of applications in list_supplier_prepayments. Its entry is reversed at date (debit 1190, credit 2000, and the input VAT it gave back; reversalEntryId), and with it the exchange difference it booked (differenceReversalEntryIds), so the bill and the Anzahlung are both open again by its amount; the set-off stays on record. date (default today) is not before the set-off and not in a locked month (period_locked); reports as of an earlier day still count the set-off. One set-off is released once (already_released, also after a raw reverse_entry); while the bill is in a live payment run it is in_payment_run, naming the run (batchId): take the bill out or discard the run first. A carried-over bill whose rest was written off is already_void. While a refund or a write-off needs the bill paid (an Anzahlungsrechnung) it is prepayment_used, and while another set-off keeps input VAT measured on this one, prepayment_set_off: take that back first. It can be set off again afterwards (apply_supplier_prepayment).',
      ctxSchema({ applicationId: STR, date: STR, idempotencyKey: STR }, ['applicationId', 'idempotencyKey']),
      (ctx, input) => releaseSupplierPrepaymentApplication(ctx, as(input)),
    ),
    ctxAction(
      'refund_supplier_prepayment',
      'write:correctable:books',
      'Buche die Rückzahlung einer Anzahlung (A47, D237): the supplier did not deliver and paid back: debit bankAccountId, credit 1190 amountMinor at date, at most what is paid of it and still free (freeMinor); a part refund keeps the rest open. Input VAT claimed on it goes back with it. In another currency the bank account must be kept in it; the difference to the rate of the day books on 4906. Undo: release_supplier_prepayment_use; a refund of a single entry also by reverse_entry.',
      ctxSchema({ supplierPrepaymentId: STR, amountMinor: INT, bankAccountId: ACCOUNT_REF, date: STR, idempotencyKey: STR }, ['supplierPrepaymentId', 'amountMinor', 'bankAccountId', 'date', 'idempotencyKey']),
      (ctx, input) => refundSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'write_off_supplier_prepayment',
      'write:correctable:books',
      'Schreibe eine Anzahlung ab (A47), or a part of it, that nobody will deliver against or pay back: debit the loss account (lossAccountId, else bills.prepayment_loss_account, 6700 by default), credit 1190 amountMinor at date (default today), at most what is paid of it and still free (freeMinor; an unpaid Anzahlungsrechnung is voided, not written off). Where its input VAT was claimed, inputVat says keep (it stays claimed) or give_back (it goes back in that period); without it bills.prepayment_loss_vat decides, and under ask, the default, needs_vat_choice names both outcomes. costCenterId names a Kostenstelle, reason why it is lost. Undo: release_supplier_prepayment_use, for example when the money comes after all; then refund_supplier_prepayment.',
      ctxSchema({ supplierPrepaymentId: STR, amountMinor: INT, date: STR, lossAccountId: ACCOUNT_REF, costCenterId: STR, inputVat: { type: 'string', enum: ['keep', 'give_back'] }, reason: STR, idempotencyKey: STR }, ['supplierPrepaymentId', 'amountMinor', 'idempotencyKey']),
      (ctx, input) => writeOffSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'release_supplier_prepayment_use',
      'write:correctable:books',
      'Nimm eine Rückzahlung oder Abschreibung einer Anzahlung zurück (A47 US-A47.7): useId is one entry of refunds or writeOffs in list_supplier_prepayments. Every entry it booked is reversed on one day (date, default today, never before the use nor in a locked month), so the Anzahlung is open again. Refused already_released once taken back; a set-off goes back with release_supplier_prepayment_application. Way back: book the use again.',
      ctxSchema({ useId: STR, date: STR, reason: STR, idempotencyKey: STR }, ['useId', 'idempotencyKey']),
      (ctx, input) => releaseSupplierPrepaymentUse(ctx, as(input)),
    ),
    ctxAction(
      'void_supplier_prepayment',
      'write:correctable:books',
      'Storniere eine Anzahlung (A47, D237), recorded in error: its posting is reversed at date (default today). One that came with an invoice is voided with its bill (void_vendor_bill) and refused here. Refused already_settled while a set-off, refund or write-off stands (take it back first: release_supplier_prepayment_application, or release_supplier_prepayment_use for a refund or a write-off), and before the day the last one was taken back (earliestDate), status_changed when it moved since expectStatus, and posted_cancel_not_automatable in an automation rule firing while the person-only setting automation.cancel_posted is refuse (default). Under propose the rule voids nothing and answers drafted:true with the actionId of a Vorschlag a person releases (approve_drafted_action); the release replays the void with expectStatus, the status the rule saw, so an Anzahlung that moved since refuses status_changed and stays in the inbox. Under allow the rule voids. Any caller may state expectStatus.',
      ctxSchema({ supplierPrepaymentId: STR, date: STR, idempotencyKey: STR, expectStatus: { type: 'string', description: 'The status the caller saw (a Vorschlag release states the one the rule saw): an Anzahlung in another status now refuses status_changed and nothing is written.' } }, ['supplierPrepaymentId', 'idempotencyKey']),
      (ctx, input) => voidSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'list_supplier_prepayments',
      'read',
      'Die Anzahlungen an Lieferanten (A47, D237): each with amount, set-offs (applications: those that stand; releasedApplications: those taken back), refunds, writeOffs and open amount; one with an invoice also names its bill (vendorBillId), its input VAT and what of it is still open, what is unpaid and what is free for a refund or a write-off (freeMinor); undoneOn is the day a refund or a write-off was taken back. openMinor of the list is the open total in the book currency that 1190 should hold, openBaseMinor the same per Anzahlung; vendorId narrows to one supplier, openOnly:true to open ones.',
      ctxSchema({ vendorId: STR, openOnly: BOOL }),
      (ctx, input) => listSupplierPrepayments(ctx, as(input)),
    ),
    ctxAction(
      'link_bill_line',
      'write:reversible:internal',
      'Verknüpfe eine Rechnungsposition mit ihrer Bestell- und Eingangsposition (A45, D237, kr-line-match): the seam area 06 Einkauf calls once it decided a match; this stores and shows it, it never matches. poLineId (an order line of the same supplier) and receiptLineId; null clears one. Not an accounting column, so a posted bill may be linked.',
      ctxSchema({ lineId: STR, poLineId: STR, receiptLineId: STR, idempotencyKey: STR }, ['lineId', 'idempotencyKey']),
      (ctx, input) => linkBillLine(ctx, as(input)),
    ),
    ctxAction(
      'import_vendor_bills',
      'write:correctable:internal',
      'Importiere Kreditorenrechnungen aus einer CSV-Tabelle (D237, kr-io-import): a header row with supplier (name or id), invoice_number, bill_date, due_date, amount (gross, decimal point) or amount_minor, currency, tax_code (an input code or none, required), account (the expense account number), text. preview:true answers what would be imported and why each other row is not, and writes nothing; without it every importable row becomes a DRAFT through create_vendor_bill (nothing posts). A row whose supplier already has that invoice number is skipped (bills.import_duplicate = skip) or refuses the import (refuse), so a re-import adds nothing; a row that only looks like an earlier bill is imported and names it in possibleDuplicates.',
      ctxSchema({ csv: STR, preview: BOOL, idempotencyKey: STR }, ['csv', 'idempotencyKey']),
      (ctx, input) => importVendorBills(ctx, as(input)),
    ),
    // D237 (US-A17.20): the recurring supplier bill.
    ctxAction(
      'create_bill_series',
      'write:correctable:internal',
      'Lege eine wiederkehrende Kreditorenrechnung an (D237, kr-rec-series): rent, leasing, a subscription. vendorId, title, amountMinor (gross), taxCode (an input code, or none on purpose: a missing one is needs_tax_code), expenseAccountId, cadence (monthly, quarterly, yearly), startDate, optional dayOfMonth (1 to 28), dueDays (default 30), endDate, currency, costCenterId, and a fixed paymentReferenceKind with paymentReference (a landlord\'s QRR, kept as is). Writes the template; run_due_bill_series drafts the periods.',
      ctxSchema({ vendorId: STR, title: STR, amountMinor: INT, taxCode: STR, expenseAccountId: ACCOUNT_REF, cadence: STR, dayOfMonth: INT, dueDays: INT, startDate: STR, endDate: STR, currency: STR, costCenterId: STR, paymentReferenceKind: STR, paymentReference: STR, idempotencyKey: STR }, ['vendorId', 'title', 'amountMinor', 'taxCode', 'expenseAccountId', 'cadence', 'startDate', 'idempotencyKey']),
      (ctx, input) => createBillSeries(ctx, as(input)),
    ),
    ctxAction(
      'pause_bill_series',
      'write:reversible:internal',
      'Pausiere eine wiederkehrende Kreditorenrechnung oder nimm sie wieder auf (D237, kr-rec-catchup): pause:true stops the drafting; pause:false resumes it, and the periods that fell into the pause follow bills.recurring_catch_up (ask by default: they wait for resolve_bill_series_missed). No ledger effect.',
      ctxSchema({ billSeriesId: STR, pause: BOOL, idempotencyKey: STR }, ['billSeriesId', 'pause', 'idempotencyKey']),
      (ctx, input) => pauseBillSeries(ctx, as(input)),
    ),
    ctxAction(
      'run_due_bill_series',
      'write:correctable:books',
      'Erstelle die fälligen wiederkehrenden Kreditorenrechnungen (D237, kr-rec-series, kr-rec-lead): every period of an active series dated up to today plus bills.recurring_lead_days becomes a draft (bills.recurring_mode = draft) or a posted bill (post, human-only), through the same checks a typed bill passes; each period is written once, whatever runs it. When more periods of one series are due at once than bills.recurring_backlog_limit (24; 0 is no limit), the newest dated up to today is made (and what the lead days bring after it), the older ones wait for resolve_bill_series_missed, the periods of a pause under bills.recurring_catch_up = all included. Under bills.recurring_auto = on the scheduler runs this by itself. Answers what it made, what a check refused (kept on the series and in Pendenzen until a run makes it), and the periods that wait.',
      ctxSchema({ idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => runDueBillSeries(ctx, as(input)),
    ),
    ctxAction(
      'resolve_bill_series_missed',
      'write:correctable:books',
      'Entscheide die wartenden Perioden einer Serie (D237, kr-rec-catchup), those a pause skipped and those past bills.recurring_backlog_limit: decision = draft makes their bills now (dated on their own periods), skip records them skipped. Refused nothing_missed when none waits.',
      ctxSchema({ billSeriesId: STR, decision: STR, idempotencyKey: STR }, ['billSeriesId', 'decision', 'idempotencyKey']),
      (ctx, input) => resolveBillSeriesMissed(ctx, as(input)),
    ),
    ctxAction(
      'list_bill_series',
      'read',
      'Die wiederkehrenden Kreditorenrechnungen (D237): each series with its template, status, every period written (drafted, posted, skipped, with its bill), the periods that wait for a decision (missedWaiting) and what the last run could not make (refused).',
      ctxSchema({ status: STR }),
      (ctx, input) => listBillSeries(ctx, as(input)),
    ),
    // D237 (US-A17.23 to US-A17.25): the Kreditoren reads.
    ctxAction(
      'vendor_aging',
      'read',
      'Die Fälligkeitsliste der Kreditoren je Lieferant (D237, kr-rep-aging): each supplier\'s open bills in base currency, every bill in exactly one column: not yet due (notDueMinor) or the A16 aging bucket of its days overdue (the first bucket starts at 1 day), with the supplier total and the total of each column (columnTotals); vendorId narrows to one supplier; asOf (default today; a future date is invalid_input) answers the bills, their open amounts and ages as they stood on that day. Without vendorId it also names the way to account 2000: totalMinor less openCreditMinor (supplier credits not set off), notOnDayMinor (bills dated after the day, and bookings of that day reversed only later) and onAccountMinor (money paid without a bill, less what came back), plus settlementDifferenceMinor (an exchange difference with its reason known) and revaluationMinor (the valuation of foreign currency) is payablesBalanceMinor, and reconciled says whether it ties.',
      ctxSchema({ vendorId: STR, asOf: STR }),
      (ctx, input) => vendorAging(ctx, as(input)),
    ),
    ctxAction(
      'vendor_spend',
      'read',
      'Ausgaben je Lieferant (D237, kr-rep-spend): the posted bills between from and to per supplier and month, net and gross in the base currency, supplier credits subtracted; vendorId narrows to one supplier.',
      ctxSchema({ from: STR, to: STR, vendorId: STR }, ['from', 'to']),
      (ctx, input) => vendorSpend(ctx, as(input)),
    ),
    ctxAction(
      'vendor_statement',
      'read',
      'Die offenen Posten eines Lieferanten an einem Stichtag (D237, kr-rep-statement), for a Saldobestätigung: each bill open at asOf (default today; a future date is invalid_input) with its open amount at that date (a bill voided by then stands with gross 0 at what a payment reversed on a later day still holds against it), the open credits and money paid on account as negatives (kind credit, on_account), and the balance per currency, which ties to account 2000. prepayments lists the Anzahlungen still open on that day: they sit on their own account and are not in the balance.',
      ctxSchema({ vendorId: STR, asOf: STR }, ['vendorId']),
      (ctx, input) => vendorStatement(ctx, as(input)),
    ),
    ctxAction(
      'vendor_vorsteuer',
      'read',
      'Vorsteuer je Lieferant und Code (D237, kr-rep-vorsteuer) for the entries dated from to to, read off the journal in francs, what the input VAT accounts 1170 and 1171 moved (nothing under Saldo): the bills\' postings and corrections, the supplier credits, the uses of an Anzahlung and the Skonto of their payments, each code with its base and tax; what moved there without a code stands under none.',
      ctxSchema({ from: STR, to: STR }, ['from', 'to']),
      (ctx, input) => vendorVorsteuer(ctx, as(input)),
    ),
    ctxAction(
      'export_vendor_bills',
      'read',
      'Exportiere Kreditorenrechnungen oder ihre Zahlungen als CSV (D237, kr-io-export): what = bills (default) or payments, from and to bound the bill or payment date. Locale-neutral: integers in minor units with the currency, never 1\'234.50; a header-only file when there is nothing. openAsOf (YYYY-MM-DD) exports that day: the bills open on it with what was open (open_minor, base_open_minor), or the payments dated up to it, the day in the filename. Answers the csv text and a filename; writes nothing.',
      ctxSchema({ from: STR, to: STR, what: STR, openAsOf: STR }),
      (ctx, input) => exportVendorBills(ctx, as(input)),
    ),
    ctxAction(
      'suggest_vendor_bill_coding',
      'read',
      'Schlage Konto und MWST-Code für eine neue Rechnung eines Lieferanten vor (D237, kr-agent-coding): the account, VAT code and cost centre of the supplier\'s last posted bill (its corrected coding when it was corrected), a proposal the person sees and posts; none for a first bill, an archived account or an inactive code. bills.coding_suggest = off answers none.',
      ctxSchema({ vendorId: STR }, ['vendorId']),
      (ctx, input) => suggestVendorBillCoding(ctx, as(input)),
    ),
  ];
}
