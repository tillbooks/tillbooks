/**
 * A16, the Debitoren verb surface: "welche Rechnungen sind offen?" answered the same way for both faces.
 *
 * Six tools, four of them read models and two writes: the aging bucket configuration, and the note on a
 * customer with its day (a task of E03, US-A16.15). Beyond those A16 posts nothing, settles nothing, and sends nothing. The Mahnen action a caller
 * will reach for from this list is deliberately ABSENT here, because it is A15's write verb
 * (`propose_dunning_run`) and duplicating it would be a second dunning path (§5, P8). Recording a
 * payment against an open item is likewise A14's `record_payment`.
 *
 * ONE VOCABULARY across both faces, the rule A14 established. The Studio's word for this surface is
 * **Offene Posten** and the list itself is the **OP-Liste**; a parked customer credit is a
 * **Guthaben**, never "on-account"; the reconciliation target is **1100 Debitoren** by its
 * Kontenrahmen KMU number, never "the receivables account". A tool description is the only thing an
 * agent has to pick a verb with, so it speaks the product's own language.
 *
 * EVERY READ REPORTS ITS OWN RECONCILIATION. `reconciled` is on the response rather than assumed,
 * so an agent that reads this list can tell the human whether the figure it just quoted ties to the
 * ledger. That is the difference between a receivables answer and a plausible one.
 *
 * Defined here rather than inline in `registry.ts` for the reason §H-FX and A14 both established:
 * the registry is one append-only tool list that several capability branches append to at once, so
 * the smaller the hunk, the cheaper the merge. The helpers arrive as a parameter to keep the module
 * graph acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  agingReport,
  getAgingBucketConfig,
  setAgingBucketConfig,
  setFollowUp,
} from '../core/debtors/index.js';
import { DELAY_QUANTILE_DEFAULT, DELAY_QUANTILE_MAX, DELAY_QUANTILE_MIN, MIN_SAMPLES } from '../core/liquidity/delay.js';
import { customerBalanceWithRefunds } from '../core/debtors/refundCredit.js';
import { listOpenItemsWithStanding } from '../core/sales/standingMarks.js';
import type { ActionKind } from './actionKind.js';

export interface DebtorActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
}

export function debtorActions(h: DebtorActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;

  const BOOL = { type: 'boolean' } as const;

  /** The bucket boundaries: a list of day counts, strictly increasing, all positive. */
  const BOUNDARIES = { type: 'array', items: { type: 'integer' } } as const;

  return [
    ctxAction(
      'list_open_items',
      'read',
      `The OP-Liste: every unpaid or partly-paid invoice with its open amount, due date, days overdue and aging bucket, plus every parked customer payment. A parked payment carries its direction: incoming is a Guthaben the customer holds and reads NEGATIVE, outgoing is a refund not yet matched and reads POSITIVE. Reports bucket subtotals in the invoice currency (bucketTotals) and in base currency (baseBucketTotals, the only one that is an amount when several currencies are open), the grand total both ways, and whether the base total reconciles to account 1100 Debitoren as of the same date. Pass asOf to see the receivables exactly as they stood on a past cut-off (payments after it are ignored). Filter by customerId or currency to narrow the table without changing what reconciled means. Pass worklist: true to also get what to do next, each customer whole in one group: named by a proposed Mahnlauf, late and already reminded, late without a reminder, a credit to assign, nothing due, with days late, reminder level and sums; dueByCurrency is what their invoices ask for, credits what stands against it per currency (never taken off, negative for a payment out not matched yet), unassigned the part of it received without an invoice, and payableMinor on each document what a payment can still settle on it (send both back as seenOpen of record_payment); reminder says per invoice and customer the last letter and its day, the level a drafted run holds it for, and the next level with the first day it may go out. Pass expectedPay: true to also get, per open invoice, the day it will probably be paid (expectedPay.date): CALCULATED from how late the settled invoices of that customer were paid (of all customers when it has fewer than ${MIN_SAMPLES}), the same calculation as liquidity_forecast before its bank-day shift, never a promise; date is null with a reason when the invoice is already later than any past payment. delayQuantile (${DELAY_QUANTILE_MIN} to ${DELAY_QUANTILE_MAX}, default ${DELAY_QUANTILE_DEFAULT}) is the share of past payments that had arrived by then. Pass standing: true to also get standing, one row for each customer on the list about whom something stands: state (blocked, paused, inactive, or active), blockedAt, pausedTo, activeUntil, creditLimitMinor, overLimit (what they owe and have on order is above the limit, the figure of contacts_exposure; null when it could not be worked out whole) and paidBy, the head office that pays their invoices (named only to a reader of master data). A customer with nothing to say has no row. standing is always of today, whatever asOf says: a list as of a past day carries today's marks, not those of that day, and standingAsOf names the day they are of. Reads only.`,
      ctxSchema({ asOf: STR, customerId: STR, currency: STR, worklist: BOOL, standing: BOOL, expectedPay: BOOL, delayQuantile: { type: 'integer', minimum: DELAY_QUANTILE_MIN, maximum: DELAY_QUANTILE_MAX } }),
      (ctx, input) => listOpenItemsWithStanding(ctx, input as never),
    ),
    ctxAction(
      'customer_balance',
      'read',
      `What one customer owes: their total open amount, the split across aging buckets in both the invoice currency and base currency, how many days their oldest overdue item has been outstanding, and any parked payment attached to them. onAccountMinor is reported positive for a Guthaben, so it comes out negative when what is parked is an unmatched refund: read the direction on the row rather than the sign of the total. followUp is the open note on this customer with the day to come back to (open_items_followup), null when there is none, followUpHidden when you may not read tasks. Pass history: true to also get what happened since the oldest open item, newest first: reminder letters (level, runId), payments per invoice and credits still waiting. US-A14.25: creditRefunds names each open credit note that could not be paid back in full today without handing out more than the customer has with us (overMinor), with the figures behind it. An unknown customer reads as an empty balance rather than an error. Reads only.`,
      ctxSchema({ customerId: STR, asOf: STR, history: BOOL }, ['customerId']),
      (ctx, input) => customerBalanceWithRefunds(ctx, input as never),
    ),
    ctxAction(
      'aging_report',
      'read',
      `The receivables summary: the open items of list_open_items totalled per bucket and per customer, largest debtor first. baseByBucket is in base currency and ties to baseTotalOpenMinor; byBucket is the invoice-currency sum. claims says what is still owed after each invoice's own credit notes: overdue, dueOnDay, notDue with counts (feeOnlyCount: only reminder fees left); use claims.overdue, not baseOverdueMinor, to say what is overdue. Carries the reconciliation flag against 1100 Debitoren. Reads only.`,
      ctxSchema({ asOf: STR }),
      (ctx, input) => agingReport(ctx, input as never),
    ),
    ctxAction(
      'get_aging_bucket_config',
      'read',
      `The day thresholds the aging buckets cut at, and whether this workspace chose them or is on the shipped default of 30/60/90 days. Also returns the bucket keys those boundaries produce. Reads only.`,
      ctxSchema(),
      (ctx) => getAgingBucketConfig(ctx),
    ),
    ctxAction(
      'set_aging_bucket_config',
      'write:reversible:internal',
      `Redefine where the aging buckets cut, as a strictly increasing list of positive day counts (the default [30, 60, 90] gives 0-30, 31-60, 61-90 and 90+). This changes the VIEW only: the buckets re-partition the same receivables total and can never change it, and the reconciliation to 1100 Debitoren holds for any boundary set. It is a DACH reporting convention, not a statutory figure, and it is not a dunning deadline (A15 owns those). A repeat call under the same idempotencyKey writes nothing.`,
      ctxSchema({ boundariesDays: BOUNDARIES, idempotencyKey: STR }, ['boundariesDays', 'idempotencyKey']),
      (ctx, input) => setAgingBucketConfig(ctx, input as never),
    ),
    ctxAction(
      'open_items_followup',
      'write:reversible:internal',
      `Set the ONE open note on a customer who owes money and the day to come back to them (Nachfassen am). It is a task linked to the contact, so it stands in Aufgaben and, on its day, in Pendenzen; it is read as followUp in customer_balance. Pass note, followUpOn (YYYY-MM-DD) or both: a field left out stays as it is, null or an empty text empties it, both empty takes the task away. Other tasks on the same customer are never touched. Answers previous { note, followUpOn }: pass it back, with a new idempotencyKey, to undo. Posts nothing.`,
      ctxSchema({ customerId: STR, note: { type: ['string', 'null'] }, followUpOn: { type: ['string', 'null'] }, idempotencyKey: STR }, ['customerId', 'idempotencyKey']),
      (ctx, input) => setFollowUp(ctx, input as never),
    ),
  ];
}
