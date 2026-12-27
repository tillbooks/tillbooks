/**
 * K0 re-critic R2-H1 (lane ruling R22: the second FAIL of one class, so the approach changed): ONE table of every
 * target a settlement can name, and ONE check that every planned target still stands where the plan found it.
 *
 * THE CLASS. A settlement is planned BEFORE the write lock (the open amount, the status, the blockers are read
 * outside the transaction), and under D12 another process can move the target in between: cancel the invoice, void
 * the bill, reverse the Mahngebühr, void the Lieferantengutschrift or the Anzahlung. The first fix re-read the status
 * of a sales document only, and the re-critic posted a payment against a bill voided under it. So the check is no
 * longer written per kind at the place that settles: every kind has a row here, each row says how to read the
 * target's live status (or liveness) inside the caller's transaction and which statuses still admit a settlement, and
 * every settling write runs `targetsStillHold` over every target of its plan, under the lock, before it writes
 * anything. A kind without a row does not compile (the table is a `Record` over the kinds), and
 * `test/payments/settlement-targets-census.test.mjs` fails when a settling module names a kind the table lacks.
 *
 * The refusal is `status_changed` (expected, current) and nothing of the settlement commits: the caller reads the
 * target again and decides on its current status. A behaviour that was always wanted (a settlement never lands on a
 * target that is no longer settleable), so no setting: the alternative is books that drift.
 *
 * Reads only, §H-TENANT on every query. Leaf module: no import of the settling modules, so each of them can use it.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { err } from '../result.js';
import { currentDocumentStatus } from '../sales/documentStatusWrite.js';
import { readLiveDunningFeeItem } from '../dunning/reads.js';
import { workDayOf } from '../time/day.js';

/**
 * Every kind of target a settlement names. The first three are the `payment_allocation.target_kind` values
 * (`ALLOCATION_TARGET_KINDS` in `payment.ts`: an invoice, a credit note's refund payout and every other sales document
 * ride `document`). The last two are settled by their own verbs: a Lieferantengutschrift is set off against a bill or
 * paid back (`apply_vendor_credit`, `refund_vendor_credit`), an Anzahlung the same (`apply_supplier_prepayment`,
 * `refund_supplier_prepayment`, `write_off_supplier_prepayment`).
 */
export const SETTLEMENT_TARGET_KINDS = ['document', 'vendor_bill', 'dunning_fee', 'vendor_credit', 'supplier_prepayment'] as const;
export type SettlementTargetKind = (typeof SETTLEMENT_TARGET_KINDS)[number];

/** One row of the table: how a kind is read under the lock and what still admits a settlement. */
export interface SettlementTargetRow {
  /** The field a refusal names the target by. */
  readonly idField: string;
  /** The target's live status word, read inside the caller's transaction; null when the row is gone. */
  readonly read: (ctx: WorkspaceContext, id: string) => string | null;
  /** The statuses that still admit a settlement the plan made against this kind. */
  readonly admits: ReadonlySet<string>;
  /** The verbs whose plans name this kind (documentation, and what the census reads). */
  readonly settledBy: readonly string[];
}

/** The status column of a purchase-side row, §H-TENANT. The table name is one of the literals below, never input. */
function statusOf(table: 'vendor_bill' | 'vendor_credit' | 'supplier_prepayment') {
  return (ctx: WorkspaceContext, id: string): string | null => {
    const row = ctx.store.db.prepare(`SELECT status FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as
      | { status: string }
      | undefined;
    return row?.status ?? null;
  };
}

export const SETTLEMENT_TARGETS: Readonly<Record<SettlementTargetKind, SettlementTargetRow>> = {
  // A10's status, which A14 itself writes (`partially_paid`, `settled`). `settled` admits a D249 recovery (cash on a
  // written-off invoice); a cancelled, draft or otherwise moved document admits nothing.
  document: {
    idField: 'documentId',
    read: (ctx, id) => currentDocumentStatus(ctx, id),
    admits: new Set(['issued', 'sent', 'partially_paid', 'settled']),
    settledBy: ['record_payment', 'allocate_payment'],
  },
  // A17's lifecycle status: only a POSTED bill carries a payable (its settlement word is derived, never stored).
  vendor_bill: {
    idField: 'vendorBillId',
    read: statusOf('vendor_bill'),
    admits: new Set(['posted']),
    settledBy: ['record_payment', 'allocate_payment', 'apply_vendor_credit', 'apply_supplier_prepayment'],
  },
  // A15's fee is live while booked and its own entry not reversed (`readLiveDunningFeeItem`, the read model's own
  // predicate), judged on the book's day, exactly as the planner reads it (`readTarget` in `payment.ts`).
  dunning_fee: {
    idField: 'dunningItemId',
    read: (ctx, id) => {
      const item = ctx.store.db
        .prepare('SELECT fee_booked FROM dunning_item WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, id) as { fee_booked: number } | undefined;
      if (item === undefined) return null;
      if (item.fee_booked === 0) return 'not_booked';
      return readLiveDunningFeeItem(ctx, id, workDayOf(ctx, ctx.clock.now())) !== undefined ? 'booked' : 'reversed';
    },
    admits: new Set(['booked']),
    settledBy: ['record_payment', 'allocate_payment'],
  },
  // A49's Lieferantengutschrift: set off or paid back while posted; a void credit admits nothing.
  vendor_credit: {
    idField: 'vendorCreditId',
    read: statusOf('vendor_credit'),
    admits: new Set(['posted']),
    settledBy: ['apply_vendor_credit', 'refund_vendor_credit'],
  },
  // The Anzahlung an einen Lieferanten: applied or paid back while posted; a void one admits nothing.
  supplier_prepayment: {
    idField: 'supplierPrepaymentId',
    read: statusOf('supplier_prepayment'),
    admits: new Set(['posted']),
    settledBy: ['apply_supplier_prepayment', 'refund_supplier_prepayment', 'write_off_supplier_prepayment'],
  },
};

/** One target of a plan: its kind, its id, the status the plan judged it on, and (optional) the word it moves to. */
export interface PlannedTarget {
  readonly kind: SettlementTargetKind;
  readonly id: string;
  readonly expected: string;
  readonly to?: string;
}

/**
 * Judge every planned target again, inside the caller's transaction: null when each still carries the status the plan
 * judged it on and that status still admits a settlement; otherwise the `status_changed` refusal for the first that
 * moved (the caller throws it out of its transaction, so nothing commits and nothing is memoised). An unknown kind
 * fails closed.
 */
export function targetsStillHold(ctx: WorkspaceContext, targets: readonly PlannedTarget[]): Result | null {
  for (const target of targets) {
    const row = (SETTLEMENT_TARGETS as Readonly<Record<string, SettlementTargetRow | undefined>>)[target.kind];
    if (row === undefined) {
      return err('status_changed', { targetKind: target.kind, targetId: target.id, expected: target.expected, current: null, reason: 'unknown_settlement_target' });
    }
    const current = row.read(ctx, target.id);
    if (current !== target.expected || !row.admits.has(current)) {
      return err('status_changed', {
        targetKind: target.kind,
        [row.idField]: target.id,
        expected: target.expected,
        current,
        ...(target.to !== undefined ? { to: target.to } : {}),
        reason: 'the item moved since the settlement was planned; read it again and decide on its current status',
      });
    }
  }
  return null;
}

/**
 * What live payments have settled against one allocation target, in the target's currency: cash, Skonto with its VAT,
 * write-off and the payer's bank fee, over the allocations of POSTED payments only (a reversal re-opens the target
 * without a row rewritten). §H-TENANT on both sides of the join. `payment.ts`'s planner adds a vendor bill's set-offs
 * on top; the K0 cancel Vorschlag pins this figure for a sales document (re-critic R2-L1).
 */
export function allocationSettledMinor(ctx: WorkspaceContext, targetKind: string, targetId: string, excludePaymentId?: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.amount_minor + a.skonto_minor + a.skonto_vat_minor + a.writeoff_minor + a.fee_minor), 0) AS total
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = ?
        WHERE a.workspace_id = ? AND a.target_kind = ? AND a.target_id = ?
          AND p.status = 'posted'
          AND (? IS NULL OR a.payment_id <> ?)`,
    )
    .get(ctx.workspaceId, ctx.workspaceId, targetKind, targetId, excludePaymentId ?? null, excludePaymentId ?? null) as { total: number };
  return row.total;
}
