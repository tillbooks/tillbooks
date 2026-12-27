/**
 * D341 (bills-due, A17 US-A17.30): the due date of a booked bill, changed in the open. The supplier grants thirty more
 * days, and the bill stays booked as it is: no figure, no posting, no VAT moves. Each change is one append-only row
 * (`vendor_bill_due_change`), and the storage trigger lets the column move only together with that row.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, optionalText, requireString } from '../ledger/inputGuards.js';
import { bookToday } from '../time/day.js';
import { partsOfBill, dueChangeRule } from './billDueReads.js';
import { readVendorBillRow, settledOnVendorBill, vendorBillEcho } from './reads.js';
import { liveRunOfBill } from '../payments/batchSettlement.js';

export interface ChangeVendorBillDueDateInput {
  vendorBillId: string;
  dueDate: string;
  reason?: string;
  idempotencyKey: string;
}

export function changeVendorBillDueDate(ctx: WorkspaceContext, input: ChangeVendorBillDueDateInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.dueDate, 'dueDate') ??
    optionalDate(input.dueDate, 'dueDate') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  const verb = 'change_vendor_bill_due_date';
  const scopedKey = JSON.stringify([verb, input.vendorBillId, input.idempotencyKey]);
  // The reads, every guard and the write in one transaction: a payment on another connection cannot slip between them.
  return ctx.store.tx(() => {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, verb);
    if (replayed !== undefined) return replayed;
    const rule = dueChangeRule(ctx);
    if (rule === 'off') {
      return err('due_change_off', { setting: 'bills.due_change', hint: 'this company does not change the due date of a booked bill; the setting bills.due_change allows it' });
    }
    const bill = readVendorBillRow(ctx, input.vendorBillId);
    if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
    if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
    if (bill.status === 'draft') return err('not_posted', { vendorBillId: bill.id, hint: 'a draft takes its due date through update_vendor_bill_draft' });
    if (input.dueDate < bill.bill_date) return err('invalid_input', { field: 'dueDate', reason: 'before_bill_date', billDate: bill.bill_date });
    if (partsOfBill(ctx, bill.id).length > 0) return err('due_in_parts', { vendorBillId: bill.id, hint: 'the bill is due in parts: change their days with set_vendor_bill_parts' });
    if (input.dueDate === bill.due_date) return err('invalid_input', { field: 'dueDate', reason: 'nothing_to_change', dueDate: bill.due_date });
    const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
    if (rule === 'reason' && reason === null) return err('needs_reason', { field: 'reason', setting: 'bills.due_change' });
    if (bill.payable_minor - settledOnVendorBill(ctx, bill.id) <= 0) return err('already_settled', { vendorBillId: bill.id });
    const run = liveRunOfBill(ctx, bill.id);
    if (run !== null) {
      return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'take the bill out of the run (remove_payment_batch_item) or discard the run, then change the due date' });
    }
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, verb, () => {
      const at = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO vendor_bill_due_change (id, workspace_id, vendor_bill_id, old_due_date, new_due_date, reason, changed_on, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.ids.next('vbdc'), ctx.workspaceId, bill.id, bill.due_date, input.dueDate, reason, bookToday(ctx), ctx.actor, at);
      ctx.store.db.prepare('UPDATE vendor_bill SET due_date = ? WHERE workspace_id = ? AND id = ?').run(input.dueDate, ctx.workspaceId, bill.id);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'change_due_date', actor: ctx.actor, at });
      return ok({ vendorBillId: bill.id, before: { dueDate: bill.due_date }, dueDate: input.dueDate, vendorBill: vendorBillEcho(ctx, bill.id) });
    });
  });
}
