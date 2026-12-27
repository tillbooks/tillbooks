/**
 * A12's eight verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `purchaseActions` precedent), so several agents appending to the append-only registry at once
 * collide over a line rather than a block.
 *
 * SIX WRITES AND TWO READS. `create_recurring_schedule` carries the key (it MINTS a schedule); the
 * four state-setting writes are ABSOLUTE and key-exempt (the conformance contract records each
 * reason); and `run_due_recurring` is SELF-KEYED: every occurrence derives
 * `recurring:<scheduleId>:<periodKey>` for the verb it invokes, so the key that must not repeat is
 * per occurrence, never per tick, exactly the `run_due_automations` exemption.
 *
 * `run_due_recurring` IS THE ONE VERB HERE THAT HOLDS AN `ActionInvoker` (G01's fire-path shape):
 * generation happens by invoking the registered `create_document` / `issue_invoice` through the
 * shared dispatch as the schedule's author, never by a second write path.
 * `assertActionInvokersAreGated` is called over it at module load, the same handshake
 * `automation-actions.ts` performs, so it can never become ungated without a crash on import.
 *
 * As with the sibling modules, the helpers arrive as a parameter rather than an import, so the
 * module graph stays acyclic: `registry.ts` imports this file and this file must not import it back.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionInvoker } from '../core/automation/index.js';
import { assertActionInvokersAreGated } from '../core/access/index.js';
import {
  createRecurringSchedule,
  updateRecurringSchedule,
  pauseRecurringSchedule,
  resumeRecurringSchedule,
  endRecurringSchedule,
  listRecurringSchedules,
  getRecurringSchedule,
  runDueRecurring,
  skipRecurringPeriod,
  recurringYearEndAccruals,
  recurringSummary,
  previewRecurringInvoice,
  duplicateRecurringSchedule,
  deleteRecurringSchedule,
} from '../core/recurring/index.js';
import type { ActionKind } from './actionKind.js';
import { LINE_DISCOUNT, PAYMENT_TERMS_RULE, TEMPLATE_LINE_STAMPS, recurringPatch } from './nested-schemas.js';

export interface RecurringActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  /** Builds the invoker that reaches the shared dispatch. Supplied by `registry.ts`, which owns it. */
  invokerFor(deps: ApiDeps): ActionInvoker;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

/** Widen an `ActionInput` to the engine's own input shape (the same cast `registry.ts` uses). */
function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The A12 verbs, in append order. */
export function recurringActions(h: RecurringActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, invokerFor, STR, INT, BOOL } = h;

  /**
   * The template positions: the line shape `create_document` accepts (P2, integer Rappen), MINUS
   * `supplyDate`. The Leistungsdatum is an occurrence-specific fact and the tick is its single
   * writer; the engine's whitelist additionally strips one that arrives anyway, because this
   * boundary is `additionalProperties: true` repo-wide (critic probe C9).
   */
  const LINES = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        itemId: STR,
        description: STR,
        quantityMilli: INT,
        unitPriceMinor: INT,
        taxCode: STR,
        costCenterId: { type: ['string', 'null'], description: 'A11 US-A11.33: the cost centre every invoice line of the Serie is booked under. A line sent with its id and without this key keeps the one it has; null takes it off.' },
        // D234 W3 (US-A12.12): the line's unit, and the explicit fill from its item (then the price may be left out).
        unit: STR,
        fillFromItem: BOOL,
        // D04.3a: every run's invoice carries it.
        discount: LINE_DISCOUNT,
        ...TEMPLATE_LINE_STAMPS,
      },
    },
  } as const;

  const actions: readonly ActionDef[] = [
    ctxAction(
      'create_recurring_schedule',
      'write:correctable:books',
      'Lege eine Serienrechnung an (a recurring invoice schedule): the template (contact + positions, or templateDocumentId to snapshot an existing document), the cadence (interval monthly|quarterly|yearly|custom with customDays, anchorDate ISO YYYY-MM-DD), and optionally endDate, maxOccurrences, dueDays payment terms (0 to 365; dueDaysRule counts them: days, month_end_days from the end of the invoice month, days_month_end to the end of the month they reach; without dueDays the customer\'s own terms count), customerReference (the customer\'s own order number, on every invoice of the Serie; another contactId takes it off), autoIssue, and autoSend (off by default; needs autoIssue, else invalid_input field autoSend; only a person switches it on, so an agent\'s call becomes a proposal or refuses human_only): the scheduler emails an invoice it issued by itself only when it equals the last one a person sent from this Serie, apart from its number, its dates and its period; the first one, each one that differs and each mail that did not leave stays issued, is never sent later by itself and stands in attention_list with its reason until a person sends it. A position may name an itemId (which must exist) with fillFromItem: true to take its text, price, VAT code and unit from the item (items.line.fill decides), and a unit; currency must be one the workspace keeps (its base currency, a bank account currency, or one with an exchange rate). Nothing is invoiced yet: run_due_recurring materialises each due period, as a review draft unless autoIssue is on (P8). The template is SNAPSHOTTED, never a live link, and never stores a supply date: the tick stamps each generated line with its own period as the Leistungsdatum. D234 W5 (US-A12.38): prebillPeriods (1 to 12, default 1, else invalid_input field prebillPeriods) bills that many periods ahead in ONE invoice while the workspace setting recurring.prebill is on and the Serie bills in advance: one line per period, each with its own Leistungsdatum, every covered period settled once.',
      ctxSchema(
        {
          name: STR,
          contactId: STR,
          lines: LINES,
          templateDocumentId: STR,
          currency: STR,
          notes: STR,
          customerReference: STR,
          dueDays: INT,
          dueDaysRule: PAYMENT_TERMS_RULE,
          interval: STR,
          customDays: INT,
          anchorDate: STR,
          endDate: STR,
          maxOccurrences: INT,
          autoIssue: BOOL,
          autoSend: BOOL,
          idempotencyKey: STR,
          // D234 W2 (US-A12.7, US-A12.17): the billing timing, every N periods, the day in the month.
          billingTiming: STR,
          intervalCount: INT,
          monthlyRule: STR,
          // D234 W4 (US-A12.24): the contract terms, shown and reminded, never enforced.
          noticeDays: INT,
          minimumTermEnd: STR,
          renewalMonths: INT,
          // D234 W5 (US-A12.38): periods one invoice bills ahead, while recurring.prebill is on.
          prebillPeriods: INT,
        },
        ['interval', 'anchorDate', 'idempotencyKey'],
      ),
      (ctx, input) => createRecurringSchedule(ctx, as(input)),
    ),
    ctxAction(
      'update_recurring_schedule',
      'write:correctable:books',
      'Patch a schedule: template, cadence, bounds, autoIssue or autoSend (email an invoice that equals the last one a person sent; needs autoIssue and leaves with it, only a person switches it on, never with effectiveFrom), as absolute values (patch also takes billingTiming advance|arrears, intervalCount, monthlyRule day|last_day|first_workday|weekday, and the index clause indexation none|percent|lik with indexDate, indexPercentBp in basis points, indexBothWays). Changes affect only FUTURE generations; already produced invoices are A10/A11 documents and stay untouched. A cadence change (interval, customDays, anchorDate, intervalCount, monthlyRule) restarts the series at the next occurrence on or after today: the periods from nextRunDate up to that day are then never billed, so run run_due_recurring first. A cadence sent with the values it has is no change. effectiveFrom stores the patch (lines, dueDays, dueDaysRule, notes, customerReference, name, autoIssue) as the ONE pending change, applied by the tick from the first period starting on or after that day (a second refuses invalid_state; cancelPendingChange withdraws it); introductory {periods, lines} bills those lines now and the stored lines again after that many periods; nextOnly is the list of free one-off lines, which the next draft carries once: it replaces the free lines the caller read, sent with their ids, and a line without an id is a NEW line, also when it reads like an old one. nextOnlyRead names the ids of the free lines the caller read: a free line that is not among them stays (somebody else entered it, or it came back from a cancelled draft); without it a line that came back stays all the same. The answer names what was taken off (nextOnlyRemoved) and every line that stayed without being sent (nextOnlyKept). A line goes with the draft that is made with it and names that document: from then on its id refuses one_off_in_draft (edit or cancel that draft; a cancelled draft gives its lines back), or one_off_billed once the invoice is issued. A line whose fate the book cannot tell is open and refuses one_off_open: answer with oneOffOpen [{id, billed: true}] (it leaves) or [{id, billed: false, unitPriceMinor?}] (it is free again; the price only when none is known in the currency of the Serie, price_missing or price_known otherwise). autoIssueRead is the autoIssue a form of a person read: a save that repeats it never undoes what somebody else switched since (it counts only when a person saves; an agent sends autoIssue only to switch it). A change from effectiveFrom saves the one-off lines sent with it at once; confirmIndex {likFrom, likTo} confirms the waiting index adjustment from the next period. An ended schedule refuses with schedule_ended; an end date before the anchor refuses with end_before_anchor. patch.prebillPeriods (D234 W5, US-A12.38) sets how many periods one invoice bills ahead (1 to 12; null resets to 1). D00 G1 v4.8: a patch.currency change with items.units on re-decides every stored item line the call does not send (the template, a waiting change, the free next-only lines; one on a draft keeps its figure) in the new currency and names each on itemPriceRedecided [{field, index, from, to}]; a line nothing prices there, or a pinned price (pricePinned), refuses currency_mismatch naming it (send the lines with their new prices, or cancelPendingChange). With items.units off it writes the currency and keeps the lines. A line sent with its id stays that line: it keeps the id, and its discount when the call names none. An id the Serie does not hold refuses line_id_unknown and writes nothing (read the Serie again, or leave the id out for a new line). A line without id and without discount refuses line_ids_needed while a stored line with a discount is named by nobody; id null says it is a new line. nextOnly lines follow the same rule against the free ones the call replaces. Keyed on idempotencyKey: a repeat answers what the first call did.',
      ctxSchema(
        {
          scheduleId: STR,
          patch: recurringPatch(LINES),
          effectiveFrom: STR,
          cancelPendingChange: BOOL,
          introductory: { type: 'object', properties: { periods: INT, lines: LINES } },
          nextOnly: LINES,
          nextOnlyRead: { type: 'array', items: STR },
          autoIssueRead: BOOL,
          oneOffOpen: {
            type: 'array',
            items: { type: 'object', properties: { id: STR, billed: BOOL, unitPriceMinor: INT }, required: ['id', 'billed'] },
          },
          confirmIndex: { type: 'object', properties: { likFrom: { type: 'number' }, likTo: { type: 'number' } } },
          idempotencyKey: STR,
        },
        ['scheduleId', 'patch'],
      ),
      (ctx, input) => updateRecurringSchedule(ctx, as(input)),
    ),
    ctxAction(
      'pause_recurring_schedule',
      'write:reversible:stop',
      'Pause a schedule: the tick stops selecting it, immediately. resumeOn (a future ISO day) resumes it by itself on that day, with the workspace\'s recurring.resume_missed choice. Already paused settles to the same answer; an ended schedule refuses with schedule_ended.',
      ctxSchema({ scheduleId: STR, resumeOn: STR }, ['scheduleId']),
      (ctx, input) => pauseRecurringSchedule(ctx, as(input)),
    ),
    ctxAction(
      'resume_recurring_schedule',
      'write:reversible:books',
      'Resume a paused schedule. Periods that fell due while paused are generated by the next tick (each period separately idempotent, at most 24 per schedule per tick), which is the accepted cost D66 states, unless missed is skip (or recurring.resume_missed says skip): then the tick settles each of them as skipped and never bills it. A missed choice that differs from the setting needs a reason, audited. The answer names the missed periods. Already active settles to the same answer; ended refuses with schedule_ended.',
      ctxSchema({ scheduleId: STR, missed: STR, reason: STR }, ['scheduleId']),
      (ctx, input) => resumeRecurringSchedule(ctx, as(input)),
    ),
    ctxAction(
      'end_recurring_schedule',
      'write:correctable:books',
      'End a schedule for good: `ended` is terminal and cannot be resumed (create a new schedule instead). Ending an already ended schedule settles to the same answer. Generated invoices are untouched. reason (a code price|service_missing|provider_switched|not_needed|job_done|other, or free text up to 200 characters) records why; recurring.end_reason_required makes it required. An end before the running contract term is over (minimumTermEnd, rolled on by renewalMonths) is never refused: it answers needs_confirmation naming termEnd until confirm is set.',
      ctxSchema({ scheduleId: STR, reason: STR, confirm: BOOL }, ['scheduleId']),
      (ctx, input) => endRecurringSchedule(ctx, as(input)),
    ),
    // The one A12 verb holding an invoker: registered through the same handshake G01 uses, below.
    ctxAction(
      'run_due_recurring',
      'write:correctable:books',
      "The tick for Serienrechnungen: settle every due period of every active schedule at asOf (default now; a future asOf is refused; a past one only bounds how far the catch-up reaches, it never dates anything). Each occurrence INVOKES the registered create_document, and issue_invoice when the schedule has autoIssue, through the shared dispatch as the schedule AUTHOR, with a key derived from (scheduleId, periodKey), so a re-tick never double-bills (§H-IDEMPOTENT on rows). Every generated line carries its period as the Leistungsdatum, so a catch-up bills each period at its own VAT era; the due date is the book's day (the clock cut in time.zone, as every day the tick reads) plus dueDays. A locked target period keeps the draft, records skipped_locked and is retried after unlock (§H-PERIOD); a waiting draft a human has since ISSUED settles the period as issued, and one a human has since CANCELLED settles it as discarded (its one-off lines are free again), so both operator responses converge and neither can strand a schedule or its siblings. A Serie somebody changes while its draft is being made drafts nothing (failed, serie_changed) and the next run starts from the changed Serie. Catch-up generates each missed period, at most 24 per schedule per tick. until (at most one month ahead) bills everything due up to that day, dryRun lists it (period, due day, net amount) through the same code path without writing (a draft that waits with its own net and waiting, one a person issued or cancelled as issued or discarded with no amount; a locked month or a refused issue is not foreseen), an until run above recurring.batch_warn_count periods asks needs_confirmation until confirm is set, and scheduleIds limits the run to those schedules. A period a person skipped settles as skipped; a Serie in arrears bills each period on the first day of the next one.",
      ctxSchema({ asOf: STR, until: STR, dryRun: BOOL, confirm: BOOL, scheduleIds: { type: 'array', items: STR } }),
      (ctx, input, deps) => runDueRecurring(ctx, invokerFor(deps), as(input)),
    ),
    ctxAction(
      'list_recurring_schedules',
      'read',
      'List the Serienrechnungen with their cadence, next run, occurrence count, status and the LAST run outcome (so a permanently failing schedule is visible on the list, not only in its history), newest first, filtered by status or contact, and (D234 US-A12.33) by interval, nextRunBefore (a day: the next run before it), lastOutcome (drafted, issued, discarded, skipped_locked, failed, skipped) or endsBefore (a day: the agreed end before it); an unknown value refuses invalid_input naming the field. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({ status: STR, contactId: STR, savedViewId: STR, interval: STR, nextRunBefore: STR, lastOutcome: STR, endsBefore: STR }),
      (ctx, input) => listRecurringSchedules(ctx, as(input)),
    ),
    ctxAction(
      'get_recurring_schedule',
      'read',
      'Read one schedule in full: its snapshotted template, cadence and bounds, the next twelve runs as upcoming (period, due day, outcome due|skipped|refused|paused_unpaid, net amount, the period in words; D234 US-A12.27), plus the run log (every generated period with its outcome and, where the document still exists, its number and status), which is where a generated invoice states its provenance. Each one-off line is in exactly one list: nextOnly (free, on the next draft; on an ended Serie never billed), nextOnlyInDraft [{documentId, lines}] (went with that draft), nextOnlyBilled [{documentId, lines}] (that document is issued), nextOnlyOpen [{id, reason older_draft|price, documentIds, currency, line}] (a person answers with update_recurring_schedule.oneOffOpen). nextOnlyPrices names a free line that was priced again in the Serie\'s currency. upcoming also says discarded and issued for a period whose draft a person cancelled or issued, and waiting with the draft\'s own net while it waits.',
      ctxSchema({ scheduleId: STR }, ['scheduleId']),
      (ctx, input) => getRecurringSchedule(ctx, as(input)),
    ),
    // D234 W2 (US-A12.19): skip one period with a reason. Automatable as pause is (D66), the reason audited.
    ctxAction(
      'skip_recurring_period',
      'write:correctable:books',
      'Skip ONE period of a schedule without pausing it, with a required reason: the next tick settles that period as skipped, drafts nothing for it and never bills it later; the counter and the end rules count it as settled. period is the period\'s first day (an occurrence of the series, not before the anchor, not after the end, not yet settled). A period whose draft is waiting is skipped by cancelling that draft instead (invalid_state, wayOut cancel_document). An ended schedule refuses with schedule_ended.',
      ctxSchema({ scheduleId: STR, period: STR, reason: STR, idempotencyKey: STR }, ['scheduleId', 'period', 'reason', 'idempotencyKey']),
      (ctx, input) => skipRecurringPeriod(ctx, as(input)),
    ),
    // D234 W3 (US-A12.16): a copy for a second customer, and the delete of a Serie that never ran.
    ctxAction(
      'duplicate_recurring_schedule',
      'write:correctable:books',
      'Copy a schedule to a NEW active one: its name, positions, cadence and terms, for contactId (default the same customer), anchored on anchorDate (default the first of next month), counter 0, no end date or count. Auto-issue is always off on the copy (turn it on again with its confirm). The copy passes the same checks as create_recurring_schedule (the VAT code on every line in a registered book, a kept currency). Keyed on idempotencyKey.',
      ctxSchema({ scheduleId: STR, contactId: STR, anchorDate: STR, name: STR, idempotencyKey: STR }, ['scheduleId', 'idempotencyKey']),
      (ctx, input) => duplicateRecurringSchedule(ctx, as(input)),
    ),
    ctxAction(
      'delete_recurring_schedule',
      'write:correctable:books',
      'Delete a schedule that never ran (no period in its run log): it leaves no trace. A schedule with a run refuses invalid_state (reason has_runs, wayOut end_recurring_schedule): end it instead, its run log and invoices stay. Keyed on idempotencyKey: a replay answers the delete it made.',
      ctxSchema({ scheduleId: STR, idempotencyKey: STR }, ['scheduleId', 'idempotencyKey']),
      (ctx, input) => deleteRecurringSchedule(ctx, as(input)),
    ),
    // D234 W3 (US-A12.37): the year-end Abgrenzung, proposed; A38's accrual_create drafts it, a person posts it.
    ctxAction(
      'recurring_year_end_accruals',
      'read',
      "Propose the year-end Abgrenzung of Serien and Mandate at closingDate (YYYY-MM-DD) when recurring.year_end_accrual is propose (default off answers no proposals): per issued Serie invoice whose period runs past the date, the part after it as deferred_income (Cr 2300) per revenue account, less what credit notes booked by the date took off; per ended Serie period (one billed in advance once the closing date is past) and per ended Mandat period not on an invoice booked by the date (none for one an ended Mandat never billed), its net as accrued_income (Dr 1300), also once a later invoice bills it; an invoice booked after the date for time before it is accrued, never deferred. The share is by whole months where the period turns with the date, else by days. One proposal per cost centre (costCenterId, null without one and for a whole accrual already made) the lines are booked under; an accrual of the whole amount already made stands, and so does the cost centre a person gave it. Each proposal carries the ready accrual_create input; A38 creates it as a draft, a person posts it and A38 reverses it the day after. One accrual per period: the one already made is named in existingAccrual (accrualId when it is this proposal, and accrualCreate then answers it again; staleAccrual when its amount or account differs, or it was made for another cost centre: discard or reverse it first) and in the stale case accrualCreate is null. Foreign-currency documents (foreign_currency), the invoices whose period can no longer be told (period_end_unknown, in documentIds), a period still running at the closing date that the last run refused because the MWST duty begins or ends inside it (vat_change_in_period: bill it by hand and skip the period; an invoice dated after the closing date needs the part up to that date accrued by hand, one dated before it the part after it deferred) or because the VAT rate changes inside it (period_spans_rate_change: the same way out), a Serie or Mandat whose customer was erased (contact_erased: no run will invoice it, end it) and a paused Serie with unbilled periods (paused) are listed under skipped. An accrual made earlier that no proposal names any more is always listed under unsupported (not_due: its revenue is in the year or nothing is billed on its account, reverse or discard it; not_billed_here: cancelled, skipped or ended, reverse it only if the work is billed nowhere else; unknown: TILL cannot tell, which is no reason to reverse it). Without billing.read the Mandat periods are left out (mandateOmitted true). A read: nothing is written.",
      ctxSchema({ closingDate: STR }, ['closingDate']),
      (ctx, input) => recurringYearEndAccruals(ctx, as(input)),
    ),
    // D234 W3 (US-A12.27): the next invoice, through the tick's own decisions, with no write.
    ctxAction(
      'preview_recurring_invoice',
      'read',
      "Preview the next invoice a schedule would draft, through the tick's own decisions and with no write: its positions with the period in words, each line's Leistungsdatum, net and VAT (A05's one authority), the net, tax and total, the currency and the due date (the run day plus dueDays, counted by dueDaysRule). A pending change, a skipped period or the item price applies in the run it affects (changeApplies says so). An ended schedule refuses schedule_ended; a line the tick would refuse (a missing VAT code in a registered book) answers that refusal instead of a figure. get_recurring_schedule carries the next twelve runs as upcoming.",
      ctxSchema({ scheduleId: STR }, ['scheduleId']),
      (ctx, input) => previewRecurringInvoice(ctx, as(input)),
    ),
    // D234 W3 (US-A12.36): what recurs each month, net, per customer and in total.
    ctxAction(
      'recurring_summary',
      'read',
      'Wiederkehrender Umsatz pro Monat: the monthly value of every ACTIVE Serie (its net template total divided by its months per period, every N periods counted; weekly 52/12, every N days 365/12/N) and every ACTIVE Mandat (its fee per month), net of VAT, in integer Rappen, per customer and in total (serienMinor, mandateMinor, totalMinor) in the base currency. A Serie or Mandat in another currency is never converted: it sums apart under otherCurrencies. Without billing.read the Mandate are left out (mandateMinor 0, mandateOmitted true). A read: nothing is posted.',
      ctxSchema({}),
      (ctx) => recurringSummary(ctx),
    ),
  ];

  // The load-time handshake (A24): a verb that can invoke another verb as a different actor may
  // never be ungated. The fact is supplied here, the rule lives in `actionCapabilities.ts`.
  assertActionInvokersAreGated(['run_due_recurring']);
  return actions;
}
