/**
 * D342 (bills-parts, A17 US-A17.36): a booked bill due in several parts. The supplier takes a third now and the rest in two
 * months: one bill, one posting, one debt on 2000, and several days on which a part of it is due.
 *
 * Nothing of the posting moves and no part is a record of its own: the parts say WHEN the open amount falls due, the
 * payments say what is settled (`openParts` in `billDueReads.ts`). Each agreement is one append-only row.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, optionalText, requireString } from '../ledger/inputGuards.js';
import { bookToday } from '../time/day.js';
import { getSetting } from '../settings/settings.js';
import { dueByDay, nextDueOf, partsOfBill } from './billDueReads.js';
import type { BillPart } from './billDueReads.js';
import { readVendorBillRow, settledOnVendorBill, vendorBillEcho } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { liveRunOfBill } from '../payments/batchSettlement.js';

/** More would be a loan, not a bill. */
const MAX_PARTS = 60;

export interface SetVendorBillPartsInput {
  vendorBillId: string;
  /** In the order they fall due; together the amount owed. An empty list makes it one sum again. */
  parts: BillPart[];
  reason?: string;
  idempotencyKey: string;
}

function checkedParts(input: unknown, bill: VendorBillRow): BillPart[] | Result {
  if (!Array.isArray(input)) return err('invalid_input', { field: 'parts', reason: 'a list of { dueDate, amountMinor }' });
  if (input.length === 1 || input.length > MAX_PARTS) return err('invalid_input', { field: 'parts', reason: 'none, or two to sixty parts', maxParts: MAX_PARTS });
  const parts: BillPart[] = [];
  for (const [i, raw] of input.entries()) {
    const p = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<BillPart>;
    const wrongDate = requireString(p.dueDate, `parts[${i}].dueDate`) ?? optionalDate(p.dueDate, `parts[${i}].dueDate`);
    if (wrongDate !== null) return wrongDate;
    if (!Number.isSafeInteger(p.amountMinor) || (p.amountMinor as number) <= 0) return err('invalid_input', { field: `parts[${i}].amountMinor`, reason: 'a positive amount in Rappen' });
    const before = parts[i - 1]?.dueDate ?? bill.bill_date;
    if ((p.dueDate as string) < before || (i > 0 && p.dueDate === before)) {
      return err('invalid_input', { field: `parts[${i}].dueDate`, reason: i === 0 ? 'before_bill_date' : 'each part falls due after the one before', after: before });
    }
    parts.push({ dueDate: p.dueDate as string, amountMinor: p.amountMinor as number });
  }
  const sum = parts.reduce((n, p) => n + p.amountMinor, 0);
  if (parts.length > 0 && sum !== bill.payable_minor) {
    return err('invalid_input', { field: 'parts', reason: 'not_the_amount_owed', expectedMinor: bill.payable_minor, sumMinor: sum });
  }
  return parts;
}

export function setVendorBillParts(ctx: WorkspaceContext, input: SetVendorBillPartsInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.vendorBillId, 'vendorBillId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  const verb = 'set_vendor_bill_parts';
  const scopedKey = JSON.stringify([verb, input.vendorBillId, input.idempotencyKey]);
  return ctx.store.tx(() => {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, verb);
    if (replayed !== undefined) return replayed;
    const bill = readVendorBillRow(ctx, input.vendorBillId);
    if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
    if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
    if (bill.status === 'draft') return err('not_posted', { vendorBillId: bill.id, hint: 'book the bill first: its amount can still change' });
    const parts = checkedParts(input.parts, bill);
    if (!Array.isArray(parts)) return parts;
    const before = partsOfBill(ctx, bill.id);
    // Off: no new agreement. Taking one off stays possible, or a company could not leave the setting behind.
    if (parts.length > 0 && getSetting<string>(ctx, 'bills.parts') !== 'on') {
      return err('parts_off', { setting: 'bills.parts', hint: 'this company does not split what a bill owes; the setting bills.parts allows it' });
    }
    if (JSON.stringify(parts) === JSON.stringify(before)) return err('invalid_input', { field: 'parts', reason: 'nothing_to_change' });
    if (bill.payable_minor - settledOnVendorBill(ctx, bill.id) <= 0) return err('already_settled', { vendorBillId: bill.id });
    const run = liveRunOfBill(ctx, bill.id);
    if (run !== null) {
      return err('in_payment_run', { vendorBillId: bill.id, batchId: run, hint: 'take the bill out of the run (remove_payment_batch_item) or discard the run, then agree the parts' });
    }
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, verb, () => {
      const at = ctx.clock.now();
      const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
      ctx.store.db
        .prepare('INSERT INTO vendor_bill_parts (id, workspace_id, vendor_bill_id, parts_json, reason, changed_on, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('vbpt'), ctx.workspaceId, bill.id, JSON.stringify(parts), reason, bookToday(ctx), ctx.actor, at);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'set_parts', actor: ctx.actor, at });
      return ok({ vendorBillId: bill.id, before: { parts: before }, parts, vendorBill: vendorBillEcho(ctx, bill.id) });
    });
  });
}

/** The open bills due in parts, with what a run pays of each by `dueBy` (default today). */
export function listVendorBillParts(ctx: WorkspaceContext, input: { dueBy?: string } = {}): Result {
  const guard = optionalDate(input.dueBy, 'dueBy');
  if (guard) return guard;
  const day = input.dueBy ?? bookToday(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT * FROM vendor_bill b WHERE b.workspace_id = ? AND b.status = 'posted'
          AND EXISTS (SELECT 1 FROM vendor_bill_parts p WHERE p.workspace_id = b.workspace_id AND p.vendor_bill_id = b.id)
        ORDER BY b.bill_date, b.rowid`,
    )
    .all(ctx.workspaceId) as VendorBillRow[];
  const bills = [];
  for (const b of rows) {
    const settled = settledOnVendorBill(ctx, b.id);
    const openMinor = b.payable_minor - settled;
    const { dueDate, parts } = nextDueOf(ctx, b, settled);
    if (openMinor <= 0 || parts.length === 0) continue;
    bills.push({ vendorBillId: b.id, vendorReference: b.vendor_reference, currency: b.currency, openMinor, nextDueDate: dueDate, dueMinor: dueByDay(parts, openMinor, day).nowMinor, parts });
  }
  return ok({ dueBy: day, bills });
}
