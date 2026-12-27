/**
 * A47: what a standing or a past set-off of an Anzahlung forbids on the bill it met, and on the Anzahlungsrechnung itself.
 * Each question answers a refusal that names the row to take back first, or null. Reads only.
 * The rules and their cases: docs/planning/design/supplier-prepayment-paper.md, §3 (N4, O1, O4) and §7 (H4, N11).
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { claimBreaksUntil, claimedInputVat, goneForGood, paidOf, prepaymentOfBill } from './prepaymentBooked.js';
import { creditsOfPrepayment, setOffsOnBill, usesOfPrepayment } from './prepaymentFacts.js';
import type { PrepaymentUse } from './prepaymentFacts.js';
import { markerOf } from './prepaymentMarker.js';
import type { VendorBillRow } from './reads.js';

const standing = (uses: readonly PrepaymentUse[]): PrepaymentUse[] => uses.filter((u) => u.undoneOn === null);
const latest = (days: readonly (string | null)[]): string | null => days.filter((d): d is string => d !== null).sort().at(-1) ?? null;
/** The two verbs that take a use back, for a hint about uses of any kind. */
export const RELEASE_ANY_USE = 'release_supplier_prepayment_application for a set-off, release_supplier_prepayment_use for a refund or a write-off';
const RELEASE_FIRST = 'take the set-off back first (release_supplier_prepayment_application), then set it off again';

const held = (bill: VendorBillRow, reason: string, uses: readonly PrepaymentUse[]): Result =>
  err('prepayment_set_off', { vendorBillId: bill.id, reason, useIds: uses.map((u) => u.id), supplierPrepaymentIds: [...new Set(uses.map((u) => u.prepaymentId))], hint: RELEASE_FIRST });

/** May this booked bill be voided on `date`? Asked for every bill; without a date it answers for the day itself. */
export function voidHeldByPrepayment(ctx: WorkspaceContext, bill: VendorBillRow, date: string, bookedOn: string): Result | null {
  const onIt = setOffsOnBill(ctx, bill.id);
  // A set-off that lowers the bill is a settlement and refused as such; one on a bill that shows only the rest is not.
  const rest = standing(onIt).filter((u) => u.billShows === 'rest');
  if (rest.length > 0) return held(bill, 'its cost holds an Anzahlung', rest);
  const own = markerOf(ctx, bill.id) === undefined ? undefined : prepaymentOfBill(ctx, bill.id);
  if (own !== undefined) {
    const uses = usesOfPrepayment(ctx, own.id);
    const credits = creditsOfPrepayment(ctx, own.id);
    const live = credits.filter((c) => c.undoneOn === null);
    if (standing(uses).length > 0 || live.length > 0) {
      return err('prepayment_used', {
        vendorBillId: bill.id,
        supplierPrepaymentId: own.id,
        useIds: standing(uses).map((u) => u.id),
        vendorCreditIds: live.map((c) => c.id),
        hint: `take its uses back (${RELEASE_ANY_USE}) and void its credit notes (void_vendor_credit) first`,
      });
    }
    const floor = latest([bookedOn, ...uses.map((u) => u.undoneOn), ...credits.map((c) => c.undoneOn)]) as string;
    if (date < floor) return err('invalid_input', { field: 'date', reason: floor === bookedOn ? 'before the Anzahlungsrechnung was booked' : 'before its last use was taken back', earliestDate: floor });
  }
  const released = latest(onIt.map((u) => u.undoneOn));
  return released !== null && date < released ? err('invalid_input', { field: 'date', reason: 'before the set-off of an Anzahlung was taken back', vendorBillId: bill.id, earliestDate: released }) : null;
}

/** The earliest day a void without a date may take: today, or the later day one of the rules above names. */
export function voidDayAfterPrepayment(ctx: WorkspaceContext, bill: VendorBillRow, today: string, bookedOn: string): string {
  const own = markerOf(ctx, bill.id) === undefined ? undefined : prepaymentOfBill(ctx, bill.id);
  const mine = own === undefined ? [] : [bookedOn, ...usesOfPrepayment(ctx, own.id).map((u) => u.undoneOn), ...creditsOfPrepayment(ctx, own.id).map((c) => c.undoneOn)];
  return latest([today, ...mine, ...setOffsOnBill(ctx, bill.id).map((u) => u.undoneOn)]) as string;
}

/** Another VAT code, or a correction of the whole bill, while a set-off carries VAT or was made with a choice (N4). */
export function vatHeldByPrepayment(ctx: WorkspaceContext, bill: VendorBillRow): Result | null {
  const uses = standing(setOffsOnBill(ctx, bill.id)).filter((u) => u.taxMinor !== 0 || u.vatChoice !== null || u.billShows === 'rest');
  return uses.length === 0 ? null : held(bill, 'a set-off was measured on its input VAT', uses);
}

/** Another cost account, while a set-off booked on the old one: only the rest shown, a VAT kept, or a difference on the cost. */
export function accountHeldByPrepayment(ctx: WorkspaceContext, bill: VendorBillRow, costAccountIds: readonly string[]): Result | null {
  const touched = ctx.store.db.prepare('SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ? LIMIT 1');
  const own = prepaymentOfBill(ctx, bill.id)?.prepayment_account_id;
  const uses = standing(setOffsOnBill(ctx, bill.id)).filter((u) =>
    [u.entryId, ...u.moreEntryIds].some((entryId) => costAccountIds.some((id) => id !== own && touched.get(ctx.workspaceId, entryId, id) !== undefined)),
  );
  return uses.length === 0 ? null : held(bill, 'a set-off booked on its cost account', uses);
}

/**
 * Something takes `taxMinor` of the bill's input VAT back on `date` (a credit note, another VAT code): never below what the
 * set-offs of Anzahlungen gave back, now or on a day of the past on which one stood (N4, O1).
 */
export function claimHeldByPrepayment(ctx: WorkspaceContext, bill: VendorBillRow, taxMinor: number, date: string): Result | null {
  if (setOffsOnBill(ctx, bill.id).length === 0) return null;
  const until = claimBreaksUntil(ctx, bill, taxMinor, date);
  if (until === null) return null;
  if (until === 'never') {
    return err('prepayment_set_off', {
      vendorBillId: bill.id,
      reason: 'less input VAT than its set-offs gave back',
      claimedInputVatMinor: claimedInputVat(ctx, bill),
      taxAmountMinor: taxMinor,
      useIds: standing(setOffsOnBill(ctx, bill.id)).map((u) => u.id),
      hint: RELEASE_FIRST,
    });
  }
  return err('invalid_input', { field: 'date', reason: 'on that day a set-off had given this input VAT back already', vendorBillId: bill.id, earliestDate: until });
}

/** An input VAT kept by choice was measured on the bill as it stood: another set-off, a credit note or a Skonto on it must stay (O4). */
export function heldByKeptVat(ctx: WorkspaceContext, vendorBillId: string, exceptUseId?: string): Result | null {
  const uses = standing(setOffsOnBill(ctx, vendorBillId)).filter((u) => u.vatChoice === 'keep' && u.id !== exceptUseId);
  if (uses.length === 0) return null;
  return err('prepayment_set_off', { vendorBillId, reason: 'a set-off keeps input VAT that was measured on this', useIds: uses.map((u) => u.id), supplierPrepaymentIds: [...new Set(uses.map((u) => u.prepaymentId))], hint: 'take that set-off back first (release_supplier_prepayment_application)' });
}

/**
 * Money that paid an Anzahlungsrechnung is about to be taken back (`minor` of it): refunds and write-offs of the Anzahlung
 * must stay covered by what remains paid (M6). Null when they are, and for every other bill.
 */
export function paymentStillNeeded(ctx: WorkspaceContext, vendorBillId: string, minor: number): Result | null {
  const row = prepaymentOfBill(ctx, vendorBillId);
  if (row === undefined || row.status !== 'posted') return null;
  const gone = goneForGood(ctx, row);
  if (gone === 0 || paidOf(ctx, row) - minor >= gone) return null;
  return err('prepayment_used', {
    vendorBillId,
    supplierPrepaymentId: row.id,
    useIds: standing(usesOfPrepayment(ctx, row.id)).filter((u) => u.kind !== 'set_off').map((u) => u.id),
    reason: 'it was paid back or written off, so it must stay paid',
    hint: 'take the refund or the write-off back first (release_supplier_prepayment_use)',
  });
}
