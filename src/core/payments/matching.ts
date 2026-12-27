/**
 * A14 §3, `suggestPaymentMatches`: the read model behind BOTH faces (US-A14.6, P5).
 *
 * The agent's candidate list and the human's candidate list are this one function's output. That is
 * not an efficiency: it is the property that makes "the agent and the human see the same thing" a
 * structural fact instead of a promise, and it is why turning the ranking off changes both faces
 * identically.
 *
 * THE VOCABULARY IS HONEST, which matters more than the words themselves:
 *
 *  - `exact_reference`      the structured reference matches. This tier settles a match on its own.
 *  - `exact_amount_customer` the open amount equals the payment AND the counterparty agrees.
 *  - `amount_tolerance`      the open amount is within the write-off threshold of the payment.
 *  - (no tier)               listed, allocatable, and described by NOTHING.
 *
 * The last row is the load-bearing one. The moment a candidate whose difference is most of the
 * payment is labelled "amount close", the word stops meaning anything, and every other row's word
 * loses its value with it. So a candidate that fits no tier carries no reason at all.
 *
 * TWO SAFETY RULES, both from the guidelines rather than from taste:
 *
 *  1. A mistyped reference never becomes a ranking hint. `classifyReference` reports a bad check
 *     digit as `reference_check_digit`, and this matcher then ranks on the amount ALONE and says so,
 *     rather than letting a typo produce a confident-looking match.
 *  2. A payer name is a hint, never a reason. The SIX guidelines are explicit that the debtor on a
 *     bank credit is whoever actually paid, not necessarily the invoice recipient, so a name
 *     agreement may order rows INSIDE a tier and may never raise one.
 */

import { dueExtensions, effectiveDueDay } from '../debtors/dueDay.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalId, optionalText } from '../ledger/inputGuards.js';
import { liveAllocation } from './allocationLive.js';
import { classifyReference, formatReference } from './reference.js';
import {
  creditCoverMinor,
  documentReferences,
  settledMinor,
  writeOffThresholdOf,
  SETTLEABLE_STATUSES,
  PAYMENT_DIRECTIONS,
} from './payment.js';
import type { DocRow } from './payment.js';
import type { MatchKind } from './payment.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
// A15's ONE "is this booked fee LIVE" predicate, and its shared display label (K-29). Imported from
// the file directly, never the `dunning` barrel: the barrel re-exports `run.ts`, which would close a
// cycle back through payments. `reads.ts` imports nothing from payments or debtors, so this edge is
// one-way, exactly as `openItems.ts`'s identical import is.
import { liveDunningFeeItemsAsOf, dunningFeeLabel } from '../dunning/reads.js';
import { resolveContactRef } from '../sales/contact.js';
import { bookToday, workDayOf } from '../time/day.js';
import { branchesPaidBy } from '../sales/headOffice.js';
import { paymentAccountOf } from './paymentAccount.js';
import { proposeSettlement, SETTLEMENT_RESTS } from './settlementProposal.js';
import type { ProposalItem, SettlementProposal, SettlementRest } from './settlementProposal.js';
import { isIsoDate } from '../recurring/dates.js';

export interface SuggestMatchesInput {
  amountMinor?: number;
  reference?: string | null;
  counterpartyId?: string;
  direction?: string;
  currency?: string;
  /** Also answer the money account such a payment starts with (`paymentAccount.ts`). */
  bankAccount?: boolean;
  /** The invoices this money received is for: asks for `settlement`, the exact allocations. */
  documentIds?: string[];
  /** With `documentIds`: what a missing part of ONE invoice is (`SETTLEMENT_RESTS`, default `open`). */
  rest?: string;
  /** With `documentIds`: the day the payment will carry (default: today). A Skonto is worked out as on that day. */
  date?: string;
}

interface Candidate {
  /**
   * `document` for a customer invoice, `vendor_bill` for an A17 Kreditor (Pattern OP3), `dunning_fee`
   * for a booked A15 Mahngebühr (K-29). The last one names a `dunning_item` row, never the invoice it
   * rides, because one invoice can carry more than one booked fee (level 1 AND level 2 are two rows).
   */
  targetKind: 'document' | 'vendor_bill' | 'dunning_fee';
  targetId: string;
  number: string | null;
  contactId: string | null;
  contactName: string | null;
  /** US-C00.H1: the item is another customer's, and the asking payer is the head office that pays for them. */
  paidByHeadOffice: boolean;
  currency: string;
  dueDate: string | null;
  daysOverdue: number | null;
  grossMinor: number;
  paidMinor: number;
  openMinor: number;
  status: string;
  reference: { kind: string; value: string } | null;
  kind: MatchKind | null;
  reason: string | null;
  deltaMinor: number | null;
  prefillMinor: number;
  settled: boolean;
  disabledReason: string | null;
}

/** The tier order. Lower sorts first. A candidate with no tier sorts last, by due date. */
const TIER_RANK: Record<MatchKind, number> = {
  exact_reference: 0,
  exact_amount_customer: 1,
  amount_tolerance: 2,
};

function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00.000Z`);
  const b = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * The document types a payment in this direction can settle.
 *
 * Incoming money settles an invoice; outgoing money refunds a credit note OR pays a vendor bill, and
 * the second of those is not a document at all, so it is ranked by `vendorBillCandidates` below and
 * concatenated in. This is what makes the ONE `PaymentAllocator` overlay work from A17's Kreditoren
 * list with no candidate list of its own (A17 §6): the human's list and the agent's list are still
 * this one function's output.
 */
function settleableTypes(direction: string): string[] {
  return direction === 'outgoing' ? ['credit_note'] : ['invoice'];
}

interface BillRow {
  id: string;
  contact_id: string;
  contact_name: string | null;
  vendor_reference: string | null;
  currency: string;
  due_date: string | null;
  payable_minor: number;
  status: string;
}

/**
 * Open vendor bills as payment candidates: the creditor mirror of the document loop below.
 *
 * NO REFERENCE TIER, and that is a fact about Swiss purchasing rather than a gap. A QRR/SCOR
 * reference on a bill we RECEIVED was minted by the supplier for their own books, so it identifies
 * nothing in ours; `documentReferences` derives a reference from OUR document number, which a vendor
 * bill does not have. So a bill ranks on amount and counterparty only, and a bill that fits no tier
 * carries no reason at all, exactly as the document path does.
 */
function vendorBillCandidates(
  ctx: WorkspaceContext,
  input: SuggestMatchesInput,
  payCurrency: string,
  thresholdMinor: number,
  asOf: string,
): { candidates: Candidate[]; openCount: number } {
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id, b.contact_id, c.name AS contact_name, b.vendor_reference, b.currency, b.due_date,
              b.payable_minor, b.status
         FROM vendor_bill b
         LEFT JOIN contact c ON c.id = b.contact_id AND c.workspace_id = ?
        WHERE b.workspace_id = ? AND b.status = 'posted'
        ORDER BY b.due_date IS NULL, b.due_date, b.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId) as BillRow[];

  const candidates: Candidate[] = [];
  let openCount = 0;
  for (const row of rows) {
    // K1 (code critic finding 4): a posted bill keeps naming a merged-away vendor; the candidate names
    // and matches the SURVIVOR, the party a payment for it will name.
    const party = resolveContactRef(ctx, row.contact_id);
    if (party !== null && party.mergedFrom !== null) {
      row.contact_id = party.id;
      row.contact_name = party.name;
    }
    const paidMinor = settledMinor(ctx, 'vendor_bill', row.id);
    const openMinor = row.payable_minor - paidMinor;
    const isOpen = openMinor > 0;
    if (isOpen) openCount += 1;
    // A settled bill is simply not offered. The document path SHOWS a settled row when the payer's
    // reference names it, because "you already booked this" answers the question the reference asked;
    // there is no reference here to ask it.
    if (!isOpen) continue;

    const currencyMismatch = row.currency !== payCurrency;
    const delta = input.amountMinor === undefined ? null : openMinor - input.amountMinor;
    const vendorMatched =
      input.counterpartyId !== undefined && row.contact_id === (resolveContactRef(ctx, input.counterpartyId)?.id ?? input.counterpartyId);

    let kind: MatchKind | null = null;
    if (delta === 0 && vendorMatched) kind = 'exact_amount_customer';
    else if (delta !== null && Math.abs(delta) <= thresholdMinor) kind = 'amount_tolerance';

    const disabledReason = currencyMismatch ? 'currency_mismatch' : null;
    if (disabledReason !== null) kind = null;

    candidates.push({
      targetKind: 'vendor_bill',
      targetId: row.id,
      number: row.vendor_reference,
      contactId: row.contact_id,
      contactName: row.contact_name,
      paidByHeadOffice: false,
      currency: row.currency,
      dueDate: row.due_date,
      daysOverdue: row.due_date === null ? null : Math.max(0, daysBetween(row.due_date, asOf)),
      grossMinor: row.payable_minor,
      paidMinor,
      openMinor,
      status: row.status,
      reference: null,
      kind,
      reason: kind,
      deltaMinor: delta,
      prefillMinor: 0,
      settled: false,
      disabledReason,
    });
  }
  return { candidates, openCount };
}

/**
 * Booked, LIVE Mahngebühren as incoming-payment candidates (K-29): the fee mirror of the document
 * loop, sourced from the ONE `liveDunningFeeItemsAsOf` predicate `openItems.ts` and A14's `readTarget`
 * already share, so the read model, the settlement planner and this matcher can never disagree on
 * which fee is live. Without this, `recordPayment` admitted `target_kind = 'dunning_fee'` but the
 * human allocator, driven solely by these candidates, had no row to type an amount against: a fee
 * could be settled by an agent passing `dunningItemId` directly (MCP) and never through the Studio.
 *
 * NO REFERENCE TIER, exactly as a vendor bill has none: a QRR/SCOR reference names the INVOICE, never
 * one of the fees riding it, so a fee ranks on amount and counterparty only. `openMinor` is the fee
 * net of what a prior payment already settled against THIS `dunning_item` (never the document), so a
 * fully-settled fee has no open amount and drops out here just as a settled invoice does.
 *
 * INCOMING ONLY: a Mahngebühr is money the customer owes (a 1100 receivable), so it is settled by an
 * incoming receipt, never refunded like an outgoing credit note. The caller gates on direction below.
 */
function dunningFeeCandidates(
  ctx: WorkspaceContext,
  input: SuggestMatchesInput,
  payCurrency: string,
  thresholdMinor: number,
  asOf: string,
  paidFor: ReadonlySet<string>,
): { candidates: Candidate[]; openCount: number; feeDocument: Map<string, string> } {
  const baseCurrency = baseCurrencyOf(ctx);
  const items = liveDunningFeeItemsAsOf(ctx, asOf);
  // US-A14.14: the invoice each fee rides, for the distribution's order (never a field of the candidate).
  const feeDocument = new Map(items.map((i) => [i.id, i.documentId] as const));
  if (items.length === 0) return { candidates: [], openCount: 0, feeDocument };

  // One name lookup for the distinct debtors, so the row carries a human name and not a bare id. Not
  // merge-resolved, matching the document loop above, which reads `contact.name` off the join as-is.
  const names = new Map<string, string | null>();
  for (const item of items) {
    if (names.has(item.debtorId)) continue;
    const row = ctx.store.db
      .prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, item.debtorId) as { name: string | null } | undefined;
    names.set(item.debtorId, row?.name ?? null);
  }

  const candidates: Candidate[] = [];
  let openCount = 0;
  for (const item of items) {
    // The open fee is its face minus what a prior payment already settled against THIS item. The
    // planner keys on `(target_kind, target_id)`, so this settled figure is the fee's own, never the
    // invoice's, which is the entire premise of a per-item target (critic N5 on the A14 fee target).
    const openMinor = item.feeMinor - settledMinor(ctx, 'dunning_fee', item.id);
    if (openMinor <= 0) continue;
    openCount += 1;

    const currencyMismatch = baseCurrency !== payCurrency;
    const delta = input.amountMinor === undefined ? null : openMinor - input.amountMinor;
    const paidByHeadOffice = paidFor.size > 0 && paidFor.has(resolveContactRef(ctx, item.debtorId)?.id ?? item.debtorId);
    const customerMatched = paidByHeadOffice || (input.counterpartyId !== undefined && item.debtorId === input.counterpartyId);

    let kind: MatchKind | null = null;
    if (delta === 0 && customerMatched) kind = 'exact_amount_customer';
    else if (delta !== null && Math.abs(delta) <= thresholdMinor) kind = 'amount_tolerance';

    const disabledReason = currencyMismatch ? 'currency_mismatch' : null;
    if (disabledReason !== null) kind = null;

    candidates.push({
      targetKind: 'dunning_fee',
      targetId: item.id,
      number: dunningFeeLabel(item.number, item.level),
      contactId: item.debtorId,
      contactName: names.get(item.debtorId) ?? null,
      paidByHeadOffice,
      currency: baseCurrency,
      dueDate: item.dueDate,
      daysOverdue: item.dueDate === null ? null : Math.max(0, daysBetween(item.dueDate, asOf)),
      grossMinor: item.feeMinor,
      paidMinor: item.feeMinor - openMinor,
      openMinor,
      status: 'booked',
      reference: null,
      kind,
      reason: kind,
      deltaMinor: delta,
      prefillMinor: 0,
      settled: false,
      disabledReason,
    });
  }
  return { candidates, openCount, feeDocument };
}

/** One step of the "Rest verteilen" proposal (US-A14.14): what to allocate to which open item. */
export interface DistributionStep {
  targetKind: 'document' | 'dunning_fee';
  targetId: string;
  amountMinor: number;
}

/**
 * US-A14.14 (row pay-order, D233 decision 7): the proposal for a payment that names no invoice. One customer's
 * open invoices in the payment's currency, oldest due first (OR 87); within an invoice its principal before its
 * booked Mahngebühr, or the fee first with `payments.fees_first` = `on` (OR 85 Abs. 1). Empty when the payment
 * names an invoice by its reference (the payer's choice wins, OR 86), when no counterparty is given (one payment
 * settles one debtor's positions, A14's X1) or when there is no amount. A proposal only: nothing is applied.
 */
function distributionOf(
  ctx: WorkspaceContext,
  candidates: readonly Candidate[],
  feeDocument: ReadonlyMap<string, string>,
  input: SuggestMatchesInput,
  direction: string,
  referenceNamesInvoice: boolean,
): { steps: DistributionStep[]; restMinor: number } {
  const amount = input.amountMinor ?? 0;
  if (direction !== 'incoming' || amount <= 0 || referenceNamesInvoice || input.counterpartyId === undefined) {
    return { steps: [], restMinor: amount > 0 ? amount : 0 };
  }
  const feesFirst = getSetting<string>(ctx, 'payments.fees_first') === 'on';
  const usable = candidates.filter(
    (c) =>
      (c.targetKind === 'document' || c.targetKind === 'dunning_fee') &&
      !c.settled &&
      c.disabledReason === null &&
      c.openMinor > 0 &&
      c.contactId === input.counterpartyId,
  );
  const due = (c: Candidate) => c.dueDate ?? '9999-12-31';
  const documents = usable.filter((c) => c.targetKind === 'document').sort((a, b) => (due(a) < due(b) ? -1 : due(a) > due(b) ? 1 : 0));
  const fees = usable.filter((c) => c.targetKind === 'dunning_fee').sort((a, b) => (due(a) < due(b) ? -1 : due(a) > due(b) ? 1 : 0));
  const order: Candidate[] = [];
  for (const doc of documents) {
    const riding = fees.filter((f) => feeDocument.get(f.targetId) === doc.targetId);
    if (feesFirst) order.push(...riding, doc);
    else order.push(doc, ...riding);
  }
  // A fee whose invoice is no longer open (paid, a fee left over) comes last, oldest first.
  for (const f of fees) if (!order.includes(f)) order.push(f);
  const steps: DistributionStep[] = [];
  let left = amount;
  for (const c of order) {
    if (left <= 0) break;
    const take = Math.min(left, c.openMinor);
    steps.push({ targetKind: c.targetKind as 'document' | 'dunning_fee', targetId: c.targetId, amountMinor: take });
    left -= take;
  }
  return { steps, restMinor: left };
}

/** Why a named document takes no money. */
export type NotPayableReason = 'paid' | 'written_off' | 'reversed' | 'credited' | 'draft' | 'currency' | 'wrong_direction' | 'not_found' | 'blocked';

export interface NotPayable {
  documentId: string;
  reason: NotPayableReason;
  number?: string | null;
  status?: string;
  /** The day of the payment that settled it (it may lie ahead), and that payment. */
  paidOn?: string;
  paymentId?: string;
  currency?: string;
}

/**
 * Why a document named in `documentIds` takes no money, or null when it does. The caller named it, so a refusal says
 * which one and why; an id of another workspace reads as an id that does not exist (§H-TENANT).
 */
function notPayable(ctx: WorkspaceContext, id: string, candidates: readonly Candidate[], docs: ReadonlyMap<string, DocRow>, feeDocument: ReadonlyMap<string, string>, direction: string): NotPayable | null {
  const own = candidates.find((c) => c.targetKind === 'document' && c.targetId === id && !c.settled);
  const doc = docs.get(id);
  if (own !== undefined && own.disabledReason === 'currency_mismatch') return { documentId: id, reason: 'currency', number: own.number, currency: own.currency };
  // A booked Mahngebühr of a paid or credited invoice still takes money.
  if (candidates.some((c) => c.targetKind === 'dunning_fee' && c.disabledReason === null && c.openMinor > 0 && feeDocument.get(c.targetId) === id)) return null;
  if (own !== undefined && own.disabledReason === null && doc !== undefined) {
    return creditCoverMinor(ctx, id) < own.openMinor ? null : { documentId: id, reason: 'credited', number: doc.number, status: doc.status };
  }
  const row = ctx.store.db.prepare('SELECT type, number, status FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | { type: string; number: string | null; status: string }
    | undefined;
  if (row === undefined) return { documentId: id, reason: 'not_found' };
  const named = { documentId: id, number: row.number, status: row.status };
  if (!settleableTypes(direction).includes(row.type)) return { ...named, reason: 'wrong_direction' };
  if (row.status === 'draft') return { ...named, reason: 'draft' };
  if (row.status === 'cancelled' || row.status === 'converted') return { ...named, reason: 'reversed' };
  const last = ctx.store.db
    .prepare(
      `SELECT p.id, p.date, a.amount_minor AS paid, a.writeoff_minor AS writtenOff
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'document' AND a.target_id = ? AND p.status = 'posted' AND ${liveAllocation('a')}
        ORDER BY p.date DESC, p.created_at DESC, p.id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, id) as { id: string; date: string; paid: number; writtenOff: number } | undefined;
  if (last === undefined) return { ...named, reason: 'blocked' };
  return { ...named, reason: last.paid === 0 && last.writtenOff > 0 ? 'written_off' : 'paid', paidOn: last.date, paymentId: last.id };
}

/**
 * The named items as the proposal's input, in the order they are paid: the candidates of this read, never a second
 * derivation of what is open. A fee rides with its invoice (also when the invoice itself is already paid).
 */
function settlementOf(
  ctx: WorkspaceContext,
  candidates: readonly Candidate[],
  docs: ReadonlyMap<string, DocRow>,
  feeDocument: ReadonlyMap<string, string>,
  input: SuggestMatchesInput,
  direction: string,
): Result<{ settlement: SettlementProposal }> {
  const wanted = new Set(input.documentIds);
  const refused = [...wanted].flatMap((id) => notPayable(ctx, id, candidates, docs, feeDocument, direction) ?? []);
  if (refused.length > 0) return err('documents_not_payable', { documents: refused });
  const usable = candidates.filter((c) => !c.settled && c.disabledReason === null && c.openMinor > 0);
  const due = (c: Candidate) => c.dueDate ?? '9999-12-31';
  const byDue = (a: Candidate, b: Candidate) => (due(a) < due(b) ? -1 : due(a) > due(b) ? 1 : 0);
  const documents = usable.filter((c) => c.targetKind === 'document' && wanted.has(c.targetId)).sort(byDue);
  const fees = usable.filter((c) => c.targetKind === 'dunning_fee' && wanted.has(feeDocument.get(c.targetId) ?? '')).sort(byDue);
  const feesFirst = getSetting<string>(ctx, 'payments.fees_first') === 'on';
  const order: Candidate[] = [];
  for (const d of documents) {
    const riding = fees.filter((f) => feeDocument.get(f.targetId) === d.targetId);
    order.push(...(feesFirst ? [...riding, d] : [d, ...riding]));
  }
  for (const f of fees) if (!order.includes(f)) order.push(f);
  const items: ProposalItem[] = order.map((c) => ({
    targetKind: c.targetKind as 'document' | 'dunning_fee',
    targetId: c.targetId,
    openMinor: c.openMinor,
    doc: c.targetKind === 'document' ? (docs.get(c.targetId) ?? null) : null,
  }));
  return ok({ settlement: proposeSettlement(ctx, { items, amountMinor: input.amountMinor ?? 0, rest: (input.rest ?? 'open') as SettlementRest, date: input.date ?? bookToday(ctx) }) });
}

export function suggestPaymentMatches(ctx: WorkspaceContext, input: SuggestMatchesInput = {}): Result {
  const guard = optionalId(input.counterpartyId, 'counterpartyId') ?? optionalText(input.reference, 'reference');
  if (guard) return guard;
  if (input.amountMinor !== undefined && !Number.isSafeInteger(input.amountMinor)) {
    return err('invalid_input', { field: 'amountMinor' });
  }
  if (input.documentIds !== undefined && (!Array.isArray(input.documentIds) || input.documentIds.length === 0 || input.documentIds.some((id) => typeof id !== 'string' || id === ''))) {
    return err('invalid_input', { field: 'documentIds' });
  }
  if (input.rest !== undefined && !(SETTLEMENT_RESTS as readonly string[]).includes(input.rest)) {
    return err('invalid_input', { field: 'rest', allowed: [...SETTLEMENT_RESTS] });
  }
  if (input.rest !== undefined && input.documentIds === undefined) return err('invalid_input', { field: 'rest', reason: 'rest_needs_document_ids' });
  if (input.date != null && !isIsoDate(input.date)) return err('invalid_input', { field: 'date', reason: 'not_a_day' });
  const direction = input.direction ?? 'incoming';
  if (!(PAYMENT_DIRECTIONS as readonly string[]).includes(direction)) {
    return err('invalid_input', { field: 'direction', allowed: [...PAYMENT_DIRECTIONS] });
  }
  if (input.documentIds !== undefined && direction !== 'incoming') return err('invalid_input', { field: 'documentIds', reason: 'only for money received' });

  const reference = classifyReference(input.reference);
  const thresholdMinor = writeOffThresholdOf(ctx);
  // D254 (critic r1 on the time-zone unit, coordinator call 08.12.2026): the book's calendar day in its own
  // `time.zone` (D172), never the UTC day. A fee reversed just after local midnight carries a mirror dated the new
  // local day; judged on the UTC day it was still offered as a candidate until UTC midnight.
  const asOf = workDayOf(ctx, ctx.clock.now());
  // §H-FX. The currency to compare each open document against: what the payer actually paid in, or
  // failing that the currency this book is kept in. `baseCurrencyOf` rather than an inline copy of
  // its query, so there is one accessor to be right and one place to correct.
  //
  // The `?? 'CHF'` that used to sit behind this was DEAD, not merely redundant: `base_currency` is
  // NOT NULL, so the inline read returned undefined only for a workspace with no row, and in that
  // state the workspace-scoped document query below returns nothing for `payCurrency` to be compared
  // with. It could therefore never change an answer, which is what made it worth deleting rather than
  // leaving: a franc sitting on a live line reads as a real default to the next person, and the next
  // edit that gives it a way to matter would not look like a currency change at all.
  const payCurrency = input.currency ?? baseCurrencyOf(ctx);

  const types = settleableTypes(direction);
  const placeholders = types.map(() => '?').join(', ');
  const rows = ctx.store.db
    .prepare(
      `SELECT d.id, d.type, d.number, d.status, d.contact_id, d.currency, d.subtotal_minor, d.tax_minor,
              d.total_minor, d.issue_date, d.due_date, d.supply_date, d.credited_document_id, c.name AS contact_name
         FROM document d
         LEFT JOIN contact c ON c.id = d.contact_id AND c.workspace_id = ?
        WHERE d.workspace_id = ? AND d.type IN (${placeholders})
          AND d.status NOT IN ('draft', 'cancelled', 'converted')
        ORDER BY d.due_date IS NULL, d.due_date, d.rowid`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, ...types) as (DocRow & { contact_name: string | null })[];

  const bills =
    direction === 'outgoing'
      ? vendorBillCandidates(ctx, input, payCurrency, thresholdMinor, asOf)
      : { candidates: [] as Candidate[], openCount: 0 };

  // US-C00.H1: whose items the asking payer may settle beside their own. The distribution below stays the payer's own items:
  // OR 87 orders the debts of ONE debtor, and which branch comes first is a person's word.
  const paidFor: ReadonlySet<string> =
    direction === 'incoming' && input.counterpartyId !== undefined ? new Set(branchesPaidBy(ctx, input.counterpartyId)) : new Set<string>();

  // Booked Mahngebühren are receivables (K-29), so they are candidates for an INCOMING payment only,
  // exactly where invoices are and vendor bills are not. A fee is a separately-allocatable open
  // position, so each open one is counted like any other open item.
  const fees =
    direction === 'incoming'
      ? dunningFeeCandidates(ctx, input, payCurrency, thresholdMinor, asOf, paidFor)
      : { candidates: [] as Candidate[], openCount: 0, feeDocument: new Map<string, string>() };

  const candidates: Candidate[] = [...bills.candidates, ...fees.candidates];
  let openItemCount = bills.openCount + fees.openCount;
  let referenceMatchCount = 0;

  const moreTime = dueExtensions(ctx, asOf);
  for (const row of rows) {
    const paidMinor = settledMinor(ctx, 'document', row.id);
    const openMinor = row.total_minor - paidMinor;
    const isOpen = openMinor > 0 && SETTLEABLE_STATUSES.has(row.status);
    if (isOpen) openItemCount += 1;

    const refs = documentReferences(row);
    const referenceHit =
      reference.valid && (reference.kind === 'qrr' || reference.kind === 'scor')
        ? (refs.find((r) => r.value === reference.value) ?? null)
        : null;
    if (referenceHit !== null) referenceMatchCount += 1;

    // A settled document that the payer's reference names is SHOWN, disabled, with the reason: "you
    // already booked this" is the answer the user needs, and hiding it turns a resolved question
    // into a hunt.
    if (!isOpen && referenceHit === null) continue;

    const currencyMismatch = row.currency !== payCurrency;
    const delta = input.amountMinor === undefined ? null : openMinor - input.amountMinor;
    const paidByHeadOffice = row.contact_id !== null && paidFor.has(row.contact_id);
    const customerMatched =
      paidByHeadOffice || (input.counterpartyId !== undefined && row.contact_id !== null && row.contact_id === input.counterpartyId);

    let kind: MatchKind | null = null;
    if (referenceHit !== null && isOpen) {
      kind = 'exact_reference';
    } else if (isOpen && delta === 0 && customerMatched) {
      kind = 'exact_amount_customer';
    } else if (isOpen && delta !== null && Math.abs(delta) <= thresholdMinor) {
      kind = 'amount_tolerance';
    }

    const disabledReason = !isOpen ? 'settled' : currencyMismatch ? 'currency_mismatch' : null;
    if (disabledReason !== null) kind = null;

    // US-A16.22: a customer who was given more time owes on the agreed day, so an invoice due before it comes first.
    const dueDate = effectiveDueDay(moreTime, row.id, row.due_date);
    candidates.push({
      targetKind: 'document',
      targetId: row.id,
      number: row.number,
      contactId: row.contact_id,
      contactName: row.contact_name,
      paidByHeadOffice,
      currency: row.currency,
      dueDate,
      daysOverdue: dueDate === null ? null : Math.max(0, daysBetween(dueDate, asOf)),
      grossMinor: row.total_minor,
      paidMinor,
      openMinor,
      status: row.status,
      reference: refs.length === 0 ? null : { kind: refs[0]!.kind, value: refs[0]!.value },
      kind,
      // The reason is a machine key the GUI renders from its own catalog. A candidate with no tier
      // gets `null`, which is the design's "nothing at all", not an empty string to render.
      reason: kind,
      deltaMinor: delta,
      prefillMinor: 0,
      settled: !isOpen,
      disabledReason,
    });
  }

  candidates.sort((a, b) => {
    const ra = a.kind === null ? 9 : TIER_RANK[a.kind];
    const rb = b.kind === null ? 9 : TIER_RANK[b.kind];
    if (ra !== rb) return ra - rb;
    // Within a tier, oldest due date first: that is the order a Treuhänder settles in, and it is
    // what makes the "distribute the rest to the oldest open items" proposal predictable.
    if (a.dueDate !== b.dueDate) return (a.dueDate ?? '9999-12-31') < (b.dueDate ?? '9999-12-31') ? -1 : 1;
    return 0;
  });

  // Prefill, and the rule that ambiguity is SHOWN as ambiguity: a tier with two candidates in it
  // prefills nothing at all, because guessing between them is the one thing the surface must not do.
  const top = candidates.find((c) => c.kind !== null);
  if (top !== undefined) {
    const tied = candidates.filter((c) => c.kind === top.kind);
    const settlesOnItsOwn = top.kind === 'exact_reference' || top.kind === 'exact_amount_customer';
    if (tied.length === 1 && settlesOnItsOwn) {
      top.prefillMinor = input.amountMinor === undefined ? top.openMinor : Math.min(top.openMinor, input.amountMinor);
    }
  }

  // Only when asked for: the exact allocations of a payment on the named items, or why they take none.
  const named = input.documentIds === undefined ? null : settlementOf(ctx, candidates, new Map(rows.map((r) => [r.id, r])), fees.feeDocument, input, direction);
  if (named !== null && !named.ok) return named;

  const referenceStatus =
    reference.kind === 'none' || reference.kind === 'free_text'
      ? null
      : !reference.valid
        ? (reference.error ?? 'reference_check_digit')
        : referenceMatchCount === 0
          ? 'reference_unknown'
          : 'matched';

  return ok({
    reference: {
      kind: reference.kind,
      value: reference.value,
      valid: reference.valid,
      display: reference.value === null ? null : formatReference(reference.kind, reference.value),
      error: reference.error,
      status: referenceStatus,
    },
    openItemCount,
    referenceMatchCount,
    writeOffThresholdMinor: thresholdMinor,
    candidates,
    // US-A14.14: the "Rest verteilen" proposal and what it leaves (a Guthaben, when positive).
    ...(() => {
      const d = distributionOf(ctx, candidates, fees.feeDocument, input, direction, referenceMatchCount > 0);
      return { distribution: d.steps, distributionRestMinor: d.restMinor };
    })(),
    // Only when asked for: the account a payment in this currency starts with, or null, then the person says it.
    ...(input.bankAccount === true ? { bankAccount: paymentAccountOf(ctx, payCurrency, direction) } : {}),
    ...(named === null ? {} : { settlement: named.settlement }),
  });
}
