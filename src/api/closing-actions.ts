/**
 * G22 §11, the page «Abschluss»: `closing_overview` (a fiscal year and its months) and `closing_get` (one month or year
 * with its steps) gate on `read_books` and write nothing; `closing_assign` plans who does a step and by when
 * (`manage_checklists`). Every act on a step is the owning capability's own verb. Helpers arrive as a parameter, the sibling shape, so the graph stays acyclic.
 */

import type { ActionDef, ActionInput } from './registry.js';
import type { ChecklistActionHelpers } from './checklist-actions.js';
import { closingAssign, closingGet, closingOverview, type ClosingAssignInput, type ClosingGetInput, type ClosingOverviewInput } from '../core/closing/index.js';

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

export function closingActions(h: ChecklistActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  return [
    ctxAction(
      'closing_overview',
      'read',
      'Der Abschluss eines Geschäftsjahrs auf einen Blick: the closing state of one fiscal year (year: YYYY, default the current one). Returns { year, years (every fiscal year these books know, newest first), today, summary (the year itself), months (newest first) }. Each row is { period, periodStart, periodEnd, phase (before_books | running | open | ready | soft | hard), lock (null, or {scope: month | year, kind: soft | hard, reason, lockedAt, by}), openSteps, dueAt }; the summary adds closedMonths and monthCount. openSteps is a figure only for a period that has ended and is not locked (open or ready), null otherwise. Pure read: it starts no checklist, locks nothing and posts nothing. Gates on read_books.',
      ctxSchema({ year: STR }, []),
      (ctx, input) => closingOverview(ctx, as<ClosingOverviewInput>(input)),
    ),
    ctxAction(
      'closing_get',
      'read',
      'Read one month (period: YYYY-MM) or fiscal year (period: YYYY) with every closing step derived live. A month has the steps bank, receipts (booked bank lines without a receipt, list_bank_inbox facet no_receipt; while the setting closing.step_receipts is on), entries (drafts and tax codes; detail.openClaims counts expense claims not approved yet with a cost up to the month end, code claims_open names them and leaves the step done), debtors, creditors, accruals, fx, vat and review (while closing.step_review is on); a year has the 43 year_close items in 13 groups. Each step is { stepId, state (open | done | not_needed | waiting), code (why), count, total, by, at, dueAt, assignment, itemIds, detail }: assignment is null or { userId, name, kind, carried, dueAt }, who does the step as planned with closing_assign (carried: taken over from an earlier month); by.kind is books when the books settled the step (then at is null: the books keep no day on which a condition became true), else the member or agent who acted, with the time. run names the checklist run whose items take the acts (null while none is stored: checklist_start opens it; for the last month of a year with an open year_close run it is the year\'s run), and checklist is that run\'s full view. A year also carries what its seal will ask: missingRates and payoutSales ({ events, amountMinor, others, othersAmountMinor }: sales and refunds, then fees and transfers, that only a payout books), each null when there is nothing. baseCurrency is the unit of every amount without a currency of its own. Acts are the owning verbs: checklist_item_complete / _skip / _reopen, book_bank_line, accrual_post, record_exchange_rate, post_fx_revaluation, approve_entry, close_month, reopen_month, close_year. Pure read, posts nothing. Refuses invalid_period. Gates on read_books.',
      ctxSchema({ period: STR }, ['period']),
      (ctx, input) => closingGet(ctx, as<ClosingGetInput>(input)),
    ),
    ctxAction(
      'closing_assign',
      'write:reversible:internal',
      'Say who does one closing step and by when. period is YYYY-MM or YYYY, stepId one of the steps closing_get answers for it, assigneeUserId a userId of list_members, dueAt a day (YYYY-MM-DD). A field left out stays as it is, null takes it away; at least one of the two is needed. The change is one more row, the older ones stay as history. It plans work only: it settles no step, locks nothing and posts nothing. A person stays with the step in the following months while the setting closing.keep_person is on, until a month names somebody else. Returns { period, stepId, assignment, previous }. Refuses invalid_period, invalid_step, invalid_assignee (not a member of this book who can act) and period_locked.',
      ctxSchema({ period: STR, stepId: STR, assigneeUserId: { type: ['string', 'null'] }, dueAt: { type: ['string', 'null'] }, idempotencyKey: STR }, ['period', 'stepId', 'idempotencyKey']),
      (ctx, input) => closingAssign(ctx, as<ClosingAssignInput>(input)),
    ),
  ];
}
