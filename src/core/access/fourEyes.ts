/**
 * D281 `sod-one-key` (owner, 17.12.2026): «NICHT DIESELBE PERSON», ONE TABLE FOR EVERY DOCUMENT KIND.
 *
 * Before this module the rule had four shapes: fixed at the supplier bill (`vendorBill.ts`, the drafter never
 * approves), a setting at the payment run (`creditor_payments.release_by_other`), another at the requisition
 * (`requisitions.self_approve`), and nothing at all at the order and the order change. An audit that asks "where
 * does four eyes apply?" now reads one table, and every site asks it the same way (`fourEyesOn`).
 *
 * D172: each kind keeps one setting; a new kind's key takes the shared values `off` · `other_person`. The keys built
 * before this table keep their own words (`on`, `forbidden`) and are read here as the alias of `other_person`, so no
 * stored value moves. The supplier bill stays fixed on (D237, `kr-appr-threshold`): its approval is the posting.
 * The payroll run joined with its build (`loh-run-release`, `payroll.run_release_by_other`; the payroll engine keeps
 * its own check, this row is the overview's). The two IBAN confirmations join when their build lands
 * (`sod-iban-self-confirm`).
 *
 * Who counts as "the same person" is `samePerson` (`capability.ts`): a personal token counts as its minter.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

/** The document kinds whose approval can be refused to the person who entered them. */
export const FOUR_EYES_KINDS = ['vendor_bill', 'payment_run', 'payroll_run', 'requisition', 'purchase_order', 'po_amendment', 'price_change', 'credit_limit', 'cancellation'] as const;
export type FourEyesKind = (typeof FOUR_EYES_KINDS)[number];

/** One row: the key that carries the rule (null: fixed), and the stored value that means «nicht dieselbe Person». */
export interface FourEyesRow {
  readonly kind: FourEyesKind;
  readonly key: string | null;
  readonly otherPersonValue: string | null;
}

/** The setting of the second person for cancelling. */
export const FOUR_EYES_CANCEL_KEY = 'approvals.cancel_bookings';

/** The table, in the order the Freigaben overview lists the kinds. */
export const FOUR_EYES: readonly FourEyesRow[] = [
  { kind: 'vendor_bill', key: null, otherPersonValue: null },
  { kind: 'payment_run', key: 'creditor_payments.release_by_other', otherPersonValue: 'on' },
  { kind: 'payroll_run', key: 'payroll.run_release_by_other', otherPersonValue: 'on' },
  { kind: 'requisition', key: 'requisitions.self_approve', otherPersonValue: 'forbidden' },
  { kind: 'purchase_order', key: 'purchasing.approve_by_other', otherPersonValue: 'other_person' },
  { kind: 'po_amendment', key: 'purchasing.approve_by_other', otherPersonValue: 'other_person' },
  // D00 G1 (US-D00.48, row preis-approve): a list price waits for another person (`decidePriceChange`).
  { kind: 'price_change', key: 'items.price.approval', otherPersonValue: 'by_other' },
  // D343 (US-C00.38): a customer's higher credit limit waits for another person (`decideCreditLimit`).
  { kind: 'credit_limit', key: 'contacts.limit_approval', otherPersonValue: 'by_other' },
  // Owner, 26.12.2026: whoever cancels a booking asks, another person says yes (`secondPerson.ts`).
  { kind: 'cancellation', key: FOUR_EYES_CANCEL_KEY, otherPersonValue: 'other_person' },
];

function rowOf(kind: FourEyesKind): FourEyesRow {
  return FOUR_EYES.find((r) => r.kind === kind) as FourEyesRow;
}

/** Whether this book refuses the approval of `kind` to the person who entered the document. */
export function fourEyesOn(ctx: WorkspaceContext, kind: FourEyesKind): boolean {
  const row = rowOf(kind);
  if (row.key === null) return true;
  return getSetting<string>(ctx, row.key) === row.otherPersonValue;
}

/** Every kind with its key and whether the rule is in force here: the answer to "where does four eyes apply?". */
export function fourEyesOverview(ctx: WorkspaceContext): Array<{ kind: FourEyesKind; key: string | null; on: boolean }> {
  return FOUR_EYES.map((r) => ({ kind: r.kind, key: r.key, on: fourEyesOn(ctx, r.kind) }));
}
