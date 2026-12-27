/**
 * A47: a use of an Anzahlung is taken back with every entry it booked, on one day.
 *
 *  - `releaseSupplierPrepaymentApplication` takes a set-off back (US-A47.5): the bill and the Anzahlung are both open again by
 *    its amount, from the day of the release on. `pay`, the right that sets off; its entries ask `post`, as the set-off's do.
 *  - `releaseSupplierPrepaymentUse` takes a refund or a write-off back (US-A47.7). `post`, the right that made it.
 *
 * What ends a use is the reversal of its main entry, not the row written here, so one reversed by `reverse_entry` is released
 * as well. A use of several entries (an exchange difference, a rounding) has these doors only. One key names one release.
 *
 * Money path: append-only, idempotent on rows, §H-TENANT.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, optionalText, requireString } from '../ledger/inputGuards.js';
import { reverseOwnedEntry, SUPPLIER_PREPAYMENT_APPLICATION_REVERSAL_OWNER, SUPPLIER_PREPAYMENT_USE_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { judgePostedCancel } from '../automation/cancelPostedFire.js';
import { liveRunHoldingBill, LIVE_RUN_HINT } from '../payments/batchSettlement.js';
import { bookToday } from '../time/day.js';
import { readPrepaymentUse } from './prepaymentFacts.js';
import type { PrepaymentUse } from './prepaymentFacts.js';
import { heldByKeptVat, paymentStillNeeded } from './prepaymentHolds.js';
import { guarded, prepaymentEcho, PrepaymentAbort } from './prepaymentPosting.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import { monthOpen } from './vendorCredit.js';

/** What one of the two verbs knows of its uses. */
interface Door {
  readonly verb: string;
  /** The field that names the use, in the input, in a refusal and in the answer. */
  readonly idField: 'applicationId' | 'useId';
  readonly table: 'supplier_prepayment_application_release' | 'supplier_prepayment_release';
  readonly column: 'application_id' | 'use_id';
  /** What this kind of use asks beside: null when it may go back on `date`. */
  readonly stands: (ctx: WorkspaceContext, use: PrepaymentUse, date: string) => Result | null;
  readonly record: (ctx: WorkspaceContext, use: PrepaymentUse, by: { id: string; date: string; reversalEntryId: string; key: string; at: string }) => void;
}

function release(ctx: WorkspaceContext, door: Door, use: PrepaymentUse, date: string, input: { idempotencyKey: string } & Record<string, unknown>): Result {
  const named = { [door.idField]: use.id };
  const scopedKey = JSON.stringify([door.verb, input.idempotencyKey]);
  /** One key names one release, on the ROWS: the same key for another use never answers with the first one's. */
  const keyTaken = (): Result | null => {
    const holder = ctx.store.db
      .prepare(`SELECT ${door.column} AS id FROM ${door.table} WHERE workspace_id = ? AND idempotency_key = ?`)
      .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
    if (holder === undefined || holder.id === use.id) return null;
    return err('idempotency_key_conflict', { idempotencyKey: input.idempotencyKey, [door.idField]: holder.id, reason: 'this key already released another one' });
  };
  /** What this key has answered already, also in another process: the conflict first, then the stored answer. */
  const answered = (): Result | null => keyTaken() ?? ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, door.verb) ?? null;
  const replayed = answered();
  if (replayed !== null) return replayed;

  const refusal = (): Result | null => {
    const now = readPrepaymentUse(ctx, use.id) as PrepaymentUse;
    if (now.undoneOn !== null) return err('already_released', { ...named, supplierPrepaymentId: use.prepaymentId, releasedOn: now.undoneOn, reversalEntryId: now.reversalEntryId });
    const held = door.stands(ctx, use, date);
    if (held !== null) return held;
    if (date < use.date) return err('invalid_input', { field: 'date', reason: use.kind === 'set_off' ? 'before the set-off' : 'before the use', earliestDate: use.date });
    return monthOpen(ctx, date);
  };
  const refused = refusal();
  // The same key in another process may have finished since the first look: then its answer is the answer.
  if (refused !== null) return answered() ?? refused;
  const judged = judgePostedCancel(ctx, door.verb, { ...input }, named);
  if (judged !== null) return judged;

  const answer = guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, door.verb, () => {
      // Judged again under the write lock, and thrown: nothing is written and nothing memoised twice.
      const settled = answered() ?? refusal();
      if (settled !== null) throw new PrepaymentAbort(settled);
      const reversalEntryIds = [use.entryId, ...use.moreEntryIds].map((entryId) => {
        const back = reverseOwnedEntry(ctx, { entryId, date, idempotencyKey: JSON.stringify(['supplier_prepayment_use', use.id]) }, door.verb);
        if (!back.ok) throw new PrepaymentAbort(back);
        return back.reversalId;
      });
      const at = ctx.clock.now();
      const id = ctx.ids.next('sprel');
      const reversalEntryId = reversalEntryIds[0] as string;
      door.record(ctx, use, { id, date, reversalEntryId, key: input.idempotencyKey, at });
      if (use.vendorBillId !== null) ctx.audit.record({ entityKind: 'vendor_bill', entityId: use.vendorBillId, action: 'release', actor: ctx.actor, at });
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: use.prepaymentId, action: 'release', actor: ctx.actor, at });
      return ok({
        releaseId: id,
        ...named,
        ...(use.vendorBillId !== null ? { vendorBillId: use.vendorBillId } : { useKind: use.kind }),
        supplierPrepaymentId: use.prepaymentId,
        amountMinor: use.amountMinor,
        releasedOn: date,
        reversalEntryId,
        ...(reversalEntryIds.length > 1 ? { differenceReversalEntryIds: reversalEntryIds.slice(1) } : {}),
        supplierPrepayment: prepaymentEcho(ctx, use.prepaymentId),
        ...(use.vendorBillId !== null ? { vendorBill: vendorBillEcho(ctx, use.vendorBillId) } : {}),
      });
    }),
  );
  // The memo knows the key, not the use: an answer about another one means that the key was used for it meanwhile.
  return answer.ok && answer[door.idField] !== use.id ? (keyTaken() ?? answer) : answer;
}

// --- a set-off ---------------------------------------------------------------------------------------------

/** A function, because `ledger/reverseEntry.ts` may still be loading when this module is. */
const setOffDoor = (): Door => ({
  verb: SUPPLIER_PREPAYMENT_APPLICATION_REVERSAL_OWNER,
  idField: 'applicationId',
  table: 'supplier_prepayment_application_release',
  column: 'application_id',
  stands: (ctx, use) => {
    const vendorBillId = use.vendorBillId as string;
    // A void waits for its set-offs. Only the write-off of a carried-over bill's rest voids it beside one.
    if (readVendorBillRow(ctx, vendorBillId)?.status !== 'posted') {
      return err('already_void', { applicationId: use.id, vendorBillId, hint: 'the rest of this bill was written off: 2000 would owe on a bill nobody can pay' });
    }
    const batchId = liveRunHoldingBill(ctx, vendorBillId);
    if (batchId !== null) return err('in_payment_run', { applicationId: use.id, vendorBillId, batchId, hint: LIVE_RUN_HINT });
    // A payment or a kept input VAT somebody else counts on stays: what rests on this set-off comes first (M6, O4).
    return use.billShows === 'rest' ? null : (paymentStillNeeded(ctx, vendorBillId, use.amountMinor) ?? heldByKeptVat(ctx, vendorBillId, use.id));
  },
  record: (ctx, use, by) => {
    ctx.store.db
      .prepare(
        `INSERT INTO supplier_prepayment_application_release (id, workspace_id, application_id, release_date, reversal_entry_id, idempotency_key, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(by.id, ctx.workspaceId, use.id, by.date, by.reversalEntryId, by.key, ctx.actor, by.at);
  },
});

export interface ReleaseSupplierPrepaymentApplicationInput {
  /** One set-off, `applications[].id` of `list_supplier_prepayments`. */
  applicationId: string;
  date?: string;
  idempotencyKey: string;
}

export function releaseSupplierPrepaymentApplication(ctx: WorkspaceContext, input: ReleaseSupplierPrepaymentApplicationInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.applicationId, 'applicationId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.date, 'date');
  if (guard) return guard;
  const use = readPrepaymentUse(ctx, input.applicationId);
  if (use === undefined || use.kind !== 'set_off') return err('not_found', { applicationId: input.applicationId });
  return release(ctx, setOffDoor(), use, input.date ?? bookToday(ctx), { ...input });
}

// --- a refund or a write-off -------------------------------------------------------------------------------

const useDoor = (reason: string | undefined): Door => ({
  verb: SUPPLIER_PREPAYMENT_USE_REVERSAL_OWNER,
  idField: 'useId',
  table: 'supplier_prepayment_release',
  column: 'use_id',
  stands: () => null,
  record: (ctx, use, by) => {
    ctx.store.db
      .prepare(
        `INSERT INTO supplier_prepayment_release (id, workspace_id, use_kind, use_id, release_date, reason, idempotency_key, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(by.id, ctx.workspaceId, use.kind, use.id, by.date, reason?.trim() || null, by.key, ctx.actor, by.at);
  },
});

export interface ReleaseSupplierPrepaymentUseInput {
  /** One refund or write-off, `refunds[].id` or `writeOffs[].id` of `list_supplier_prepayments`. */
  useId: string;
  date?: string;
  reason?: string;
  idempotencyKey: string;
}

export function releaseSupplierPrepaymentUse(ctx: WorkspaceContext, input: ReleaseSupplierPrepaymentUseInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.useId, 'useId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.date, 'date') ?? optionalText(input.reason, 'reason');
  if (guard) return guard;
  const use = readPrepaymentUse(ctx, input.useId);
  if (use === undefined) return err('not_found', { useId: input.useId });
  if (use.kind === 'set_off') {
    return err('invalid_input', { field: 'useId', reason: 'a set-off', applicationId: use.id, hint: `take a set-off back with ${SUPPLIER_PREPAYMENT_APPLICATION_REVERSAL_OWNER} (applicationId)` });
  }
  const today = bookToday(ctx);
  return release(ctx, useDoor(input.reason), use, input.date ?? (today < use.date ? use.date : today), { ...input });
}
