/**
 * A46 K3 (US-A46.3, .95, .98), the receiver's side of the hand-over: take an invoice of a partner company into the own
 * Belegeingang, or send it back. Both act in the receiver's own seat; the sender reads only that it was taken, booked or
 * sent back. Nothing here books: the draft is checked and committed like any other receipt (`capture_commit`).
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { groupFactsOf } from '../intercompany/groupFacts.js';
import { icItemOfCapture, icItemOfLinkedBill, icLinkItem, icLinkOf } from '../intercompany/inboxLink.js';
import { icOutboxSend, icReceivedItem, icReceivedPaper } from '../intercompany/outbox.js';
import type { IcReceived } from '../intercompany/outbox.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { applyTypedField } from './billMerge.js';
import { captureDiscard, captureIntake } from './capture.js';
import { icClaimsOf, icContactOf, icFiledOn, icFixedRefusal, icInputCode, icItemNumbered, icPaperOn, icSupplyDate, icTellBooked, icWayBack } from './icInbox.js';
import { readVendorBillRow } from './reads.js';

const REASON_MAX = 500;

/** Leaves the transaction with a refusal, so nothing of it stays and no key remembers it. */
class TakeAbort {
  constructor(readonly result: Result) {}
}

function inOne(ctx: WorkspaceContext, verb: string, key: string, body: () => Result): Result {
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
  if (replayed !== undefined) return replayed;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, () => {
      const r = body();
      if (!r.ok) throw new TakeAbort(r);
      return r;
    });
  } catch (e) {
    if (e instanceof TakeAbort) return e.result;
    throw e;
  }
}

/** What the item says, on the draft: proposals like any reading, which a person's own word replaces and the commit checks. */
function stateFields(ctx: WorkspaceContext, captureId: string, item: IcReceived): void {
  const p = item.payload;
  const put = (key: string, value: unknown): void => {
    if (value === null || value === undefined) return;
    applyTypedField(ctx, captureId, { key, value, provenance: 'agent', confidence: 'high' });
  };
  const money = (minor: number): { minor: number; currency: string } => ({ minor, currency: p.currency });
  put('vendor_name', p.creditor.name);
  put('vendor_contact_id', icContactOf(ctx, item.from));
  put('amount', money(p.totalMinor));
  put('currency', p.currency);
  put('net_amount', money(p.subtotalMinor));
  put('vat_amount', money(p.taxMinor));
  put('invoice_no', p.number);
  put('invoice_date', p.issueDate);
  put('due_date', p.dueDate);
  put('supply_date', icSupplyDate(p));
  put('doc_type', 'vendor_bill');
  if (p.payment !== null) {
    put('iban', p.payment.iban);
    put('reference_type', p.payment.referenceType);
    put('reference', p.payment.reference);
  }
  const taxed = p.vat.filter((r) => r.taxMinor !== 0);
  // A company not registered for VAT claims no input tax, so no code is proposed to it.
  if (taxed.length === 1 && taxed[0] !== undefined && vatRegisteredOn(ctx, icSupplyDate(p))) put('tax_code', icInputCode(ctx, item.from, taxed[0].code, taxed[0].rateBp, icSupplyDate(p)));
  // US-A46.90: the receiver's own default account for this partner; the person may name another at the commit.
  const number = groupFactsOf(ctx, bookToday(ctx), 'intercompany')?.partners.find((x) => x.partnerCompanyId === item.from)?.defaultExpenseAccount ?? null;
  if (number !== null) {
    put('expense_account_id', (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ? AND archived = 0').get(ctx.workspaceId, number) as { id: string } | undefined)?.id);
  }
}

/** What is left to do with an item that has neither an open draft nor a bill. */
function nextOf(filed: ReturnType<typeof icFiledOn>): Record<string, unknown> {
  const bill = 'create_vendor_bill, then ic_document_take with its vendorBillId, or ic_document_reject';
  if (filed.filedOn === undefined) return { next: bill };
  return { ...filed, next: `look at filedOn first: is it a bill or the payment of one, name that bill with ic_document_take (vendorBillId); is the invoice booked there as a cost, nothing is left to do; is it neither, ${bill}` };
}

interface OpenQuestions {
  /** Another open invoice of the partner that carries the number of the bill being named. */
  readonly otherItemId?: string;
  /** Live bills with the number and sum of the invoice, linked to nothing; one that holds its paper stands in `filedOn`. */
  readonly duplicateOf?: string[];
  /** Live records that hold the paper of the invoice. */
  readonly filedOn?: { entityKind: string; entityId: string | null }[];
}

/**
 * Everything a person must know before an item is closed, by a bill (`billId`) or by sending it back. One confirmation
 * answers one refusal, so the refusal names all of it at once: a question left for later would never be asked.
 */
function openQuestions(ctx: WorkspaceContext, item: IcReceived, billId?: string): OpenQuestions {
  const captureId = icLinkOf(ctx, item.id)?.captureId;
  const numbered = billId === undefined ? undefined : icItemNumbered(ctx, item, readVendorBillRow(ctx, billId)?.vendor_reference ?? null);
  const filed = icPaperOn(ctx, item, billId);
  const like =
    item.kind !== 'invoice' || getSetting<string>(ctx, 'group.ic_duplicate_check') === 'off'
      ? []
      : icClaimsOf(ctx, item, { ...(billId === undefined ? {} : { exceptBillId: billId }), ...(captureId == null ? {} : { ownCaptureId: captureId }) }).vendorBillIds.filter((id) => !filed.some((h) => h.entityKind === 'vendor_bill' && h.entityId === id));
  return {
    ...(numbered === undefined ? {} : { otherItemId: numbered.id }),
    ...(like.length === 0 ? {} : { duplicateOf: like }),
    ...icFiledOn(ctx, filed),
  };
}

/** Must it be asked? A look-alike asks as `group.ic_duplicate_check` says; the other two under every setting. */
const asks = (ctx: WorkspaceContext, q: OpenQuestions): boolean =>
  q.otherItemId !== undefined || q.filedOn !== undefined || (q.duplicateOf !== undefined && getSetting<string>(ctx, 'group.ic_duplicate_check') === 'refuse');

/** What each open question says, in one hint. */
function questionHint(q: OpenQuestions, goOn: string): string {
  return [
    ...(q.otherItemId === undefined ? [] : ['this bill carries the number of another invoice of the partner (otherItemId): is it that one, name it there']),
    ...(q.duplicateOf === undefined ? [] : ['another bill carries the number and sum of this invoice (duplicateOf): is it this invoice, name that bill instead (ic_document_take, vendorBillId)']),
    ...(q.filedOn === undefined ? [] : ['the paper of this document is filed on another record (filedOn): is it booked there, take that back first, or it stands there as well; is that the bill of this very invoice, name it with ic_document_take (vendorBillId)']),
    `is all of this known, confirmDuplicate:true ${goOn}`,
  ].join('; ');
}

/** The same beside a success, so nothing that was confirmed goes unsaid. */
const answerOf = (q: OpenQuestions): Record<string, unknown> => ({
  ...(q.otherItemId === undefined ? {} : { otherItemId: q.otherItemId }),
  ...(q.duplicateOf === undefined ? {} : { possibleDuplicateOf: q.duplicateOf }),
  ...(q.filedOn === undefined ? {} : { filedOn: q.filedOn }),
});

/** The partner reads that its invoice was taken, once. */
function tellTaken(ctx: WorkspaceContext, item: IcReceived): Result | null {
  if (item.state !== 'sent') return null;
  const told = icOutboxSend(ctx, { kind: 'receipt_taken', itemId: item.id });
  return told.ok ? null : told;
}

/** A person names the bill that is this invoice: it stands for the item from now on, held to the sender's figures. */
function takeAsBill(ctx: WorkspaceContext, item: IcReceived, billId: unknown, confirmed: boolean): Result {
  // The partner reads «booked» of it, which is said by who may book.
  const allowed = ctx.capabilities.assert('post');
  if (!allowed.ok) return allowed;
  if (typeof billId !== 'string' || billId.length === 0) return err('invalid_input', { field: 'vendorBillId' });
  const bill = readVendorBillRow(ctx, billId);
  if (bill === undefined) return err('not_found', { vendorBillId: billId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: billId });
  const other = icItemOfLinkedBill(ctx, billId);
  if (other === item.id) return ok({ itemId: item.id, vendorBillId: billId, alreadyTaken: true });
  if (other !== undefined) return err('invalid_state', { itemId: item.id, vendorBillId: billId, reason: 'bill_of_another_item', otherItemId: other });
  const link = icLinkOf(ctx, item.id);
  if (link !== undefined && link.billId !== null && !link.billVoid) return err('already_booked', { itemId: item.id, vendorBillId: link.billId });
  const fixed = icFixedRefusal(ctx, item, billId);
  if (fixed !== null) {
    const { hint: _hint, wayOut: _wayOut, ...what } = fixed as Err & { hint?: string; wayOut?: string };
    return { ...what, vendorBillId: billId, wayOut: bill.status === 'draft' ? 'update_vendor_bill_draft' : 'void_vendor_bill' } as Err;
  }
  const open = openQuestions(ctx, item, billId);
  if (asks(ctx, open) && !confirmed) {
    return err('possible_duplicate', { itemId: item.id, vendorBillId: billId, vendorReference: bill.vendor_reference, ...open, hint: questionHint(open, 'books it with this bill') });
  }
  if (link?.draft === 'needs_review' && link.captureId !== null) {
    const gone = captureDiscard(ctx, { captureId: link.captureId });
    if (!gone.ok) return gone;
  }
  icLinkItem(ctx, item.id, { vendorBillId: billId });
  const refused = tellTaken(ctx, item) ?? icTellBooked(ctx, billId);
  if (refused !== null) return refused;
  if (asks(ctx, open)) ctx.audit.record({ entityKind: 'vendor_bill', entityId: billId, action: 'ic_duplicate_override', actor: ctx.actor, at: ctx.clock.now() });
  ctx.audit.record({ entityKind: 'vendor_bill', entityId: billId, action: 'ic_take', actor: ctx.actor, at: ctx.clock.now() });
  return ok({ itemId: item.id, vendorBillId: billId, alreadyTaken: false, ...answerOf(open) });
}

/** `ic_document_take`: the partner's invoice becomes a draft in the own Belegeingang, with its paper and its figures. */
export function icDocumentTake(ctx: WorkspaceContext, input: { itemId: string; vendorBillId?: string; confirmDuplicate?: boolean; idempotencyKey: string }): Result {
  const allowed = ctx.capabilities.assert('manage_files');
  if (!allowed.ok) return allowed;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  return inOne(ctx, 'ic_document_take', input.idempotencyKey, () => {
    const item = icReceivedItem(ctx, input.itemId);
    if (item === undefined) return err('not_found', { itemId: input.itemId });
    if (item.state === 'rejected' || item.state === 'cancelled') return err('already_closed', { itemId: item.id, state: item.state });
    if (item.kind !== 'invoice') return err('invalid_state', { itemId: item.id, reason: 'credit_note_by_hand', wayOut: 'create_vendor_credit' });
    if (input.vendorBillId !== undefined) return takeAsBill(ctx, item, input.vendorBillId, input.confirmDuplicate === true);
    const before = icLinkOf(ctx, item.id);
    if (before !== undefined && before.billId !== null) {
      if (!before.billVoid && item.state === 'booked') return err('already_booked', { itemId: item.id, vendorBillId: before.billId });
      const told = before.billVoid ? null : icTellBooked(ctx, before.billId);
      if (told !== null) return told;
      return ok({
        itemId: item.id,
        ...(before.captureId === null ? {} : { captureId: before.captureId }),
        alreadyTaken: true,
        // Its bill was voided and its paper is spent: the invoice is entered by hand, and that bill is named here.
        ...(before.billVoid ? { billVoid: true, ...nextOf(icFiledOn(ctx, icPaperOn(ctx, item))) } : { vendorBillId: before.billId }),
      });
    }
    if (before !== undefined && before.draft !== 'discarded') {
      const filed = icFiledOn(ctx, icPaperOn(ctx, item));
      return ok({ itemId: item.id, captureId: before.captureId, alreadyTaken: true, ...(before.draft === 'needs_review' ? filed : nextOf(filed)) });
    }

    const paper = icReceivedPaper(ctx, item.id);
    if (paper === null) return err('invalid_state', { itemId: item.id, reason: 'no_paper', wayOut: 'ic_document_reject' });
    const intake = captureIntake(ctx, {
      contentBase64: Buffer.from(paper).toString('base64'),
      mime: 'application/pdf',
      filename: `${(item.documentNumber ?? 'Rechnung').replace(/[^\p{L}\p{N}._-]+/gu, '-')}.pdf`,
    });
    if (!intake.ok) return intake;
    const captureId = String(intake.captureId);
    // The same paper came by another way first: that draft stands for the item, and a bill already made from it too.
    if (icItemOfCapture(ctx, captureId) !== undefined) return err('invalid_state', { itemId: item.id, captureId, reason: 'draft_of_another_item' });
    icLinkItem(ctx, item.id, { captureId });
    const link = icLinkOf(ctx, item.id);
    if (link?.draft === 'needs_review') stateFields(ctx, captureId, item);
    const told = tellTaken(ctx, item);
    if (told !== null) return told;
    ctx.audit.record({ entityKind: 'capture', entityId: captureId, action: 'ic_take', actor: ctx.actor, at: ctx.clock.now() });
    // Its bill stands already: with the sender's figures the partner reads that; with others the answer names the first.
    let differs: Record<string, unknown> | undefined;
    const billId = link?.billVoid === false ? link.billId : null;
    if (billId !== null) {
      const fixed = icFixedRefusal(ctx, item, billId) as { field?: unknown; expected?: unknown; given?: unknown } | null;
      if (fixed !== null) differs = { vendorBillId: billId, field: fixed.field, expected: fixed.expected, given: fixed.given };
      const refused = icTellBooked(ctx, billId);
      if (refused !== null) return refused;
    }
    const filed = icFiledOn(ctx, icPaperOn(ctx, item, billId ?? undefined));
    const like = [...new Set([...(billId === null ? [] : [billId]), ...icClaimsOf(ctx, item, { ownCaptureId: captureId }).vendorBillIds])];
    return ok({
      itemId: item.id,
      captureId,
      alreadyTaken: false,
      ...(intake.duplicate === true ? { linkedExisting: true } : {}),
      ...(like.length > 0 ? { possibleDuplicateOf: like } : {}),
      ...(link?.draft === 'committed' && link.billId === null ? nextOf(filed) : filed),
      ...(differs === undefined ? {} : { billDiffers: differs }),
    });
  });
}

/** `ic_document_reject`: the partner's document goes back with a reason; an own draft of it is discarded, never deleted. */
export function icDocumentReject(ctx: WorkspaceContext, input: { itemId: string; reason?: string; confirmDuplicate?: boolean; idempotencyKey: string }): Result {
  const allowed = ctx.capabilities.assert('manage_files');
  if (!allowed.ok) return allowed;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.trim() === '' || input.reason.length > REASON_MAX)) {
    return err('invalid_input', { field: 'reason', max: REASON_MAX });
  }
  return inOne(ctx, 'ic_document_reject', input.idempotencyKey, () => {
    const item = icReceivedItem(ctx, input.itemId);
    if (item === undefined) return err('not_found', { itemId: input.itemId });
    if (item.state === 'rejected') return ok({ itemId: item.id, state: 'rejected', alreadyRejected: true });
    if (item.state === 'booked') return err('already_booked', { itemId: item.id, state: item.state, ...icWayBack(item) });
    const link = icLinkOf(ctx, item.id);
    if (link !== undefined && !link.billVoid && link.billId !== null) return err('already_booked', { itemId: item.id, vendorBillId: link.billId, wayOut: 'void_vendor_bill' });
    // The partner must not read «sent back» of an invoice that is booked here: whatever may be it is asked about, all at once.
    const open = openQuestions(ctx, item);
    if (asks(ctx, open) && input.confirmDuplicate !== true) {
      return err('possible_duplicate', { itemId: item.id, ...open, hint: questionHint(open, 'sends it back all the same') });
    }
    if (link?.draft === 'needs_review' && link.captureId !== null) {
      const gone = captureDiscard(ctx, { captureId: link.captureId, ...(input.reason === undefined ? {} : { reason: input.reason }) });
      if (!gone.ok) return gone;
    }
    const sent = icOutboxSend(ctx, { kind: 'reject', itemId: item.id, payload: input.reason === undefined ? {} : { reason: input.reason.trim() } });
    if (!sent.ok) return sent;
    const at = ctx.clock.now();
    if (asks(ctx, open)) for (const id of open.duplicateOf ?? []) ctx.audit.record({ entityKind: 'vendor_bill', entityId: id, action: 'ic_duplicate_override', actor: ctx.actor, at });
    if (open.filedOn !== undefined) ctx.audit.record({ entityKind: 'capture', entityId: link?.captureId ?? item.id, action: 'ic_duplicate_override', actor: ctx.actor, at });
    ctx.audit.record({ entityKind: 'capture', entityId: link?.captureId ?? item.id, action: 'ic_reject', actor: ctx.actor, at });
    return ok({ itemId: item.id, state: sent.item.state, alreadyRejected: false, ...answerOf(open) });
  });
}
