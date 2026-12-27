/**
 * US-A14.25: paying a customer back more than they have with us (the owner, 23.12.2026: «warn multiple times and very
 * visual ... but in the end, if the appropriate person wants to approve, then it should be approvable»).
 *
 * THE FIGURE, per customer (over merged contacts) and per currency, as the book stands now:
 *     credit = what the customer has with us (`customerPositionsOf`: open credit notes beyond their own invoice, and
 *              unallocated money, less money already handed back whatever its date)
 *              less what they owe on invoices due on or before the refund's date
 *     over   = the refund less that credit, never below zero
 * The refund's date decides only which invoices are due. A credit note's own invoice needs no due date: the credit note
 * cancels it, and the book holds that relation. An invoice without a due date is due at once (OR 75). One not due yet is
 * named, never taken off. Nothing is set off here: this is a warning, it books and moves nothing.
 *
 * CURRENCY. The part allocated to a credit note is judged in that credit note's currency, the rest in the payment's.
 *
 * WHO ASKS (`payments.refund_over_credit`). `warn` (default) refuses nothing. `reason` asks the person for a reason, at
 * the public verb `record_payment` only: a bank line's money has already left and its screen cannot ask, so the engine
 * function itself never refuses for a missing reason. `allocate_payment` moves no money and never asks.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { resolveContactRef } from '../sales/contact.js';
import { bookToday } from '../time/day.js';
import { creditTraceOf } from './creditTrace.js';
import type { CreditTrace } from './creditTrace.js';
import { creditKey, customerPositionsOf } from './customerCredit.js';
import type { OpenInvoice } from './customerCredit.js';
import { customerBalance, listOpenItems } from './openItems.js';
import type { CustomerBalanceInput, OpenItem } from './openItems.js';

export const REFUND_OVER_CREDIT_MODES = ['warn', 'reason'] as const;
export type RefundOverCreditMode = (typeof REFUND_OVER_CREDIT_MODES)[number];

/** `credited`: one of the customer's open credit notes is on this very invoice, so its open amount is in `figures` too. */
export interface RefundInvoice extends OpenInvoice {
  credited: boolean;
}

/** Where the credit comes from and where the missing money may be: other documents, other customers, bank lines. */
export interface RefundOverDetails extends CreditTrace {
  /** Before the due invoices were taken off. Below zero when more was already handed back than was there. */
  heldMinor: number;
  dueInvoices: RefundInvoice[];
  /** Named, not taken off. */
  laterInvoices: RefundInvoice[];
}

/** The details are left out, and `withheld` names the right, for a caller who may not read sales (`preview_payment`'s own right).
 * An answer kept for such a caller stays short for everybody who repeats the call. */
export interface RefundOverCredit extends Partial<RefundOverDetails> {
  code: 'refund_over_credit';
  customerId: string;
  currency: string;
  /** This payment's part in this currency, what the customer has with us, and what is too much. */
  refundMinor: number;
  creditMinor: number;
  overMinor: number;
  withheld?: 'read_sales';
}

const mayReadDetails = (ctx: WorkspaceContext): boolean => ctx.capabilities.assert('read_sales').ok;

/** What a caller without `read_sales` gets: what is too much, and nothing about other documents or other customers. */
const figureOnly = (o: RefundOverCredit): RefundOverCredit => ({
  code: o.code, customerId: o.customerId, currency: o.currency, refundMinor: o.refundMinor, creditMinor: o.creditMinor, overMinor: o.overMinor, withheld: 'read_sales',
});

/** A stored answer as THIS caller may read it: whoever booked first may have been allowed to see more. */
export function refundAnswerForReader<T extends Result>(ctx: WorkspaceContext, answer: T): T {
  if (mayReadDetails(ctx)) return answer;
  const cut = (list: unknown): unknown =>
    Array.isArray(list)
      ? list.map((w) => {
          const code = (w as { code?: unknown } | null)?.code;
          if (code === 'refund_over_credit') return figureOnly(w as RefundOverCredit);
          // US-A14.29: the earlier payments themselves, said the way `duplicatePaymentCheck` says them to such a caller.
          return code === 'payment_maybe_duplicate' ? { ...(w as object), payments: [], withheld: 'read_sales' } : w;
        })
      : list;
  const read = (a: Record<string, unknown>): Record<string, unknown> => ({
    ...a,
    ...('warnings' in a ? { warnings: cut(a.warnings) } : {}),
    ...('refundOverCredit' in a ? { refundOverCredit: cut(a.refundOverCredit) } : {}),
    // `pull_settlement` answers its import inside its own answer.
    ...(typeof a.import === 'object' && a.import !== null ? { import: read(a.import as Record<string, unknown>) } : {}),
  });
  return read(answer as Record<string, unknown>) as unknown as T;
}

/** The part of a plan this check reads (`PaymentPlan`, structurally: no import, so no cycle). */
export interface RefundPlan {
  direction: string;
  date: string;
  currency: string;
  counterpartyKind: string | null;
  counterpartyId: string | null;
  onAccountMinor: number;
  rows: readonly { targetKind: string; currency: string; allocatedMinor: number }[];
}

/** Far enough that every booked payment counts, whatever its date: money dated tomorrow has left the credit too. */
const WHATEVER_DATE = '9999-12-31';

/** The refund parts of one customer, by currency, against what they have with us. */
function overOf(ctx: WorkspaceContext, items: readonly OpenItem[], customerId: string, date: string, parts: ReadonlyMap<string, number>): RefundOverCredit[] {
  const positions = customerPositionsOf(items);
  const out: RefundOverCredit[] = [];
  const creditedIds = new Set(items.filter((i) => i.kind === 'document' && i.direction === 'outgoing').map((i) => i.creditedDocumentId));
  for (const [currency, refundMinor] of parts) {
    const position = positions.get(creditKey(customerId, currency)) ?? { customerId, currency, heldMinor: 0, parked: [], invoices: [] };
    const invoices = position.invoices.map((i) => ({ ...i, credited: creditedIds.has(i.documentId) }));
    const isDue = (i: OpenInvoice): boolean => i.dueDate === null || i.dueDate <= date;
    const dueInvoices = invoices.filter(isDue);
    const creditMinor = Math.max(0, position.heldMinor - dueInvoices.reduce((n, i) => n + i.openMinor, 0));
    const overMinor = refundMinor - creditMinor;
    if (overMinor <= 0) continue;
    const found: RefundOverCredit = { code: 'refund_over_credit', customerId, currency, refundMinor, creditMinor, overMinor };
    out.push(
      mayReadDetails(ctx)
        ? { ...found, heldMinor: position.heldMinor, dueInvoices, laterInvoices: invoices.filter((i) => !isDue(i)), ...creditTraceOf(ctx, items, position, WHATEVER_DATE) }
        : figureOnly(found),
    );
  }
  return out;
}

/** One entry per currency in which this payment hands a customer more than they have with us. Empty for anything else. */
export function refundOverCredit(ctx: WorkspaceContext, plan: RefundPlan): RefundOverCredit[] {
  if (plan.direction !== 'outgoing' || plan.counterpartyKind !== 'customer' || plan.counterpartyId === null) return [];
  const parts = new Map<string, number>();
  const add = (currency: string, minor: number): void => {
    if (minor > 0) parts.set(currency, (parts.get(currency) ?? 0) + minor);
  };
  for (const r of plan.rows) if (r.targetKind === 'document') add(r.currency, r.allocatedMinor);
  add(plan.currency, plan.onAccountMinor);
  if (parts.size === 0) return [];
  const open = listOpenItems(ctx, { asOf: WHATEVER_DATE });
  if (!open.ok) return [];
  return overOf(ctx, open.items as OpenItem[], resolveContactRef(ctx, plan.counterpartyId)?.id ?? plan.counterpartyId, plan.date, parts);
}

/**
 * `customer_balance` with `creditRefunds`: for each open credit note, what would be too much if it were paid back in full
 * today. Read as the book stands now, as a payment would be, whatever `asOf` the balance itself was asked for.
 */
export function customerBalanceWithRefunds(ctx: WorkspaceContext, input: CustomerBalanceInput): Result {
  const balance = customerBalance(ctx, input);
  if (!balance.ok) return balance;
  const open = listOpenItems(ctx, { asOf: WHATEVER_DATE });
  if (!open.ok) return open;
  const items = open.items as OpenItem[];
  const customerId = balance.customerId as string;
  const today = bookToday(ctx);
  const creditRefunds = items
    .filter((i) => i.kind === 'document' && i.direction === 'outgoing' && i.customerId === customerId)
    .flatMap((c) => overOf(ctx, items, customerId, today, new Map([[c.currency, -c.openMinor]])).map((over) => ({ documentId: c.documentId, ...over })));
  return { ...balance, creditRefunds };
}

/** The refund warnings among a payment answer's `warnings`, for a caller that passes them on. */
export function refundOversOf(warnings: unknown): RefundOverCredit[] {
  if (!Array.isArray(warnings)) return [];
  return warnings.filter((w): w is RefundOverCredit => typeof w === 'object' && w !== null && (w as { code?: unknown }).code === 'refund_over_credit');
}
