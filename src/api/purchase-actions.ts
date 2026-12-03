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
  correctVendorBillVat,
  getVendorBillHistory,
  createVendorCredit,
  postVendorCredit,
  applyVendorCredit,
  refundVendorCredit,
  voidVendorCredit,
  listVendorCredits,
  getVendorCredit,
  createSupplierPrepayment,
  applySupplierPrepayment,
  refundSupplierPrepayment,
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
import { withAttach } from '../core/files/index.js';
import { attachable } from './chat-belege-actions.js';
import type { ActionKind } from './actionKind.js';
// N01 US-N01.1: the expense account takes an id or its number, resolved at the registry input boundary.
import { ACCOUNT_REF } from './input-boundary.js';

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
          text: STR, amountMinor: INT, quantity: { type: 'number' }, unitPriceMinor: INT, taxCode: STR, accountId: STR, costCenterId: STR, projectId: STR, itemId: STR, kind: STR,
          splits: { type: 'array', items: { type: 'object', properties: { costCenterId: STR, projectId: STR, percent: { type: 'number' }, amountMinor: INT } } },
        },
      },
    },
    idempotencyKey: STR,
    // N02 (D183): the receipts to link to the vendor bill in the same transaction.
    attach: { type: 'array' },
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
  const capture = captureFields(h);

  return [
    attachable(ctxAction(
      'create_vendor_bill',
      'write:correctable:internal',
      'Erfasse eine Kreditorenrechnung als Entwurf (a draft vendor bill: no posting, no ledger effect). amountMinor is integer Rappen and is the GROSS on the paper bill unless amountIsGross is false; taxCode is an input-side code (VST-M, VST-I, BEZUG, IMPORT) or absent for a vendor that charges no MWST. projectId tags the purchase to a B00 project for the B03 Projekterfolg (a reporting dimension like costCenterId: it prices nothing and appears on no journal leg). This is the agent path (P8): draft first, then post_vendor_bill as a separate, deliberate step. attach: [{fileId} | {sourcePath}] links each receipt to the bill in the same transaction (sourcePath: a PDF or image under files.source_roots, local TILL only; a receipt that already evidences a live booking refuses receipt_already_booked naming the holders unless a person passes bookAgain (D204: overrideReason optional), files.duplicate_beleg; an agent call is proposed instead); with attach the call is governed by the stricter of its own dial and files_link\'s.',
      ctxSchema(capture, CAPTURE_REQUIRED),
      (ctx, input, deps) => withAttach(ctx, deps.localFiles, 'create_vendor_bill', input, () => createVendorBill(ctx, as(input)), billOf),
    ), 'create_vendor_bill'),
    // N01 US-N01.3 (D158): a governed seat's expense is screened like a direct call BEFORE it is drafted
    // (`prevalidateRecordExpense`: the capture checks, the rate, and the posting through A02's preview), so
    // an expense the verb would refuse is refused at once and never queued as a Vorschlag.
    attachable(withPrevalidate(ctxAction(
      'record_expense',
      'write:correctable:books',
      'Capture AND post a supplier bill or expense in one step (the human default): the same input as create_vendor_bill, composed with post_vendor_bill in ONE transaction, so a refused posting leaves no draft behind. Posts the expense or asset net plus 1170/1171 Vorsteuer against 2000 Kreditoren gross, stamping the §H-VAT-TRACE the MWST-Abrechnung reads. Under the Saldo method (MWSTG Art. 37) nothing is separately reclaimed and the expense books gross: the result says so with vorsteuerDeductible:false. expenseAccountId takes the account id or its number (6500). An agent seat whose expense is drafted is refused at draft time with exactly the refusals a direct call gets. attach: [{fileId} | {sourcePath}] links each receipt to the bill in the same transaction, exactly as on create_vendor_bill.',
      ctxSchema(capture, CAPTURE_REQUIRED),
      (ctx, input, deps) => withAttach(ctx, deps.localFiles, 'record_expense', input, () => recordExpense(ctx, as(input)), billOf),
    ), (ctx, input) => prevalidateRecordExpense(ctx, as(input))), 'record_expense'),
    ctxAction(
      'post_vendor_bill',
      'write:correctable:books',
      'Post an existing draft bill to the ledger (bucht die Kreditorenrechnung). The figures are recomputed from the stored input at the supply date, so a draft that sat across a rate change or a VAT-method change books what is correct now rather than what a stale preview cached. Refuses already_posted with the entry the bill already carries, and period_locked when the bill date falls in a locked period.',
      ctxSchema({ vendorBillId: STR, idempotencyKey: STR }, ['vendorBillId', 'idempotencyKey']),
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
      'Storniere eine Kreditorenrechnung: posts the faithful reversing entry (OR 957a) and flips the bill to void. Never deletes and never edits the original. A DRAFT is simply retired (nothing was booked, so nothing is reversed). A bill with any payment against it is refused with already_settled: reverse the payment first, or 2000 Kreditoren silently carries the difference.',
      ctxSchema({ vendorBillId: STR, reason: STR, date: STR, idempotencyKey: STR }, [
        'vendorBillId',
        'idempotencyKey',
      ]),
      (ctx, input) => voidVendorBill(ctx, as(input)),
    ),
    ctxAction(
      'list_vendor_bills',
      'read',
      'Die Kreditoren: every vendor bill with its open amount, due date, days overdue and aging bucket, plus the tie-back to account 2000. `reconciled` compares two independent derivations (the bills and their allocations against the posted balance of 2000), so a movement A17 does not model shows up as a stated difference rather than as a silently wrong total. status filters the lifecycle (draft/posted/void); settlementStatus filters the derived payment state (unpaid/partly_paid/paid). savedViewId applies a G00 saved view underneath the explicit filters. D237: q searches every bill on the server (supplier invoice number, payment reference, title, id, supplier name, and the gross when the term reads as an amount); minAmountMinor keeps bills whose gross is at least that many minor units; truncated says the list stopped at its ceiling.',
      ctxSchema({ status: STR, settlementStatus: STR, vendorId: STR, from: STR, to: STR, savedViewId: STR, q: STR, minAmountMinor: INT }),
      (ctx, input) => listVendorBills(ctx, as(input)),
    ),
    ctxAction(
      'get_vendor_bill',
      'read',
      'Read one vendor bill: its figures and stored input-VAT trace, the journal entry it posted (and the reversal when it has one), its derived settlement status and open amount, and every payment that touched it.',
      ctxSchema({ vendorBillId: STR }, ['vendorBillId']),
      (ctx, input) => getVendorBill(ctx, as(input)),
    ),
    // D237 (area 07 Kreditoren und Zahlungen): edit a draft, correct a reference, hold, write off a
    // carried-forward bill.
    ctxAction(
      'update_vendor_bill_draft',
      'write:correctable:internal',
      'Edit a draft vendor bill in place (Entwurf ändern, D237), instead of voiding it and capturing it again: any field create_vendor_bill takes (not the receipt, attach_receipt owns it); what is not given keeps its value. The merged bill passes every check a new one does (needs_tax_code, the code side, the figures from A06). A posted or void bill is refused not_a_draft. No ledger effect.',
      ctxSchema({ ...capture, vendorBillId: STR }, ['vendorBillId', 'idempotencyKey']),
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
      'set_vendor_bill_hold',
      'write:reversible:internal',
      'Sperre eine Kreditorenrechnung für Zahlungen oder gib sie frei (D237): hold:true with a reason keeps the bill out of every payment run (bill_on_hold) and list_payable shows it held; hold:false releases it. A bill in a live run is refused in_payment_run. No ledger effect.',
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
    // D237 (US-A17.17): the second person on a bill above bills.approval_threshold_minor.
    ctxAction(
      'approve_vendor_bill',
      'write:correctable:books',
      'Gib eine Kreditorenrechnung frei und buche sie (D237, kr-appr-threshold): a person other than the one who drafted it approves the draft, and the approval posts it through the same path as post_vendor_bill. Above bills.approval_threshold_minor (off by default) this is the ONLY way a bill posts: post_vendor_bill and record_expense are refused needs_approval. The drafter is refused approval_by_drafter; a governed seat is refused person_only.',
      ctxSchema({ vendorBillId: STR, idempotencyKey: STR }, ['vendorBillId', 'idempotencyKey']),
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
      'Buche eine gebuchte Kreditorenrechnung auf ein anderes Konto oder eine andere Kostenstelle um (D237), auch wenn sie schon bezahlt ist: ONE reclassification entry at date (default today, a closed period is period_locked) moves the expense leg from the current account to expenseAccountId and/or costCenterId (null clears it). Kreditoren 2000 and the Vorsteuer are untouched and the VAT code never changes here (correct_vendor_bill_vat owns it). The bill keeps its posting and shows the new coding (corrected:true); a void reverses the posting and every correction. A project change is refused (project costing reads the bill itself). reason is recorded.',
      ctxSchema({ vendorBillId: STR, expenseAccountId: ACCOUNT_REF, costCenterId: STR, date: STR, reason: STR, idempotencyKey: STR }, ['vendorBillId', 'idempotencyKey']),
      (ctx, input) => reclassifyVendorBill(ctx, as(input)),
    ),
    ctxAction(
      'correct_vendor_bill_vat',
      'write:correctable:books',
      'Korrigiere den MWST-Code einer gebuchten, auch bezahlten Kreditorenrechnung (D237): ONE correction entry at date (default today, so the Vorsteuer correction lands in the open period, never in a filed one) reverses the bill\'s booked expense and Vorsteuer legs and books the new code\'s legs on the SAME gross; Kreditoren 2000 is untouched. taxCode is an input-side code or none; an output code is needs_input_tax_code; the current code is invalid_input; a code that would change what the supplier is owed (Bezugsteuer, import) is changes_payable. Answers the Vorsteuer delta. reason is recorded.',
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
      'Erfasse eine Lieferantengutschrift als Entwurf (A49, D237): amountMinor is the credit note\'s gross; correctsBillId names the bill it corrects and then defaults the supplier, the VAT code and the account (bills.credit_account: the bill\'s own account or 4900); without a bill, vendorId, taxCode (an input code, or none on purpose) and expenseAccountId are needed. A credit above the corrected bill is invalid_input; an output code is needs_input_tax_code; a currency other than the book\'s is unsupported (an open point). No ledger effect until post_vendor_credit.',
      ctxSchema({ vendorId: STR, creditDate: STR, amountMinor: INT, correctsBillId: STR, taxCode: STR, expenseAccountId: ACCOUNT_REF, currency: STR, vendorReference: STR, text: STR, idempotencyKey: STR }, ['creditDate', 'amountMinor', 'idempotencyKey']),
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
      'Verrechne eine Lieferantengutschrift mit offenen Rechnungen desselben Lieferanten (A49, D237): applications:[{vendorBillId, amountMinor}], each at most the bill\'s and the credit\'s open amount, same supplier and currency. No entry (both sit on 2000): each bill\'s open amount falls and its status derives part-paid or paid; the credit\'s open amount falls. A bill in a live payment run is refused in_payment_run. Voiding the credit releases its applications.',
      ctxSchema({ vendorCreditId: STR, applications: { type: 'array', items: { type: 'object', properties: { vendorBillId: STR, amountMinor: INT } } }, date: STR, idempotencyKey: STR }, ['vendorCreditId', 'applications', 'idempotencyKey']),
      (ctx, input) => applyVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'refund_vendor_credit',
      'write:correctable:books',
      'Buche die Rückzahlung einer Lieferantengutschrift (A49, D237): the supplier paid the credit back: debit bankAccountId (the ledger bank account, 1020 say) and credit 2000 Kreditoren amountMinor at date, at most the credit\'s open amount; a part refund keeps the rest open. A reversed refund entry reopens the credit.',
      ctxSchema({ vendorCreditId: STR, amountMinor: INT, bankAccountId: ACCOUNT_REF, date: STR, idempotencyKey: STR }, ['vendorCreditId', 'amountMinor', 'bankAccountId', 'date', 'idempotencyKey']),
      (ctx, input) => refundVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'void_vendor_credit',
      'write:correctable:books',
      'Storniere eine Lieferantengutschrift (A49, D237): a draft is retired; a posted credit is reversed by a correcting entry at date (default today) and every set-off against a bill is released, so those bills reopen. A refunded credit is refused already_refunded.',
      ctxSchema({ vendorCreditId: STR, date: STR, reason: STR, idempotencyKey: STR }, ['vendorCreditId', 'idempotencyKey']),
      (ctx, input) => voidVendorCredit(ctx, as(input)),
    ),
    ctxAction(
      'list_vendor_credits',
      'read',
      'Die Lieferantengutschriften (A49, D237): each credit with its gross, code, status, applied, refunded and open amount and its set-offs; vendorId narrows to one supplier (over the merge identity), status to draft, posted or void, openOnly:true to credits with an open amount.',
      ctxSchema({ vendorId: STR, status: STR, openOnly: BOOL }),
      (ctx, input) => listVendorCredits(ctx, as(input)),
    ),
    ctxAction(
      'get_vendor_credit',
      'read',
      'Read one supplier credit note (A49, D237): its figures, its posting and reversal entries, its set-offs against bills and its open amount.',
      ctxSchema({ vendorCreditId: STR }, ['vendorCreditId']),
      (ctx, input) => getVendorCredit(ctx, as(input)),
    ),
    // A47 (D237): the Anzahlung to a supplier on 1190, its set-off against a bill, its refund.
    ctxAction(
      'create_supplier_prepayment',
      'write:correctable:books',
      'Leiste eine Anzahlung an einen Lieferanten (A47, D237): books debit the prepayment account (bank.anzahlung_supplier_account, 1190 by default) and credit bankAccountId (the ledger bank account, 1020 say) amountMinor at date, and records it on the supplier with an optional purchaseOrderId (required under bills.prepayment_required_link = order), so 1190 has an owner. A non-vendor is needs_vendor; a closed period is period_locked. Book currency.',
      ctxSchema({ vendorId: STR, amountMinor: INT, date: STR, bankAccountId: ACCOUNT_REF, purchaseOrderId: STR, text: STR, idempotencyKey: STR }, ['vendorId', 'amountMinor', 'date', 'bankAccountId', 'idempotencyKey']),
      (ctx, input) => createSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'apply_supplier_prepayment',
      'write:correctable:books',
      'Verrechne eine Anzahlung mit der Rechnung des Lieferanten (A47, D237): debit 2000 Kreditoren and credit 1190 amountMinor (at most the bill\'s and the Anzahlung\'s open amount, same supplier and currency) at date; the bill\'s open amount falls and its status derives. The Vorsteuer is not booked again (it is claimed on the bill). A bill in a live payment run is in_payment_run. Undo: reverse that entry (reverse_entry); the set-off then stops counting.',
      ctxSchema({ supplierPrepaymentId: STR, vendorBillId: STR, amountMinor: INT, date: STR, idempotencyKey: STR }, ['supplierPrepaymentId', 'vendorBillId', 'amountMinor', 'idempotencyKey']),
      (ctx, input) => applySupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'refund_supplier_prepayment',
      'write:correctable:books',
      'Buche die Rückzahlung einer Anzahlung (A47, D237): the supplier did not deliver and paid back: debit bankAccountId, credit 1190 amountMinor at date, at most the open amount; a part refund keeps the rest open. Undo: reverse that entry.',
      ctxSchema({ supplierPrepaymentId: STR, amountMinor: INT, bankAccountId: ACCOUNT_REF, date: STR, idempotencyKey: STR }, ['supplierPrepaymentId', 'amountMinor', 'bankAccountId', 'date', 'idempotencyKey']),
      (ctx, input) => refundSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'void_supplier_prepayment',
      'write:correctable:books',
      'Storniere eine Anzahlung (A47, D237), recorded in error: its posting is reversed at date (default today). One that was set off or refunded is already_settled: reverse those entries first.',
      ctxSchema({ supplierPrepaymentId: STR, date: STR, idempotencyKey: STR }, ['supplierPrepaymentId', 'idempotencyKey']),
      (ctx, input) => voidSupplierPrepayment(ctx, as(input)),
    ),
    ctxAction(
      'list_supplier_prepayments',
      'read',
      'Die Anzahlungen an Lieferanten (A47, D237): each with amount, set-offs, refunds and open amount, and the open total that 1190 should hold; vendorId narrows to one supplier, openOnly:true to open ones.',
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
      'Importiere Kreditorenrechnungen aus einer CSV-Tabelle (D237, kr-io-import): a header row with supplier (name or id), invoice_number, bill_date, due_date, amount (gross, decimal point) or amount_minor, currency, tax_code (an input code or none, required), account (the expense account number), text. preview:true answers what would be imported and why each other row is not, and writes nothing; without it every importable row becomes a DRAFT through create_vendor_bill (nothing posts). A row whose supplier already has that invoice number is skipped (bills.import_duplicate = skip) or refuses the import (refuse), so a re-import adds nothing.',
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
      'Erstelle die fälligen wiederkehrenden Kreditorenrechnungen (D237, kr-rec-series, kr-rec-lead): every period of an active series dated up to today plus bills.recurring_lead_days becomes a draft (bills.recurring_mode = draft) or a posted bill (post, human-only), through the same checks a typed bill passes; each period is written once, whatever runs it. Answers what it made, what a check refused, and the periods a pause left waiting.',
      ctxSchema({ idempotencyKey: STR }, ['idempotencyKey']),
      (ctx, input) => runDueBillSeries(ctx, as(input)),
    ),
    ctxAction(
      'resolve_bill_series_missed',
      'write:correctable:books',
      'Entscheide die verpassten Perioden einer pausierten Serie (D237, kr-rec-catchup): decision = draft makes their bills now (dated on their own periods), skip records them skipped. Refused nothing_missed when none waits.',
      ctxSchema({ billSeriesId: STR, decision: STR, idempotencyKey: STR }, ['billSeriesId', 'decision', 'idempotencyKey']),
      (ctx, input) => resolveBillSeriesMissed(ctx, as(input)),
    ),
    ctxAction(
      'list_bill_series',
      'read',
      'Die wiederkehrenden Kreditorenrechnungen (D237): each series with its template, status, every period written (drafted, posted, skipped, with its bill) and the periods a pause left waiting.',
      ctxSchema({ status: STR }),
      (ctx, input) => listBillSeries(ctx, as(input)),
    ),
    // D237 (US-A17.23 to US-A17.25): the Kreditoren reads.
    ctxAction(
      'vendor_aging',
      'read',
      'Die Fälligkeitsliste der Kreditoren je Lieferant (D237, kr-rep-aging): each supplier\'s open bills in the A16 aging buckets, base currency, with the part not yet due on its own and the supplier total; vendorId narrows to one supplier.',
      ctxSchema({ vendorId: STR }),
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
      'Die offenen Posten eines Lieferanten an einem Stichtag (D237, kr-rep-statement), for a Saldobestätigung: each bill open at asOf (default today; a future date is invalid_input) with its open amount at that date, the open credits as negatives, and the balance per currency.',
      ctxSchema({ vendorId: STR, asOf: STR }, ['vendorId']),
      (ctx, input) => vendorStatement(ctx, as(input)),
    ),
    ctxAction(
      'vendor_vorsteuer',
      'read',
      'Vorsteuer je Lieferant und Code (D237, kr-rep-vorsteuer) for the entries dated from to to, read off the journal as A07 files it: the bills\' postings and corrections, the supplier credits and the Skonto of their payments, each code with its base and tax.',
      ctxSchema({ from: STR, to: STR }, ['from', 'to']),
      (ctx, input) => vendorVorsteuer(ctx, as(input)),
    ),
    ctxAction(
      'export_vendor_bills',
      'read',
      'Exportiere Kreditorenrechnungen oder ihre Zahlungen als CSV (D237, kr-io-export): what = bills (default) or payments, from and to bound the bill or payment date. Locale-neutral: integers in minor units with the currency, never 1\'234.50; a header-only file when there is nothing. Answers the csv text and a filename; writes nothing.',
      ctxSchema({ from: STR, to: STR, what: STR }),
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
