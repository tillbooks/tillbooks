/**
 * D340 (bills-fix, A17 US-A17.31): a booked bill that is wrong is taken back and opens again as a draft, in one act.
 *
 * NOTHING IS EDITED. The booked bill is voided by `voidVendorBill` itself, so every guard of a storno holds here too (a
 * paid bill, a bill in a live run, a released retention, a carried-forward bill), and its reversing entry is that verb's.
 * The copy is a new DRAFT through `createVendorBill`, so it passes every check a new bill does; it books nothing. Both
 * halves run in one transaction: a copy that is refused leaves the booked bill standing.
 *
 * THE DAY OF THE STORNO (`bills.correct_booked`). `booking_day` reverses on the day the bill was booked, so the wrong
 * booking and its storno cancel in the same VAT period and only the corrected bill remains; a day that is locked falls
 * back to today. `today` always reverses today, as `void_vendor_bill` does.
 *
 * A DISCARDED DRAFT (void, never booked) comes back the same way, as a new draft: there is no storno, because there was no
 * booking. This is the «Rückgängig» of «Verwerfen».
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { optionalText, requireString } from '../ledger/inputGuards.js';
import { icItemOfLinkedBill, icLinkItem } from '../intercompany/inboxLink.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { linkReceiptPointer } from '../files/files.js';
import { judgePostedCancel, expectationRefusal } from '../automation/cancelPostedFire.js';
import { billCostLegs, correctionEntryIds, correctionsOf, effectiveBillCoding } from './billCorrections.js';
import { billOfAnOrder, hasBookedCredit, partsOfBill } from './billDueReads.js';
import { retentionSourceOf, retentionTermOf } from './billRetention.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { linesAsInput, storedLines } from './vendorBillLines.js';
import type { StoredLine } from './vendorBillLines.js';
import { BillAbort, billPostingDay, createVendorBill, runGuarded, voidVendorBill } from './vendorBill.js';
import type { CreateVendorBillInput } from './vendorBill.js';
import { vatHeldByPrepayment, voidDayAfterPrepayment } from './prepaymentHolds.js';
import { markedBillUncorrectable } from './prepaymentMarker.js';
import { resolveContactRef } from '../sales/contact.js';
import { ownFieldsTold } from '../customization/ownValues.js';

export interface CorrectVendorBillInput {
  vendorBillId: string;
  reason?: string;
  idempotencyKey: string;
  /** The status the caller decided on (a released Vorschlag states it, as on `void_vendor_bill`). */
  expectStatus?: string;
}

export type CorrectBookedRule = 'off' | 'booking_day' | 'today';

export function correctVendorBill(ctx: WorkspaceContext, input: CorrectVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  const verb = 'correct_vendor_bill';
  const scopedKey = JSON.stringify([verb, input.vendorBillId, input.idempotencyKey]);

  return runGuarded(() =>
    ctx.store.tx(() => {
      const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, verb);
      if (replayed !== undefined) return replayed;
      const rule = getSetting<CorrectBookedRule>(ctx, 'bills.correct_booked');
      if (rule === 'off') {
        return err('correct_off', { setting: 'bills.correct_booked', hint: 'void the bill (void_vendor_bill) and record it again, or switch the setting on' });
      }
      const bill = readVendorBillRow(ctx, input.vendorBillId);
      if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
      if (bill.status === 'draft') return err('not_posted', { vendorBillId: bill.id, hint: 'a draft is changed with update_vendor_bill_draft' });
      const onAnzahlung = markedBillUncorrectable(ctx, bill.id) ?? vatHeldByPrepayment(ctx, bill);
      if (onAnzahlung !== null) return onAnzahlung;
      if (retentionSourceOf(ctx, bill.id) !== null) {
        return err('unsupported', { vendorBillId: bill.id, reason: 'retention_release', hint: 'a released retention is undone by voiding it (void_vendor_bill) and released again' });
      }
      if (billOfAnOrder(ctx, bill.id)) {
        return err('unsupported', { vendorBillId: bill.id, reason: 'bill_of_an_order', hint: 'void the bill (void_vendor_bill), then draft it from the order again (po_bill_draft) or match the new bill, so that the goods are billed once' });
      }
      if (bill.status !== 'void' && hasBookedCredit(ctx, bill.id)) {
        return err('unsupported', { vendorBillId: bill.id, reason: 'credit_note', hint: 'take the credit note back first (void_vendor_credit), then correct the bill' });
      }
      const moved = expectationRefusal(input, 'vendorBillId', bill.id, { status: bill.status });
      if (moved !== null) return moved;
      // A draft that was thrown away was never booked: nothing is taken back a second time, it only comes back as a new draft.
      // Once: with its copy already there, a second one would be the same bill twice.
      const discarded = isDiscardedDraft(bill);
      if (bill.status === 'void' && !discarded) return err('already_void', { vendorBillId: bill.id });
      if (discarded) {
        const copied = ctx.store.db.prepare('SELECT id FROM vendor_bill WHERE workspace_id = ? AND replaces_bill_id = ?').get(ctx.workspaceId, bill.id) as { id: string } | undefined;
        if (copied !== undefined) return err('already_void', { vendorBillId: bill.id, replacedByBillId: copied.id, hint: 'this discarded draft was opened again already' });
      }
      const copy = copyOf(ctx, bill);
      // Inside an automation rule the whole act is judged, not its storno alone: under `propose` a person releases both halves.
      if (bill.status === 'posted') {
        const judged = judgePostedCancel(
          ctx,
          verb,
          { vendorBillId: bill.id, idempotencyKey: input.idempotencyKey, ...(input.reason !== undefined ? { reason: input.reason } : {}) },
          { vendorBillId: bill.id, status: bill.status },
        );
        if (judged !== null) return judged;
      }

      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, verb, () => {
        const today = bookToday(ctx);
        const bookedOn = bill.entry_id === null ? today : entryDate(ctx, bill.entry_id) ?? today;
        // Corrections booked later keep their own day in the books; one storno cannot sit on several days, so it is today.
        // Nor before the day a set-off of an Anzahlung on it was taken back (A47, O1).
        const ownDay = voidDayAfterPrepayment(ctx, bill, rule === 'booking_day' && correctionEntryIds(ctx, bill.id).length === 0 ? bookedOn : today, bookedOn);
        // Both inner writes take a minted key (K1): a derived one could be spent on the public verb first. A retry of this verb
        // is answered by its own record above.
        const takeBack = (date: string): Result =>
          voidVendorBill(ctx, {
            vendorBillId: bill.id,
            date,
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            idempotencyKey: `${verb}:${ctx.ids.next('fix')}`,
          });
        let reversedOn = ownDay;
        let voided: Result = discarded ? ok({ reversalEntryId: null }) : takeBack(ownDay);
        const locked = !voided.ok && voided.error === 'period_locked' && ownDay !== today;
        if (locked) voided = takeBack((reversedOn = today));
        if (!voided.ok) throw new BillAbort(voided);

        const drafted = createVendorBill(ctx, { ...copy.input, idempotencyKey: `${verb}:${ctx.ids.next('fix')}` }, { ownFieldsFollow: true });
        if (!drafted.ok) throw new BillAbort({ ...drafted, step: 'copy', replacesBillId: bill.id } as Result);
        const id = (drafted as unknown as { vendorBillId: string }).vendorBillId;
        const db = ctx.store.db;
        db.prepare('UPDATE vendor_bill SET replaces_bill_id = ?, hold_reason = ?, held_by = ?, held_at = ? WHERE workspace_id = ? AND id = ?').run(
          bill.id, bill.hold_reason ?? null, bill.held_by ?? null, bill.held_at ?? null, ctx.workspaceId, id,
        );
        carryBeside(ctx, bill, id);
        // A46 K3: the copy is the same invoice of the partner company, so it stands for the item and the sender's figures hold
        // for it too. An invoice with a booked bill cannot go back, so the item is never a closed one here.
        const itemId = icItemOfLinkedBill(ctx, bill.id);
        if (itemId !== undefined) icLinkItem(ctx, itemId, { vendorBillId: id });
        const behind = [...copy.notCarried, ...staysBehind(ctx, bill.id)];
        ctx.audit.record({ entityKind: 'vendor_bill', entityId: id, action: 'replace', actor: ctx.actor, at: ctx.clock.now() });
        return ok({
          vendorBillId: id,
          replacesBillId: bill.id,
          reversalEntryId: (voided as unknown as { reversalEntryId: string | null }).reversalEntryId,
          reversedOn: discarded ? null : reversedOn,
          // The day the bill stood on in the books, and the one its untouched copy would book on: with `reversedOn` equal to
          // both, booking the copy again leaves every VAT period as it was.
          bookedOn: discarded ? null : bookedOn,
          booksOn: billPostingDay(ctx, readVendorBillRow(ctx, id) as VendorBillRow),
          vendorBill: vendorBillEcho(ctx, id),
          // The booking day is locked: the copy keeps its date, which the lock will refuse, so a person decides its day.
          ...(locked ? { bookingDayLocked: bookedOn } : {}),
          ...(behind.length > 0 ? { notCarried: behind } : {}),
          ...ownFieldsTold(ctx, 'vendor_bill', id),
        });
      });
    }),
  );
}

/**
 * A draft thrown away before it was ever booked. A bill carried forward at the cutover has no entry of its own either, but
 * its debt was real: written off, it is settled and never comes back.
 */
function isDiscardedDraft(bill: VendorBillRow): boolean {
  return bill.status === 'void' && bill.entry_id === null && bill.reversal_entry_id === null && bill.origin !== 'migrated';
}

function entryDate(ctx: WorkspaceContext, entryId: string): string | undefined {
  return (ctx.store.db.prepare('SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entryId) as { date: string } | undefined)?.date;
}

/**
 * The booked bill as the input of a new one. Its coding is what the books say NOW (`effectiveBillCoding`), so a bill
 * moved to another account does not fall back. A bill with several lines keeps them as typed: which line a
 * reclassification meant is not recorded, so the answer says it was not carried instead of guessing.
 */
function copyOf(ctx: WorkspaceContext, bill: VendorBillRow): { input: Omit<CreateVendorBillInput, 'idempotencyKey'>; notCarried: string[] } {
  const coding = effectiveBillCoding(ctx, bill);
  const stored = storedLines(ctx, bill.id);
  const plainLine = stored.length === 1 && !stored[0]?.splits_json;
  const corrections = correctionsOf(ctx, bill.id);
  // Only another VAT code re-prices the bill; an account or cost centre move leaves its VAT, a stated one included.
  const recoded = corrections.some((c) => c.kind === 'vat');
  // A split names amounts of its line, so a line whose amount would change is not re-read: the answer says so.
  const linesTakeCode = recoded && stored.length > 0 && (bill.amount_is_gross === 1 || stored.every((l) => !l.splits_json));
  // A corrected VAT code kept the supplier's total and moved the net, so the total is what the copy starts from.
  const repriced = recoded && bill.amount_is_gross !== 1 && (stored.length === 0 || linesTakeCode);
  const gross = bill.amount_is_gross === 1 || repriced;
  const lines = linesAsInput(stored);
  if (linesTakeCode) {
    lines.forEach((line, i) => {
      line.taxCode = coding.taxCode ?? 'none';
      delete line.taxAmountMinor;
      if (!repriced) return;
      line.amountMinor = Math.abs((stored[i] as StoredLine).gross_minor);
      delete line.quantity;
      delete line.unitPriceMinor;
    });
  }
  const only = lines[0];
  if (plainLine && coding.corrected && only !== undefined) {
    // The cost centre of a line is on the line, not on the head a correction row repeats: the books say which it is now.
    const legs = billCostLegs(ctx, bill);
    const costCenter = legs.length === 1 ? (legs[0]?.costCenter ?? null) : coding.costCenterId;
    if (costCenter === null) delete only.costCenterId;
    else only.costCenterId = costCenter;
    only.accountId = coding.expenseAccountId;
  }
  const given = <T>(key: string, value: T | null | undefined): Record<string, T> => (value === null || value === undefined ? {} : { [key]: value });
  const retention = retentionTermOf(ctx, bill.id);
  return {
    notCarried: [
      ...(corrections.some((c) => c.kind === 'reclass') && stored.length > 0 && !plainLine ? ['reclassification'] : []),
      ...(recoded && stored.length > 0 && !linesTakeCode ? ['vat_code'] : []),
      ...(partsOfBill(ctx, bill.id).length > 0 ? ['parts'] : []),
    ],
    input: {
      vendorId: resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id,
      billDate: bill.bill_date,
      currency: bill.currency,
      amountMinor: gross ? bill.gross_minor : coding.netMinor,
      amountIsGross: gross,
      taxCode: coding.taxCode,
      expenseAccountId: coding.expenseAccountId,
      ...(lines.length === 0 && !recoded ? given('taxAmountMinor', bill.tax_stated_minor) : {}),
      ...given('dueDate', bill.due_date),
      ...given('supplyDate', bill.supply_date),
      ...given('vendorReference', bill.vendor_reference),
      ...given('costCenterId', coding.costCenterId),
      ...given('projectId', bill.project_id),
      ...given('fxRate', bill.fx_rate),
      ...given('receiptRef', bill.receipt_ref),
      ...given('paymentReferenceKind', bill.payment_reference_kind),
      ...given('paymentReference', bill.payment_reference),
      ...given('paymentMessage', bill.payment_message),
      ...given('receivedDate', bill.received_date),
      ...given('title', bill.title),
      ...(bill.without_bill === 1 ? { withoutBill: true } : {}),
      ...given('note', bill.note),
      ...given('ownerActor', bill.owner_actor),
      ...(retention === null ? {} : retention.rateBp !== null ? { retentionRateBp: retention.rateBp } : { retentionMinor: retention.amountMinor }),
      ...(lines.length > 0 ? { lines } : {}),
      // The person already decided about this bill once; what is asked again is only the bill's own content.
      confirmDuplicate: true,
    } as Omit<CreateVendorBillInput, 'idempotencyKey'>,
  };
}

/** What still names the voided bill, because it stands by itself: the draft of a credit note for it, an asset made from it. */
function staysBehind(ctx: WorkspaceContext, billId: string): string[] {
  const db = ctx.store.db;
  const credit = db.prepare("SELECT 1 FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status <> 'void' LIMIT 1").get(ctx.workspaceId, billId);
  const asset = db.prepare("SELECT 1 FROM asset WHERE workspace_id = ? AND purchase_document_type = 'vendor_bill' AND purchase_document_id = ? LIMIT 1").get(ctx.workspaceId, billId);
  const added = db
    .prepare("SELECT 1 FROM asset_transaction WHERE workspace_id = ? AND source_document_type = 'vendor_bill' AND source_document_id = ? LIMIT 1")
    .get(ctx.workspaceId, billId);
  const landed = db
    .prepare("SELECT 1 FROM landed_cost_voucher v, json_each(COALESCE(v.source_bill_ids, '[]')) j WHERE v.workspace_id = ? AND j.value = ? LIMIT 1")
    .get(ctx.workspaceId, billId);
  return [
    ...(credit !== undefined ? ['vendor_credit'] : []),
    ...(asset !== undefined || added !== undefined ? ['asset'] : []),
    ...(landed !== undefined ? ['landed_cost'] : []),
  ];
}

/** What hangs on the bill and not in it: its Skonto, its own fields and its files follow the copy. */
function carryBeside(ctx: WorkspaceContext, bill: VendorBillRow, copyId: string): void {
  const db = ctx.store.db;
  const at = ctx.clock.now();
  const term = db.prepare("SELECT rate_bp, until_date, rate2_bp, until2_date FROM skonto_term WHERE workspace_id = ? AND scope_kind = 'bill' AND scope_id = ?").get(ctx.workspaceId, bill.id) as
    | { rate_bp: number; until_date: string | null; rate2_bp: number | null; until2_date: string | null }
    | undefined;
  if (term !== undefined) {
    db.prepare(
      `INSERT INTO skonto_term (id, workspace_id, scope_kind, scope_id, rate_bp, days, until_date, rate2_bp, until2_date, idempotency_key, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, 'bill', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(ctx.ids.next('skonto'), ctx.workspaceId, copyId, term.rate_bp, term.until_date, term.rate2_bp, term.until2_date, `correct_vendor_bill:${copyId}`, ctx.actor, at, ctx.actor, at);
  }
  // The copy is the same bill: it says of its own fields what that one says, an emptied one included, so the start values
  // every new bill begins with go first.
  db.prepare("DELETE FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ?").run(ctx.workspaceId, copyId);
  const fields = db
    .prepare("SELECT field_def_id, value FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? ORDER BY rowid")
    .all(ctx.workspaceId, bill.id) as { field_def_id: string; value: string }[];
  for (const f of fields) {
    db.prepare(
      `INSERT INTO custom_field_value (id, workspace_id, field_def_id, entity_kind, entity_id, value, created_at, updated_at) VALUES (?, ?, ?, 'vendor_bill', ?, ?, ?, ?)`,
    ).run(ctx.ids.next('cfv'), ctx.workspaceId, f.field_def_id, copyId, f.value, at, at);
  }
  const files = db
    .prepare("SELECT id FROM stored_file WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? AND id <> ? AND pending_delete = 0 AND NOT EXISTS (SELECT 1 FROM stored_file n WHERE n.workspace_id = stored_file.workspace_id AND n.supersedes_id = stored_file.id) ORDER BY rowid")
    .all(ctx.workspaceId, bill.id, bill.receipt_ref ?? '') as { id: string }[];
  for (const f of files) {
    const linked = linkReceiptPointer(ctx, f.id, 'vendor_bill', copyId);
    if (linked !== undefined && !linked.ok) throw new BillAbort({ ...linked, step: 'files', replacesBillId: bill.id } as Result);
  }
}
