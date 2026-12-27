/**
 * THE RIGHT TO CANCEL BOOKINGS (owner, 26.12.2026): `cancel_bookings`, on top of the rights an act asks for by itself. Alone it
 * lets nobody do anything; without it nothing that is booked is taken back. A landed cost that replaces its own estimate
 * (`landed_cost_allocate_confirm`) does not ask: the estimate is not cancelled, the real cost takes its place in one step.
 *
 * WHERE IT IS ASKED. In `ledger/reverseEntry.ts`, which every mirror of an entry passes but the landed cost's, and in the verbs
 * below that take something back without one. An import that is rolled back and the mirror an accrual or a revaluation is booked
 * with do not ask: nobody cancels anything there.
 *
 * A leaf beside the registry: `ledger`, `agent/dialMap.ts` and the migration read it.
 */

import type { Capability } from './capabilities.js';
import type { WorkspaceContext } from '../context.js';
import type { Err } from '../result.js';

export const CANCEL_RIGHT = 'cancel_bookings' satisfies Capability;

/**
 * Acts that always take something booked back. They declare the right, and the agent's level «cancel» governs each.
 * No level governs `payroll_run_reverse`: no agent ever calls it.
 */
export const CANCELS_ALWAYS: readonly string[] = [
  'reverse_entry',
  'undo_bookings',
  'fx_revaluation_reverse',
  'accrual_reverse',
  'provision_reverse',
  'provision_release_reverse',
  'vat_settlement_reverse',
  'reverse_payment',
  'release_payment_allocation',
  'dunning_fee_reverse',
  'delivery_note_reverse',
  'correct_vendor_bill',
  'release_vendor_credit_application',
  'release_supplier_prepayment_application',
  'release_supplier_prepayment_use',
  'void_supplier_prepayment',
  'goods_receipt_reverse',
  'landed_cost_reverse',
  'supplier_return_reverse',
  'inventory_adjust_reverse',
  'inventory_valuation_reverse',
  'wage_journal_reverse',
  'payroll_run_reverse',
  'expense_claim_reverse',
  'asset_depreciation_run_reverse',
  'asset_transaction_reverse',
  'asset_private_share_reverse',
  'reverse_cash_count',
  'pos_sale_void',
];

/** Acts that take something booked back only for some inputs or records: the engine asks where they do. */
export const CANCELS_SOMETIMES: readonly string[] = [
  // An issued invoice or credit note; a quote, an order or a draft has no booking.
  'transition_document',
  'void_vendor_bill',
  'void_vendor_credit',
  'reopen_bank_line',
  'override_qr_match',
  'container_keep',
  // Their way back, `takeBack: true`.
  'stock_repeat_book',
  'stock_request_send',
  // An undone set-off (`set_off_undo`): the claim is owed again.
  'payroll_claim_settle',
  // The bank refused a payment that is booked.
  'import_pain002',
  // A run that set a credit note off.
  'discard_payment_batch',
  'remove_payment_batch_item',
  // A fee goes back with the letter of a customer who was given more time. The agent's level «send» governs it, not «cancel»: the
  // agent sends no reminder by itself unless a person gave it that right.
  'send_dunning_run',
];

/** Who could cancel before the right existed held one of these. The step of the book generation gives it to each such role. */
export const CANCELLED_WITH: readonly Capability[] = ['post', 'pay', 'issue', 'manage_master_data', 'procurement.landed_cost', 'cash.count', 'cash.enter'];

/** The refusal of a caller without the right, null for one who has it. */
export function cancelRightMissing(ctx: WorkspaceContext): Err | null {
  const held = ctx.capabilities.assert(CANCEL_RIGHT);
  return held.ok ? null : held;
}
