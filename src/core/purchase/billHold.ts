/**
 * What a hold stops, in ONE place (D172, 26.12.2026): a payment booked by hand and, by the company's choice, a set-off.
 *
 * A HOLD SAYS "nothing happens to this bill until someone looked". The payment run always kept a held bill out
 * (`create_payment_batch`, `bill_on_hold`, `vendor_on_hold`); the verb `record_payment` did not look, so a held bill was
 * paid by whoever typed the payment. That was an error. Now the verb refuses with the run's own words, and one differing
 * case passes with `overrideHold`, from a person who may lift a hold (`pay`), kept append-only
 * (`vendor_bill_hold_override`) and in the audit.
 *
 * WHAT COUNTS AS HELD is what the bill's read calls held: a hold somebody set (`hold_reason`), papers the supplier owes
 * under `creditor_payments.vendor_papers = hold` (unless waived for this bill), and a hold on the supplier where
 * `creditor_payments.vendor_hold = honor`.
 *
 * ASSIGNING PARKED MONEY IS A PAYMENT. `allocate_payment` settles a bill with money that already left the account, so it
 * is asked exactly as `record_payment` is, under both values of the setting below, with the same override.
 *
 * WHAT IS NOT ASKED HERE. A bank line booked onto a bill states money that already left the account, and the run's own
 * settlement pays what the run was allowed to hold: both book through `recordPayment` beside the verb and are not
 * stopped. A supplier that collects by direct debit is no hold either: its collection is booked like any payment.
 *
 * SET-OFF (`bills.hold_stops`): `payment_and_set_off` (default in a new book) refuses a credit note or an Anzahlung set
 * off against a held bill; `payment` lets the set-off through, as every book did before.
 *
 * THE REASON (`bills.hold_reason`, the owner's pick of 26.12.2026): `none` (default, in every book) asks nobody why a bill
 * is held, paid past its hold or let through although papers are missing; who, when, which bill and which hold are kept as
 * before. `typed` refuses each of the three without a reason, as every book did until then. A reason that is given is
 * always kept.
 *
 * A HOLD IS A `hold_reason` THAT IS NOT EMPTY, here, in the worklist and in the payment run (`payBlock`). So a hold nobody
 * gave a reason for stores `HOLD_WITHOUT_REASON`; the bill's read then says `holdReasonGiven: false`.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { resolveContactRef } from '../sales/contact.js';
import { papersHoldText, papersOwedFor } from './vendorPapers.js';

export type BillHoldCode = 'bill_on_hold' | 'vendor_on_hold';
export interface BillHold {
  code: BillHoldCode;
  reason: string;
  /** The hold is the papers the supplier owes, not one somebody set. */
  byPapers?: true;
}
/** What a hold without a reason stores, so that it is one for everybody who asks. */
export const HOLD_WITHOUT_REASON = 'Ohne Grund';

/** No reason: nothing, or only characters nobody sees (`\p{Cf}`). */
export const saysNoReason = (reason: unknown): boolean => typeof reason !== 'string' || reason.replace(/[\s\p{Cf}]/gu, '') === '';

/** The company asks for a reason (`bills.hold_reason = typed`). */
export const holdReasonAsked = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, 'bills.hold_reason') === 'typed';

export type HoldStops = 'payment_and_set_off' | 'payment';

interface HeldRow {
  id: string;
  contact_id: string;
  hold_reason?: string | null;
}

/** The hold on this bill that counts in this book, the bill's own first, or null. */
export function holdOfBill(ctx: WorkspaceContext, bill: HeldRow): BillHold | null {
  const own = bill.hold_reason ?? null;
  if (own !== null && own !== '') return { code: 'bill_on_hold', reason: own };
  const papers = papersOwedFor(ctx, bill);
  if (papers.holds) return { code: 'bill_on_hold', reason: papersHoldText(papers.owed), byPapers: true };
  if (getSetting<string>(ctx, 'creditor_payments.vendor_hold') !== 'honor') return null;
  const vendorId = resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id;
  const profile = ctx.store.db
    .prepare('SELECT payment_hold_reason FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as { payment_hold_reason: string | null } | undefined;
  const onVendor = profile?.payment_hold_reason ?? null;
  return onVendor !== null && onVendor !== '' ? { code: 'vendor_on_hold', reason: onVendor } : null;
}

/** The supplier collects by direct debit: a run never pays its bills. Not a hold. */
export function collectsByDirectDebit(ctx: WorkspaceContext, contactId: string): boolean {
  const vendorId = resolveContactRef(ctx, contactId)?.id ?? contactId;
  const profile = ctx.store.db
    .prepare('SELECT direct_debit FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as { direct_debit: number | null } | undefined;
  return profile?.direct_debit === 1;
}

export function holdStops(ctx: WorkspaceContext): HoldStops {
  return getSetting<HoldStops>(ctx, 'bills.hold_stops');
}

/** The refusal of a payment on a held bill: the run's word, the hold's reason, and how one case passes. */
export function heldRefusal(hold: BillHold, vendorBillId: string, field?: string): Err {
  return err(hold.code, {
    ...(field === undefined ? {} : { field }),
    vendorBillId,
    holdReason: hold.reason,
    ...(hold.byPapers ? { heldByPapers: true } : {}),
    override: { field: 'overrideHold', reasonField: 'overrideHoldReason', needs: 'pay' },
    hint: 'this bill is on hold: release the hold, or pay this one case with overrideHold (and its reason where bills.hold_reason = typed)',
  });
}

/** The refusal of a set-off on a held bill, naming the setting that decides it. */
export function heldSetOffRefusal(hold: BillHold, vendorBillId: string): Err {
  return err(hold.code, {
    vendorBillId,
    holdReason: hold.reason,
    ...(hold.byPapers ? { heldByPapers: true } : {}),
    setting: 'bills.hold_stops',
    hint: 'this bill is on hold: release the hold first (bills.hold_stops = payment lets a set-off through)',
  });
}

/** One case paid in spite of its hold: who, what the hold said, and why when somebody said so (else empty). Append-only. */
export function recordHoldOverride(ctx: WorkspaceContext, input: { vendorBillId: string; paymentId: string; hold: BillHold; reason: string }): void {
  const at = ctx.clock.now();
  // Once per payment and bill (the unique index): a second caller under the same key adds no record and no audit row.
  const written = ctx.store.db
    .prepare('INSERT INTO vendor_bill_hold_override (id, workspace_id, vendor_bill_id, payment_id, hold_code, hold_reason, reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, vendor_bill_id, payment_id) DO NOTHING')
    .run(ctx.ids.next('vho'), ctx.workspaceId, input.vendorBillId, input.paymentId, input.hold.code, input.hold.reason, input.reason, ctx.actor, at);
  if (Number(written.changes) === 0) return;
  ctx.audit.record({ entityKind: 'vendor_bill', entityId: input.vendorBillId, action: 'paid_despite_hold', actor: ctx.actor, at });
}
