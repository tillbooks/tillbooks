/**
 * A14, the payment verb surface: settlement reachable from every shipped face.
 *
 * Nine verbs, of which THREE are read-only planning calls. That matters more than the count: an
 * agent can establish the whole settlement (which open items, which amounts, which legs) before it
 * commits to anything, and a human sees the identical figures because both faces render the same
 * two read models. `suggest_payment_matches` and `preview_payment` are the read halves of
 * `record_payment`, and nothing about them can write.
 *
 * ONE NAMING RULE binds both faces, the way "Ausstellen" binds them for issuing. The Studio's word
 * for committing a payment is **buchen** and this file's descriptions say "posts"; the word for a
 * correction is **stornieren** and `reverse_payment` says "reverses", never "deletes". A tool
 * description is the only thing an agent has to choose a verb with, so it uses the product's own
 * vocabulary: a customer credit is a **Guthaben** and writing off a residual is an **Ausbuchung**,
 * never "on-account" and never "Abschreibung" (which is depreciation, H03/H04's word).
 *
 * EXPLICIT INTENT (owner decision P9) is on the wire, not in the GUI. Every write requires its own
 * `intent` token, so an agent states deliberately that it means to move money and cannot reach a
 * posting through a preview or by reusing another verb's token. The Studio's confirmation dialog and
 * its "nicht mehr anzeigen" checkbox are one PRESENTATION of that intent: suppressing the dialog
 * changes what a person sees and never what the contract requires.
 *
 * Defined here rather than inline in `registry.ts` for the reason §H-FX established: the registry is
 * the one append-only tool list and several agents append to it at once, so the smaller the hunk the
 * cheaper the merge. The helpers arrive as a parameter to keep the module graph acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { VAT_REPORTED } from '../core/vat/measuredBack.js';
import {
  duplicatePaymentCheck,
  recordPaymentAsked,
  paymentProposalRefusal,
  paymentProposalReasonFor,
  allocatePaymentAsked,
  allocationProposalRefusal,
  reversePayment,
  releasePaymentAllocation,
  releaseProposalRefusal,
  previewPayment,
  suggestPaymentMatches,
  getPayment,
  listPayments,
  setWriteOffThreshold,
  PAYMENT_INTENTS,
} from '../core/payments/index.js';
import type { ActionKind } from './actionKind.js';

export interface PaymentActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  /** US-A14.25, .28, .29: the reason is asked for before an agent's call becomes a proposal. */
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
}

/**
 * US-A14.29: the proposal of a payment with a reason carries the earlier payments the reason was given for, judged and read
 * inside the transaction that files it, so the approval can tell one that came later.
 */
function keepingReasonFor(def: ActionDef): ActionDef {
  def.prepareDraft = (_deps, ctx, input) => ({
    stage: () => {
      const refused = paymentProposalRefusal(ctx, input as never, duplicatePaymentCheck);
      if (refused !== undefined && !refused.ok) return { refusal: refused };
      const reasonFor = paymentProposalReasonFor(ctx, input as never);
      return { payload: reasonFor === undefined ? input : { ...input, duplicateReasonFor: reasonFor } };
    },
    settle: () => undefined,
  });
  return def;
}

export function paymentActions(h: PaymentActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT } = h;

  /**
   * One allocation: what it settles on the document, what cash it consumes, and the two reductions.
   *
   * `dunningItemId` names a BOOKED A15 Mahngebühr (a `dunning_item` row) rather than the invoice it
   * rides, and implies `targetKind: 'dunning_fee'` exactly the way `vendorBillId` implies
   * `'vendor_bill'`. It settles alongside a `documentId` allocation in the SAME call, one payment
   * closing invoice-then-fee.
   */
  const ALLOCATIONS = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        documentId: STR,
        vendorBillId: STR,
        dunningItemId: STR,
        targetKind: STR,
        targetId: STR,
        amountMinor: INT,
        paymentAmountMinor: INT,
        skontoMinor: INT,
        skontoReason: STR,
        // US-A14.30: the one account a customer's whole Skonto books on, the answer to skonto_account_needs_decision; needs skontoReason.
        skontoAccountId: STR,
        writeOffMinor: INT,
        // US-A14.13: the fee the payer's bank deducted (Bankspesen), settled like a write-off.
        feeMinor: INT,
        // D342: our own bank's charge beside a supplier bill; it left with the payment and settles nothing.
        bankChargeMinor: INT,
        // D249: cash received on a written-off amount (a recovery); it re-declares the VAT the write-off released.
        recoveryMinor: INT,
        // D249 per-call overrides (D172), each with writeOffReason: 'none' books the correction without VAT;
        // 'declare' (a recovery) re-declares a 'none' write-off; writeOffNetAccountId books the net on a class-3 account.
        writeOffVat: STR,
        writeOffNetAccountId: STR,
        writeOffReason: STR,
        // W23: how the VAT of an invoice taken over was reported before TILL; only on its write-off or Skonto.
        vatReported: { type: 'string', enum: [...VAT_REPORTED] },
        vatReportedSaldoRateBp: INT,
      },
      required: ['amountMinor'],
    },
  } as const;

  // `allocate_payment` posts nothing, so it takes neither a recovery nor a VAT override (D249, code critic F8):
  // its schema advertises only what it accepts.
  const { recoveryMinor: _r, bankChargeMinor: _b, writeOffVat: _v, writeOffNetAccountId: _n, writeOffReason: _w, vatReported: _q, vatReportedSaldoRateBp: _s, ...ALLOCATE_ITEM } = ALLOCATIONS.items.properties;
  const ALLOCATE_ALLOCATIONS = { type: 'array', items: { ...ALLOCATIONS.items, properties: ALLOCATE_ITEM } } as const;

  // What the caller showed as open, per named document; absent, nothing is judged against it.
  const SEEN_OPEN = {
    type: 'array',
    items: { type: 'object', properties: { documentId: STR, seenOpenMinor: INT, seenUnassignedMinor: INT }, required: ['documentId', 'seenOpenMinor'] },
  } as const;

  const MONEY_SIDE = {
    direction: STR,
    date: STR,
    amountMinor: INT,
    currency: STR,
    fxRate: STR,
    bankAccountId: STR,
    counterpartyKind: STR,
    counterpartyId: STR,
    reference: STR,
    allocations: ALLOCATIONS,
    onAccountMinor: INT,
    // US-A14.11: `guthaben` (default) or `anzahlung` (a prepayment; receipt VAT under bank.anzahlung_vat).
    onAccountKind: STR,
    source: STR,
    // US-A14.29: why this payment is right although it looks typed twice (payments.duplicate_check = ask_reason).
    duplicateReason: STR,
    seenOpen: SEEN_OPEN,
  } as const;

  const REASON_FOR = { type: 'array', items: STR, description: 'The paymentIds of the warning the reason was given for.' } as const;
  const SEEN = { type: 'array', items: { type: 'object', properties: { currency: STR, overMinor: INT }, required: ['currency', 'overMinor'] } } as const;

  return [
    ctxAction(
      'preview_payment',
      'read',
      `Preview exactly what a payment would post, without writing anything: the remainder still to allocate, each document's resulting open amount and status, the Skonto VAT split, the Ist-timing paid-portion VAT, the currency conversion with its realised difference, and the journal legs with account numbers and labels. Call this before record_payment so the figures a human sees and the figures the ledger books are the same figures. Pass seenOpen as record_payment takes it to learn whether those amounts still hold (error open_amount_changed) and to get after: what is missing on the named documents, what becomes a Guthaben, and what the customer still owes. warnings names what is worth a second look and blocks nothing: payment_maybe_duplicate lists earlier payments of the same amount from the same customer (payments.duplicate_check; paymentIds names all of them, payments spells out five), and never for an assignment: name the parked payment as paymentId, as allocate_payment does, with duplicateReason and duplicateReasonFor as record_payment takes them, error says what the write would refuse; skonto_above_check a Skonto that takes more of the invoice than payments.skonto_check_percent. It takes no intent and can never post. US-A14.25: paying a customer back more than they have with us carries a warning refund_over_credit per currency (refundMinor, creditMinor, overMinor, heldMinor, dueInvoices taken off, laterInvoices only named, each credited when the credit note is on that invoice), the figures it comes from (figures), what is still missing on the credited invoices (missingMinor) and where that money may be (likely: an open bank line or a receipt booked on another customer over exactly that amount; offered, never booked).`,
      ctxSchema({ ...MONEY_SIDE, duplicateReasonFor: REASON_FOR, overrideHold: { type: 'boolean', description: 'D172: book this payment although a bill in it is on hold (bill_on_hold, vendor_on_hold). Needs the pay right; kept with the bill.' }, overrideHoldReason: { ...STR, description: 'Why the held bill is paid all the same. Needed only where bills.hold_reason = typed; kept when given.' }, paymentId: { ...STR, description: 'Only to preview allocate_payment: the parked payment it assigns.' } }, ['direction', 'date', 'amountMinor', 'bankAccountId']),
      (ctx, input) => previewPayment(ctx, input as never, duplicatePaymentCheck),
    ),
    ctxAction(
      'suggest_payment_matches',
      'read',
      `Rank the open items a payment might settle, with the reason in words: reference matches, amount and customer match, or amount close. A QR or Creditor Reference whose check digit fails is reported as a typo and never ranked as a match, and a candidate that fits no tier carries no reason at all. This is the same read model the Studio's candidate list renders. With an amount and a counterparty and no reference that names an invoice, it also proposes how to distribute the payment (\`distribution\`, Rest verteilen): oldest due first, a booked Mahngebühr before or after its invoice by the setting payments.fees_first. When you know which invoices money received is for, name them in documentIds (incoming only): \`settlement\` then holds the exact allocations preview_payment and record_payment take (a booked Mahngebühr included, open credit notes deducted), what is still due, what would be parked as a Guthaben and what would stay open. A named item that takes no money is a refusal, documents_not_payable, saying which one and why (paid with the day, reversed, credited). bankAccount: true also answers the account to start with, or null. When ONE invoice is paid short, rest says what the missing part is: open (default), skonto, bank_fee or write_off; restOptions lists the ones that can be booked.`,
      ctxSchema({ amountMinor: INT, reference: STR, counterpartyId: STR, direction: STR, currency: STR, documentIds: { type: 'array', items: STR }, rest: STR, date: { ...STR, description: 'With documentIds: the day the payment will carry (default: today). A Skonto is worked out as on that day.' }, bankAccount: { type: 'boolean' } }),
      (ctx, input) => suggestPaymentMatches(ctx, input as never),
    ),
    keepingReasonFor(withPrevalidate(ctxAction(
      'record_payment',
      'write:correctable:books',
      `Record an incoming or outgoing payment and post its balanced entry (bucht eine Zahlung). Allocates across one or several open items with partial amounts, Skonto, an Ausbuchung of a small residual (on an invoice taken over from another program state vatReported beside a Skonto or an Ausbuchung, how its VAT was reported before TILL: ask the person, never guess) and Bankspesen the payer's bank deducted (feeMinor); an outgoing payment may carry our own bank's charge beside a supplier bill (bankChargeMinor per allocation, in the payment's currency, part of the cash and never of the settlement; refused bank_charge_off while the setting payments.supplier_bank_charge is off, the default); any remainder is parked as a Guthaben for its counterparty, or as an Anzahlung (onAccountKind='anzahlung', which books the receipt VAT when bank.anzahlung_vat is on). seenOpen is optional, for money received, and guards against booking one receipt twice: say per named document the open amount you read (payableMinor of list_open_items with worklist: true) and, as seenUnassignedMinor, what you read as received from this customer and not assigned (unassigned of their worklist row in the document's currency, 0 when absent); if somebody booked since, nothing is booked and open_amount_changed names each document with what you saw and what is so. warnings carries what preview_payment warned of; with payments.duplicate_check = ask_reason a payment that looks typed twice is refused duplicate_reason_required until duplicateReason says why both are right (never invent one: ask the person). A reason counts only for the payments it was given for: pass the warning's paymentIds as duplicateReasonFor; without it, or with another one booked since, the call is refused duplicate_payments_changed, naming it (newPaymentIds). A proposal keeps the ones that stood when it was filed and is refused the same way at its approval. Requires intent='${PAYMENT_INTENTS.record}', because money never moves as a side effect. US-A14.25: paying a customer back more than they have with us (open credit notes beyond their own invoice and unallocated money, less money already handed back and invoices due by the payment's date) books and answers the warning refund_over_credit; under the setting payments.refund_over_credit = reason it answers needs_reason until refundReason says why (kept on the payment). expectedRefundOver, optional, is what the person saw as too much ([{currency, overMinor}], an empty list when nothing was): when more would be too much by now, in any currency, the call answers refund_credit_moved and books nothing. D172: a vendor bill on hold (its own hold, papers the supplier owes, or a hold on the supplier under creditor_payments.vendor_hold = honor) is refused bill_on_hold or vendor_on_hold with holdReason; overrideHold:true books this one case for a caller who may pay, and the bill keeps who, when and which hold (overrideHoldReason says why; without it needs_reason where bills.hold_reason = typed, never invent one). A bank line booked onto a bill and a payment run's own settlement are not asked. allocate_payment, which assigns parked money to a bill, is asked the same.`,
      ctxSchema({ ...MONEY_SIDE, duplicateReasonFor: REASON_FOR, refundReason: STR, expectedRefundOver: SEEN, overrideHold: { type: 'boolean', description: 'D172: book this payment although a bill in it is on hold (bill_on_hold, vendor_on_hold). Needs the pay right; kept with the bill.' }, overrideHoldReason: { ...STR, description: 'Why the held bill is paid all the same. Needed only where bills.hold_reason = typed; kept when given.' }, intent: STR, idempotencyKey: STR }, [
        'direction',
        'date',
        'amountMinor',
        'bankAccountId',
        'intent',
        'idempotencyKey',
      ]),
      (ctx, input) => recordPaymentAsked(ctx, input as never, duplicatePaymentCheck),
    ), (ctx, input) => paymentProposalRefusal(ctx, input as never, duplicatePaymentCheck))),
    withPrevalidate(ctxAction(
      'allocate_payment',
      'write:correctable:books',
      `Allocate a parked Guthaben to open items. The money was already booked when the payment arrived, so this posts no entry: it records which open items that money settles. seenOpen works as in record_payment. Requires intent='${PAYMENT_INTENTS.allocate}'. A wrong allocation is taken back with release_payment_allocation. D172: assigning parked money to a vendor bill on hold (its own hold, papers the supplier owes, or a hold on the supplier under creditor_payments.vendor_hold = honor) settles it like a payment and is refused bill_on_hold or vendor_on_hold with holdReason, under both values of bills.hold_stops; overrideHold:true assigns this one case for a caller who may pay (pay, and manage_master_data for a supplier's hold), and the bill keeps who, when and which hold (overrideHoldReason says why; without it needs_reason where bills.hold_reason = typed). preview_payment with paymentId shows the refusal first.`,
      ctxSchema({ paymentId: STR, allocations: ALLOCATE_ALLOCATIONS, seenOpen: SEEN_OPEN, intent: STR, idempotencyKey: STR, overrideHold: { type: 'boolean', description: 'D172: assign although a bill in it is on hold (bill_on_hold, vendor_on_hold). Needs the pay right; kept with the bill.' }, overrideHoldReason: { ...STR, description: 'Why the held bill is settled all the same. Needed only where bills.hold_reason = typed; kept when given.' } }, [
        'paymentId',
        'allocations',
        'intent',
        'idempotencyKey',
      ]),
      (ctx, input) => allocatePaymentAsked(ctx, input as never),
    ), (ctx, input) => allocationProposalRefusal(ctx, input as never)),
    withPrevalidate(ctxAction(
      'release_payment_allocation',
      'write:correctable:books',
      `Take a payment off ONE invoice and leave the money booked (löst eine Zahlung von einer Rechnung): the invoice is open again and the amount becomes the customer's Guthaben, ready for allocate_payment. allocationId is an id of get_payment's allocations, where notReleasable says in advance why one cannot be taken off. It posts no entry, so it is refused release_not_possible (with why and the way out) where the assignment itself booked something: a Skonto, a write-off or its recovery, Bankspesen, a currency difference, VAT on an Anzahlung, or a credit note already paid out; and for supplier bills, reminder fees and refunds. Then reverse_payment is the way. Refused period_locked when the payment's month is closed. reason is kept on the row; payments.release_reason may demand it. Requires intent='${PAYMENT_INTENTS.release}'.`,
      ctxSchema({ allocationId: STR, reason: STR, intent: STR, idempotencyKey: STR }, ['allocationId', 'intent', 'idempotencyKey']),
      (ctx, input) => releasePaymentAllocation(ctx, input as never),
    ), (ctx, input) => releaseProposalRefusal(ctx, input as never)),
    ctxAction(
      'reverse_payment',
      'write:correctable:books',
      `Reverse a payment (storniert eine Zahlung): posts a reversing entry and re-opens every document it settled, except one cancelled since, which stays cancelled. It never deletes, the original entry stays untouched, and a payment is always reversed as a whole. An advance (D240) a reimbursed expense claim still offsets is refused advance_offset_in_claim, naming the claims: reverse the claim first. Requires intent='${PAYMENT_INTENTS.reverse}'.`,
      ctxSchema({ paymentId: STR, date: STR, intent: STR, idempotencyKey: STR }, [
        'paymentId',
        'intent',
        'idempotencyKey',
      ]),
      (ctx, input) => reversePayment(ctx, input as never),
    ),
    ctxAction(
      'get_payment',
      'read',
      'Read one payment: its allocations by document number (notReleasable: why one cannot be taken off its invoice, null when it can; released: true when that document was cancelled since, so the money is no longer used on it), what was taken off (releasedAllocations), its Guthaben, its journal entry, and its reversal when it has one.',
      ctxSchema({ paymentId: STR }, ['paymentId']),
      (ctx, input) => getPayment(ctx, input as never),
    ),
    ctxAction(
      'list_payments',
      'read',
      'List payments, filtered by direction, status, date range, or the document they settled. An allocation whose document was cancelled since carries released: true; with documentId, money that was parked first and assigned afterwards carries assignedLater: true. When a record_payment answer was lost, pass its idempotencyKey: the one payment it booked, or none. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here, so an explicit one always wins.',
      ctxSchema({ direction: STR, status: STR, from: STR, to: STR, documentId: STR, idempotencyKey: STR, savedViewId: STR }),
      (ctx, input) => listPayments(ctx, input as never),
    ),
    ctxAction(
      'set_write_off_threshold',
      'write:reversible:internal',
      'Set the residual below which the Studio may offer a one-click Ausbuchung, in Rappen (default CHF 1.00). It governs the offer only: a larger write-off stays recordable when it is stated deliberately. This is a product setting and not a rounding rule.',
      ctxSchema({ thresholdMinor: INT, idempotencyKey: STR }, ['thresholdMinor', 'idempotencyKey']),
      (ctx, input) => setWriteOffThreshold(ctx, input as never),
    ),
  ];
}
