/**
 * D344 part 2, the verbs about ONE receivable and ONE reminder that is not the ordinary run: more time on an invoice
 * already sent (US-A16.22), an amount the customer held back (US-A16.23), and one reminder changed or taken out before it
 * goes out (US-A15.33). Nothing here posts, sends or touches the invoice.
 *
 * Defined here rather than inline in `registry.ts` (the A15 and A16 precedent): one spread line in the shared list.
 */

import { caseCallRefusal } from '../core/debtors/caseCalls.js';
import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { extendInvoiceDueDate, listInvoiceDueExtensions } from '../core/debtors/dueExtension.js';
import { listHeldBack, recordHeldBack, settleHeldBack } from '../core/debtors/heldBack.js';
import { HELD_BACK_OUTCOMES } from '../core/debtors/heldBackRead.js';
import { editDunningRun, excludeFromDunningRun } from '../core/dunning/index.js';
import { INTEREST_AFTER_EXTENSION } from '../core/debtors/dueDay.js';
import type { ActionKind } from './actionKind.js';

export interface ReceivableCaseActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  withPrevalidate(def: ActionDef, check: (ctx: WorkspaceContext, input: ActionInput) => Result | undefined): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

export function receivableCaseActions(h: ReceivableCaseActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, withPrevalidate, STR, INT, BOOL } = h;
  const DAY = { ...STR, format: 'date' } as const;
  // D344: such a word stands only beside an issued invoice, so any other call is refused before it becomes a proposal.
  const beside = (def: ActionDef): ActionDef => withPrevalidate(def, (ctx, input) => caseCallRefusal(ctx, input));
  return [
    beside(ctxAction(
      'extend_invoice_due_date',
      'write:reversible:internal',
      `Give a customer more time on an invoice already sent: records newDueDate beside the invoice. The invoice itself does not change (its row, its PDF and the day it prints stand); from now on the open items, the ageing, the days overdue, the reminder runs, the payment habits, the liquidity forecast and the customer portal count from the agreed day. The newest agreement counts; takeBack=true returns to the invoice's own day (also a new row, nothing is deleted). A list as of an earlier day still shows what was known then. A reminder already proposed drops at issue or names the new day; one already sent stands, and a letter issued and not sent yet never leaves as it stands: it reads more_time, and send_dunning_run takes it back. Interest on a reminder counts no day up to the new one unless the setting dunning.interest_after_extension, or interestDay on this call, says original_day. reason is optional. Refusals write nothing: not_an_invoice, not_issued (a draft: edit it), nothing_open (paid, credited or cancelled), before_original_due_date, already_due_then, extension_too_long (setting invoices.extension_max_days), nothing_to_take_back. Books nothing and sends nothing: tell the customer yourself.`,
      ctxSchema(
        {
          documentId: STR,
          newDueDate: DAY,
          takeBack: BOOL,
          interestDay: { type: 'string', enum: [...INTEREST_AFTER_EXTENSION] },
          reason: STR,
          idempotencyKey: STR,
        },
        ['documentId', 'idempotencyKey'],
      ),
      (ctx, input) => extendInvoiceDueDate(ctx, input as never),
    )),
    ctxAction(
      'list_invoice_due_extensions',
      'read',
      `The time a customer was given on one issued invoice: the day it prints (originalDueDate), the day it counts from (dueDate), and every agreement with its reason, author and day, oldest first; newDueDate null is one taken back. Reads only.`,
      ctxSchema({ documentId: STR }, ['documentId']),
      (ctx, input) => listInvoiceDueExtensions(ctx, input as never),
    ),
    beside(ctxAction(
      'dunning_run_edit',
      'write:reversible:internal',
      `Change ONE reminder of a PROPOSED Mahnlauf before it goes out. With documentId: level (1 to 3) and/or feeMinor (Rappen, 0 waives the fee); a new level brings that level's own fee unless feeMinor is named. With debtorId: letterText, a text of its own in that customer's letter, after the greeting and before the invoices ('' removes it; at most 600 characters and 10 lines). What stands on the run is what issue_dunning_run freezes, books, prints and demands, so the letter, the QR amount and the entry agree; the re-check at issue still runs and keeps the change when the open amount shrank. Proposing the same day again returns the same run with the changes; discarding the run drops them. Refusals write nothing: invalid_transition (an issued or sent letter is never edited), not_found (not on this run), level_already_issued, level_skip_not_allowed (setting dunning.allow_level_skip), level_too_soon (the policy's spacing to the letter before), fee_above_level (setting dunning.allow_higher_fee), fee_needs_base_currency, needs_fee_income_account (the level books no fee, and a letter demands only what books), text_not_printable (names the characters the letter's typeface lacks). reason is optional. Every change is kept with the old value (edits on get_dunning_run). Answers the run.`,
      ctxSchema(
        { runId: STR, documentId: STR, debtorId: STR, level: INT, feeMinor: INT, letterText: STR, reason: STR, idempotencyKey: STR },
        ['runId', 'idempotencyKey'],
      ),
      (ctx, input) => editDunningRun(ctx, input as never),
    )),
    beside(ctxAction(
      'dunning_run_exclude',
      'write:reversible:internal',
      `Take one invoice (documentId) or everything of one customer (debtorId) out of a PROPOSED Mahnlauf: no letter and no fee for it in this run, and the rest can be issued. The next run of another day proposes it again. putBack=true puts it back with the level, the fee and the text it had, unless it was paid, extended or reminded by another run meanwhile, or its earlier letter is held or was taken back (not_to_be_reminded_any_more, with why). A run with everything taken out refuses to issue (nothing_to_issue). invalid_transition on an issued or sent run, not_found when it is not on this run. reason is optional. The run's takenOut lists what is out. Answers the run.`,
      ctxSchema({ runId: STR, documentId: STR, debtorId: STR, putBack: BOOL, reason: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => excludeFromDunningRun(ctx, input as never),
    )),
    beside(ctxAction(
      'record_held_back',
      'write:reversible:internal',
      `Note the amount a customer held back on an issued invoice and why, so somebody follows it up. It books nothing and closes nothing: the amount stays open on the invoice and in 1100. New: documentId, amountMinor (Rappen in the invoice's currency), reasonCode (from the setting open_items.held_back_reasons, answered by list_held_back as reasons). Change an open record: heldBackId with what is different; reopen=true with it puts an ended record back to open (its amount is checked again); an empty note, followUpOn or assigneeUserId takes it away. followUpOn (YYYY-MM-DD) is the day it comes up in Pendenzen, assigneeUserId the member who follows it up. All open records of an invoice together are at most what is open on the invoice itself, without reminder fees. When less is open later, standingMinor shows the smaller amount; when nothing is open the record reads closed (nothing_open) by itself, and a payment taken back brings it back. The setting dunning.held_back decides whether a reminder run leaves an invoice out while only the held back part is open. Refusals write nothing: not_an_invoice, not_issued, nothing_open, more_than_open, unknown_reason, unknown_person, already_settled, not_settled, not_found.`,
      ctxSchema(
        { documentId: STR, heldBackId: STR, amountMinor: INT, reasonCode: STR, note: STR, followUpOn: DAY, assigneeUserId: STR, reopen: { type: 'boolean' }, idempotencyKey: STR },
        ['idempotencyKey'],
      ),
      (ctx, input) => recordHeldBack(ctx, input as never),
    )),
    beside(ctxAction(
      'settle_held_back',
      'write:reversible:internal',
      `End the note about an amount a customer held back, with how it ended: paid, credited, written_off, accepted (the company lets the point go, not booked yet) or withdrawn (the note is taken back: nothing is held back, it was noted by mistake or the customer holds nothing back any more; the note and its taking back both stay on record). It books nothing: a payment, a credit note and a write-off each have their own verb, and an amount nobody booked stays open on the invoice, and openMinor in the answer says how much is. An accepted amount stays in Pendenzen (held_back_accepted) until a credit note or a write-off has taken it off, and under dunning.held_back=leave_out it keeps the invoice out of the reminder runs for as long. record_held_back with reopen=true opens the record again. Refusals: not_found, already_settled.`,
      ctxSchema({ heldBackId: STR, outcome: { type: 'string', enum: [...HELD_BACK_OUTCOMES] }, note: STR, idempotencyKey: STR }, ['heldBackId', 'outcome', 'idempotencyKey']),
      (ctx, input) => settleHeldBack(ctx, input as never),
    )),
    ctxAction(
      'list_held_back',
      'read',
      `The amounts customers held back, with invoice, customer, reason, note, person and follow-up day, soonest day first. state: open (default), settled, closed (nothing is open on the invoice any more) or all; documentId narrows to one invoice. amountMinor is what was noted, standingMinor what still counts today, openMinor what is open on the invoice itself. reasons lists the codes record_held_back takes. Reads only.`,
      ctxSchema({ documentId: STR, state: { type: 'string', enum: ['open', 'settled', 'closed', 'all'] } }),
      (ctx, input) => listHeldBack(ctx, input as never),
    ),
  ];
}
