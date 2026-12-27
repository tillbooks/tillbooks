/**
 * THE DOCUMENT FAMILIES OF THE ONE STATUS DOOR (K6, G24 US-G24.18 boundary).
 *
 * One row per family whose rows carry a LEGAL status: its table, the closed list of columns a move may set beside the
 * status, and the edges the door admits. The door (`statusDoor.ts`) is the only writer of `status` on these tables;
 * `test/customization/status-door-census.test.mjs` reads `src/` and fails on a new direct writer.
 *
 * K6 CHANGES NO BEHAVIOUR, so every edge set below is what the code walked on the commit before K6:
 *  - `commanded` is the family's own transition table where it has one, UNCHANGED and imported from where it lives
 *    (A10 `DOCUMENT_TRANSITIONS`, D03 `SO_TRANSITIONS` / `DN_TRANSITIONS`, D02 `isPoTransitionAllowed`, E02
 *    `canTransition`, B01 `isLegalTimeTransition`, B00 `isLegalTransition`). A family with no table before K6 gets
 *    the edges its writers walk, read off them, and nothing more.
 *  - `derived` is the set of moves TILL derives itself, read off the derivation: A14's payment status, D03's quantity
 *    status, a conversion's mark, a reversal's walk back. Those writers never consulted the caller table (A14 extends
 *    nothing; D03's derivation walks `delivered -> partially_delivered` when a note is reversed), so holding them to
 *    it would refuse what the code does today. A writer says which it is (`derived: true` on the move).
 *  - `walked` lists, per family, the commanded edges a verb walks that its table does not name, each with the verb
 *    and the reason. They are admitted exactly like table edges; they are listed apart so a later slice (K7) can fold
 *    them into the table on purpose. Taking one away refuses a move the code makes: never do it in a behaviour-neutral
 *    slice.
 */
import { allowedDocumentMoves } from '../../sales/documentTransitions.js';
import { dnCanTransition, soCanTransition, type DnStatus, type SoStatus } from '../../sales/salesOrderEnums.js';
import { isPoTransitionAllowed, type PoStatus } from '../../purchase/poEnums.js';
import { canTransition as claimCanTransition, type ClaimStatus } from '../../hr/enums.js';
import { isLegalTimeTransition, type TimeStatus } from '../../time/enums.js';
import { isLegalTransition as projectCanTransition, type ProjectStatus } from '../../projects/enums.js';
import { CONVERT_TABLE } from './convertTable.js';

export const STATUS_FAMILIES = [
  'document',
  'sales_order',
  'delivery_note',
  'purchase_order',
  'goods_receipt',
  'requisition',
  'supplier_return',
  'vendor_bill',
  'vendor_credit',
  'supplier_prepayment',
  'expense_claim',
  'time_entry',
  'project',
  'recurring_schedule',
] as const;
export type StatusFamily = (typeof STATUS_FAMILIES)[number];

/** One commanded edge a verb walks that the family's table does not name (see the module note). */
export interface WalkedEdge {
  readonly from: string;
  readonly to: string;
  readonly by: string;
  readonly why: string;
}

export interface StatusFamilyDef {
  readonly table: string;
  /** The column naming the kind within the family (A10's `type`), or null when the family is one kind. */
  readonly kindColumn: string | null;
  /** The columns a move may set in the same statement as the status (a closed list: the names are interpolated). */
  readonly columns: readonly string[];
  /** The G00 entity kind an automation condition reads custom fields from, when the family is one. */
  readonly entityKind: string | null;
  readonly commanded: (kind: string, from: string, to: string) => boolean;
  readonly walked: readonly WalkedEdge[];
  readonly derived: (kind: string, from: string, to: string) => boolean;
}

/** A table written as `from>to` pairs, for the families that had none before K6. */
function edges(pairs: readonly string[]): (kind: string, from: string, to: string) => boolean {
  const set = new Set(pairs);
  return (_kind, from, to) => set.has(`${from}>${to}`);
}

const NONE = (): boolean => false;

/** A14's derived words (`payments/payment.ts` PAYMENT_DERIVED_STATUSES): a payment moves a document into or out of them. */
const PAYMENT_DERIVED = new Set(['partially_paid', 'settled']);
/** D03's quantity-derived statuses (`orderInvoiceLink.ts` `deriveStatus`, its whole codomain). */
const SO_DERIVED = new Set(['confirmed', 'partially_delivered', 'delivered', 'invoiced']);

export const FAMILY_DEFS: Readonly<Record<StatusFamily, StatusFamilyDef>> = {
  document: {
    table: 'document',
    kindColumn: 'type',
    columns: ['number', 'issue_date', 'due_date', 'posted_entry_id'],
    entityKind: 'document',
    commanded: (kind, from, to) => allowedDocumentMoves(kind, from).includes(to),
    walked: [],
    derived: (kind, from, to) =>
      // A14: a payment, a credit note's cover (D78) or their reversal moves an invoice or a credit note into or out of
      // a derived word; `writeDocumentStatus` writes only what `derivedStatus` answers.
      ((kind === 'invoice' || kind === 'credit_note') && (PAYMENT_DERIVED.has(to) || PAYMENT_DERIVED.has(from))) ||
      // A conversion marks its source (`markConverted`, the D03 order from a quote): the convert table's rows.
      CONVERT_TABLE.some((e) => e.source === kind && e.marksSource === to && e.from.includes(from)),
  },
  sales_order: {
    table: 'sales_order',
    kindColumn: null,
    columns: ['cancel_reason', 'cancelled_at', 'cancelled_by', 'confirmed_at', 'confirmed_by'],
    entityKind: null,
    commanded: (_kind, from, to) => soCanTransition(from as SoStatus, to as SoStatus),
    walked: [],
    // `applyDerivedStatus` (any order but a cancelled one) and `refreshOrderStatus` (neither draft nor cancelled)
    // write what `deriveStatus` answers; a cancelled order is never moved by the derivation.
    derived: (_kind, from, to) => from !== 'cancelled' && SO_DERIVED.has(to),
  },
  delivery_note: {
    table: 'delivery_note',
    kindColumn: null,
    columns: ['issued_at', 'shipped_on', 'actor', 'reversed_reason', 'reversed_at', 'reversed_by'],
    entityKind: null,
    commanded: (_kind, from, to) => dnCanTransition(from as DnStatus, to as DnStatus),
    walked: [],
    derived: NONE,
  },
  purchase_order: {
    table: 'purchase_order',
    kindColumn: null,
    columns: ['updated_at', 'sent_artifact_ref', 'sent_at', 'cancel_reason'],
    entityKind: null,
    commanded: (_kind, from, to) => isPoTransitionAllowed(from as PoStatus, to as PoStatus),
    walked: [],
    derived: NONE,
  },
  goods_receipt: {
    table: 'goods_receipt_doc',
    kindColumn: null,
    columns: ['posted_at', 'posted_by', 'updated_at', 'reversed_at', 'reversed_by', 'cancelled_at', 'cancel_reason'],
    entityKind: null,
    // `procurement/receipt.ts`: post and cancel a draft, reverse a posted receipt.
    commanded: edges(['draft>posted', 'draft>cancelled', 'posted>reversed']),
    walked: [],
    derived: NONE,
  },
  requisition: {
    table: 'requisition',
    kindColumn: null,
    columns: ['submitted_at', 'approved_at', 'updated_at', 'closed_at'],
    entityKind: null,
    // `procurement/requisition.ts`: submit (auto-approved under the threshold, else pending), approve, reject, return
    // to draft, cancel (draft, pending or approved), close (converted or partially converted). A conversion whose order
    // would exceed the approved amount sends the request back to approval; a request already ordered from in part is
    // approved back into `partially_converted`.
    commanded: edges([
      'draft>approved',
      'draft>pending_approval',
      'pending_approval>approved',
      'pending_approval>partially_converted',
      'approved>pending_approval',
      'partially_converted>pending_approval',
      'pending_approval>rejected',
      'pending_approval>draft',
      'draft>cancelled',
      'pending_approval>cancelled',
      'approved>cancelled',
      'converted>closed',
      'partially_converted>closed',
    ]),
    walked: [],
    // `requisitionConvertToPo` recomputes the status from the open quantity after each conversion.
    derived: edges(['approved>partially_converted', 'approved>converted', 'partially_converted>converted']),
  },
  supplier_return: {
    table: 'supplier_return',
    kindColumn: null,
    columns: [
      'reopen_mode',
      'credit_mode',
      'sent_at',
      'sent_by',
      'updated_at',
      'closed_at',
      'closed_by',
      'cancelled_at',
      'cancel_reason',
      'reversed_at',
      'reversed_by',
      'credited_gross_minor',
    ],
    entityKind: null,
    // `procurement/supplierReturn.ts`: send a draft (closed at once when no credit is expected), cancel a draft,
    // reverse a sent or closed return, close a sent or credited one, reopen a closed one (to credited or sent).
    commanded: edges([
      'draft>sent',
      'draft>closed',
      'draft>cancelled',
      'sent>reversed',
      'closed>reversed',
      'sent>closed',
      'credited>closed',
      'closed>credited',
      'closed>sent',
    ]),
    walked: [],
    // Linking a supplier credit (or correcting one) re-derives the status from the credited amount.
    derived: edges(['sent>credited', 'credited>sent']),
  },
  vendor_bill: {
    table: 'vendor_bill',
    kindColumn: null,
    columns: [
      'net_minor',
      'tax_amount_minor',
      'gross_minor',
      'payable_minor',
      'base_net_minor',
      'base_tax_minor',
      'base_gross_minor',
      'base_payable_minor',
      'fx_rate',
      'entry_id',
      'posted_at',
      'reversal_entry_id',
      'void_reason',
      'written_off_minor',
    ],
    entityKind: 'vendor_bill',
    // `purchase/vendorBill.ts`: post a draft; void a draft or a posted bill (the write-off of a migrated bill too).
    commanded: edges(['draft>posted', 'draft>void', 'posted>void']),
    walked: [],
    derived: NONE,
  },
  vendor_credit: {
    table: 'vendor_credit',
    kindColumn: null,
    columns: ['entry_id', 'posted_at', 'reversal_entry_id', 'void_date', 'void_reason'],
    entityKind: null,
    // `purchase/vendorCredit.ts`: post a draft; void a draft or a posted credit.
    commanded: edges(['draft>posted', 'draft>void', 'posted>void']),
    walked: [],
    derived: NONE,
  },
  supplier_prepayment: {
    table: 'supplier_prepayment',
    kindColumn: null,
    columns: ['reversal_entry_id', 'void_date'],
    entityKind: null,
    // `purchase/supplierPrepayment.ts`: a prepayment is born posted and only voided.
    commanded: edges(['posted>void']),
    walked: [],
    derived: NONE,
  },
  expense_claim: {
    table: 'expense_claim',
    kindColumn: null,
    columns: [
      'total_base_minor',
      'submitted_at',
      'claimant_actor',
      'posted_entry_id',
      'approved_at',
      'approved_by',
      'approval_reason',
      'payee_contact_id',
      'debt_way',
      'debt_account_id',
      'reject_reason',
      'rejected_at',
      'cancelled_at',
      'return_reason',
      'returned_at',
      'advance_offset_minor',
      'payout_mode',
      'reimbursed_at',
      'payment_id',
      'settlement_entry_id',
      'payout_reason',
      'reversal_entry_id',
    ],
    entityKind: null,
    commanded: (_kind, from, to) => claimCanTransition(from as ClaimStatus, to as ClaimStatus),
    walked: [],
    // D95: the one walk-back the terminal trigger permits, `reimbursed -> approved`, when the reimbursement's payment
    // is reversed (`hr/reimbursementReversal.ts`) or a reimbursed claim is reversed (`hr/claims.ts`).
    derived: edges(['reimbursed>approved']),
  },
  time_entry: {
    table: 'time_entry',
    kindColumn: null,
    columns: [
      'ended_at',
      'minutes',
      'updated_at',
      'approved_at',
      'approved_by',
      'submitted_at',
      'return_reason',
      'locked_at',
      'invoice_line_id',
      'billed_from_status',
    ],
    entityKind: 'time_entry',
    commanded: (_kind, from, to) => isLegalTimeTransition(from as TimeStatus, to as TimeStatus),
    walked: [
      { from: 'open', to: 'approved', by: 'time_stop', why: 'with time approval off a stopped timer is approved at once (D239)' },
      { from: 'submitted', to: 'open', by: 'time_reject', why: 'a rejected sheet goes back to open with its reason (D239)' },
      { from: 'approved', to: 'open', by: 'time_reject, time_reopen', why: 'an approved, unbilled hour is rejected or reopened (D239)' },
      { from: 'locked', to: 'open', by: 'time_reopen', why: 'a locked, unbilled hour is reopened under time.reopen_approval (D239)' },
    ],
    derived: NONE,
  },
  project: {
    table: 'project',
    kindColumn: null,
    columns: ['updated_at'],
    entityKind: 'project',
    commanded: (_kind, from, to) => projectCanTransition(from as ProjectStatus, to as ProjectStatus),
    walked: [],
    derived: NONE,
  },
  recurring_schedule: {
    table: 'recurring_schedule',
    kindColumn: null,
    columns: ['updated_at', 'resume_on', 'skip_through', 'next_run_date', 'occurrences_done'],
    entityKind: null,
    // `recurring/recurring.ts`: pause, resume and end (a person or the tick's unpaid pause); `ended` is terminal.
    commanded: edges(['active>paused', 'paused>active', 'active>ended', 'paused>ended']),
    walked: [],
    derived: NONE,
  },
};

/** Does the family admit `from -> to` for a row of `kind`? A derived move is held to the derived edges only. */
export function admitsMove(family: StatusFamily, kind: string, from: string, to: string, derived: boolean): boolean {
  const def = FAMILY_DEFS[family];
  if (derived) return def.derived(kind, from, to);
  return def.commanded(kind, from, to) || def.walked.some((w) => w.from === from && w.to === to);
}
