/**
 * A12, recurring invoices (Serienrechnungen): the schedule store and the tick.
 *
 * REBUILT UNDER D72 (spec §4b). The tick NEVER writes a document row and NEVER posts: it INVOKES the
 * registered `create_document` / `issue_invoice` through the shared action dispatch (the
 * `ActionInvoker`, G01's fire-path shape), as the schedule's AUTHOR, so numbering, posting, the A24
 * gate and the idempotency memo are the same code a hand-made invoice uses. What this module owns is
 * WHEN, WHETHER-TO-ISSUE, and the triangle protocol between three corners it does not all control:
 *
 *  1. the invoked verbs' idempotency memos (keys `recurring:<sid>:<period>` and
 *     `recurring_issue:<sid>:<period>`), which remember a document id FOREVER;
 *  2. this module's own run log, whose partial UNIQUE index is the row that makes a period settle
 *     at most once;
 *  3. the generated document's A10 lifecycle, in which a human may patch, hand-issue, or cancel
 *     (= hard-delete) the waiting draft at any time.
 *
 * The first build died twice on that seam (F5, F6). The rebuild's law, invariant I2: THE MEMO'S
 * ANSWER IS A FACT ABOUT THE PAST, NEVER A TEMPLATE FOR THE PRESENT. After every memoised create the
 * tick verifies the returned id against the store and lets the document's FATE settle the period:
 * gone means `discarded`-and-advance (the human discarded the period; F6's outage is
 * unrepresentable because no run row is ever written for a document that is not in the store at
 * that statement); issued (by anyone, ever) means `issued`-and-advance (F5's stranding and C14's
 * crash replay are one rule); still a draft means the occurrence continues its ordinary course.
 *
 * Invariant I3, containment: every schedule is guarded so a poisoned one reports `failed` in its own
 * results row while its siblings still bill, and a settle insert refused by the partial index is
 * read as "settled elsewhere" and CONVERGES by advancing, never by throwing.
 *
 * THE DUE-DATE LAW (C1b -> R1 -> R1b -> F4, one rule at three moments, spec §4b): the due date is
 * the book's day (`bookDay`, the clock cut in `time.zone`) + dueDays, stamped at draft creation and recorded as `due_stamped`; at A12's own issue
 * of an AGED draft it is re-asserted from the issue day ONLY when the draft still carries the
 * machine stamp, so a date a human negotiated on the waiting draft survives; and it never derives
 * from the caller's `asOf`, which is the catch-up cursor and nothing else.
 *
 * THE SUPPLY-DATE LAW (C1/C2/C9): every generated line carries its occurrence's own period as the
 * Leistungsdatum, stamped by the tick, which is the single writer of that field. The template
 * whitelist strips a smuggled `supplyDate` at store (create, patch and snapshot alike), and the
 * stamp is applied by CONSTRUCTION over whitelisted keys, so even a poisoned `lines_json` cannot
 * outvote it. ESTV: massgebend ist der Zeitpunkt der Leistungserbringung, so a catch-up bills each
 * period at ITS OWN VAT era.
 */

import { erasedContactRefusal } from '../sales/erasedContacts.js';
import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { ActionInvoker } from '../automation/fire.js';
import { applySavedView } from '../customization/views.js';
// D232 S3a, US-A10.7: the one sales-line direction rule, applied to the template before it is stored.
import { resolveContactRef } from '../sales/contact.js';
import { costCentreOf, costCentreRefusal } from '../sales/documentCostCentre.js';
import { refuseWrongVatDirection } from '../sales/lineGuards.js';
import { contactPrefillTaxCode, fillGeneratedLineTaxCodes, hasTaxCode, lineSupplyKind, linesOfTheirDay, entersOrLeavesVat, refuseMissingGeneratedTaxCode } from '../vat/generatedLineTax.js';
import { contentAuthor, stampContentChange } from '../access/contentAuthor.js';
import { dialCapabilityForCall } from '../agent/dialMap.js';
import { mayIssueAlone, noteAlone, noteYes } from './personBehind.js';
import { judgeSend, planSend, runsAgain, sendAnswer, sendPlanned, sendsOf, writeSend, type SendHeld } from './autoSend.js';
import { basisLine, termsInForce, withPeriod, type SendBasis } from './sameAsLast.js';
import { settleRestoredPower } from '../data/restoredPowerSettled.js';
import { getSetting } from '../settings/settings.js';
import { previewLineFill } from '../sales/lineFill.js';
import type { FilledLine } from '../sales/lineFill.js';
import { stockUnitOf, unitsOn } from '../sales/itemUnits.js';
import { decidedKeysOf, decidedStamp, PRICED_IN } from '../sales/lineWriter.js';
import { openPriceRefusal } from '../sales/openPrice.js';
import { currentWords } from '../sales/issuedChanges.js';
import { judgeLinePeriod } from '../sales/lineGuards.js';
import { DECIDED, FACTOR_REFUSAL_REASON, copiedLine, currencyDecision, decideLines, decideRefill, decisionOf, stampOfColumns, storedTemplateLines, templateLineSource } from '../sales/lineDecision.js';
import type { CurrencyDecision } from '../sales/lineDecision.js';
import { DRAFT_MADE, ISSUE_DAY, issuedUnderKey } from '../sales/document.js';
import { customerLeavesRecord } from '../sales/customerRecordWas.js';
import { UNATTENDED } from '../sales/customerStanding.js';
import { computeLineTax } from '../vat/applyVat.js';
import { listOpenItems } from '../debtors/openItems.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { mandateLang, periodLabel, type MandateLang } from '../retainers/lineText.js';
import { keepCover, keptCover, writeCover, type DraftCover } from './draftPeriods.js';
import { documentStatus, lastDraft, listedOneOffs, noteOf, questionedDocuments, rowsRecording, writeLastDraft } from './oneOff.js';
import type { OneOffLine } from './oneOff.js';
import { PAYMENT_TERMS_MAX_DAYS, judgeTermsRule, termsRuleAnswer } from '../setup/paymentTerms.js';
import { dueDateByRule, paymentTermsRuleOf, type PaymentTermsRule } from '../setup/paymentTermsRule.js';
import { checkedContract, checkedEndReason, contractView, type ContractTerms } from './contract.js';
import { workDayOf } from '../time/day.js';
import {
  BILLING_TIMINGS,
  CATCH_UP_CAP,
  INDEXATION_KINDS,
  MONTHLY_RULES,
  RESUME_MISSED_VALUES,
  RUN_OUTCOMES,
  isOneOf,
  isRecurringInterval,
  type BillingTiming,
  type MonthlyRule,
  type RecurringInterval,
  type ResumeMissed,
  type RunOutcome,
} from './enums.js';
import {
  addDays,
  addMonths,
  firstOccurrenceOnOrAfter,
  isIsoDate,
  lastDayOfMonth,
  MAX_OCCURRENCE_STEPS,
  nextOccurrenceAfter,
  occurrenceAt,
  type SeriesShape,
} from './dates.js';
import { currentStatus, moveStatus } from '../customization/process/statusDoor.js';
import { lineNet } from '../sales/lineAmount.js';
import { aboveLineRefusal, discountFromSaid, discountSaid, netOfSaid, settleDiscount, storedDiscount, type DiscountColumns, type DiscountedLine, type DiscountInput } from '../sales/lineDiscount.js';

/**
 * THE recurring today (owner, 09.12.2026: "Yes, book's day", the D254 rule for dunning extended to A12): the
 * calendar day of the injected clock in the book's own `time.zone` (D172; Europe/Zurich by default, `UTC` keeps the
 * old cut). EVERY reader of "what day is it" in this module goes through here: the tick (what is due, the
 * `as_of_in_future` gate, the `until` bound, due pauses, index proposals, the stamped due date), pause and resume
 * (`resumeOn`, the missed count, `skip_through`), the cadence restart, the index base, the term view, the end check,
 * the copy's anchor and the preview's due date. One cut, so no two readers ever disagree about the day; A10 issues
 * on the same day (`documentDayOf`), so an auto-issued invoice's issue date and its stamped due date agree.
 */
function bookDay(ctx: WorkspaceContext, now: string = ctx.clock.now()): string {
  return workDayOf(ctx, now);
}

/** An ISO instant that names its offset (`Z` or `+hh:mm` / `-hh:mm`), so its day does not depend on the host zone. */
const INSTANT_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

// --- Row and input shapes ----------------------------------------------------------------------

interface ScheduleRow {
  id: string;
  workspace_id: string;
  name: string | null;
  contact_id: string;
  lines_json: string;
  currency: string | null;
  notes: string | null;
  due_days: number | null;
  /** US-A12.40: how `due_days` are counted (`setup/paymentTermsRule.ts`); NULL is plain days. */
  due_days_rule?: string | null;
  /** US-A12.15: the customer's own reference, on every invoice of the Serie. */
  customer_reference?: string | null;
  interval: string;
  custom_days: number | null;
  anchor_date: string;
  next_run_date: string;
  end_date: string | null;
  max_occurrences: number | null;
  occurrences_done: number;
  auto_issue: number;
  /** US-A12.29 (`autoSend.ts`): the Serie mails what it issues, and who switched that on. */
  auto_send?: number | null;
  auto_send_by?: string | null;
  status: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  // D234 W2 (RECURRING_ADDITIVE_COLUMNS): NULL reads as today's behaviour.
  billing_timing?: string | null;
  interval_count?: number | null;
  monthly_rule?: string | null;
  pending_change?: string | null;
  resume_on?: string | null;
  skip_through?: string | null;
  skip_requests?: string | null;
  next_only?: string | null;
  one_off_draft?: string | null;
  indexation?: string | null;
  index_proposal?: string | null;
  /** D234 W4 (US-A12.24). */
  notice_days?: number | null;
  minimum_term_end?: string | null;
  renewal_months?: number | null;
  end_reason?: string | null;
  /** D234 W5 (US-A12.38): periods one invoice bills ahead, NULL is 1. */
  prebill_periods?: number | null;
  /** Present only on the list and get reads (correlated subqueries). */
  last_outcome?: string | null;
  last_error?: string | null;
  contact_name?: string | null;
}

/**
 * A template position. The WHITELIST is this interface: `normalizeTemplateLines` copies exactly
 * these keys and nothing else, so a `supplyDate` (or anything else the permissive boundary let
 * through) never reaches `lines_json` (critic probes C9, R2). The Leistungsdatum is an
 * occurrence-specific fact, never part of a reusable template; the tick stamps it per period.
 */
export interface RecurringLineInput {
  /**
   * G1 re-cut v3.1 (point 3): the template line's id, minted by the engine at every save while `items.units` is on
   * (no backfill: a template saved with the key off keeps no ids, D278). An update names the line it keeps by this id;
   * the whitelist drops a caller's id, and a run strips it before the lines become an invoice's lines.
   */
  id?: string;
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor: number;
  taxCode?: string | null;
  /** A11 US-A11.33: the cost centre every invoice line of the Serie is booked under. */
  costCenterId?: string | null;
  /**
   * D234 W2 (US-A12.9): set by the tick on a line a pending change wrote, so `recurring.item_price` =
   * `item_current` never overrides an agreed price. Never taken from a caller (the whitelist drops it there).
   */
  pricePinned?: boolean;
  /** D234 W3 (US-A12.12): the line's unit ("Monat"), Verkauf's line unit name; the item's unit when filled. */
  unit?: string | null;
  /**
   * D00 G1 (US-D00.37, R1; critic round 2 N2): the factor of `unit` to the item's stock unit, stamped when the Serie
   * line is created (or carried from the invoice it was made from), present only for a unit other than the stock
   * unit. A template is not a line: the run regenerates a line from it, so the template keeps the unit AND its
   * factor, and the run writes them on every invoice line (`recurring.item_price` = `template`). A caller's factor is
   * a claim THE decider judges (`lineDecision.ts`); the whitelist keeps a factor only with its decision.
   */
  unitNum?: number;
  unitDen?: number;
  /**
   * D234 W3 (US-A12.12): the caller's explicit fill act (the Studio item picker). Read once at save through
   * Artikel's one filler (preview mode, no stamp) and never stored: the template keeps the filled values.
   */
  fillFromItem?: boolean;
  /**
   * D04.3a: a discount typed on the line, the way a caller says it. Every run's invoice carries it. The key stands only on a
   * line that has one; `null` is what a caller sends to take it away and is never stored.
   */
  discount?: DiscountInput;
}

export interface CreateRecurringScheduleInput {
  name?: string;
  contactId?: string;
  lines?: RecurringLineInput[];
  templateDocumentId?: string;
  currency?: string;
  notes?: string;
  /** US-A12.15: the customer's own reference (the Bestellnummer), on every invoice of the Serie. */
  customerReference?: string | null;
  dueDays?: number;
  /** US-A12.40: how the days are counted: `days`, `month_end_days` or `days_month_end`. */
  dueDaysRule?: string | null;
  interval: string;
  customDays?: number;
  anchorDate: string;
  endDate?: string;
  maxOccurrences?: number;
  autoIssue?: boolean;
  /** US-A12.29: mails each invoice the Serie issues by itself; needs `autoIssue` and the right to send. */
  autoSend?: boolean;
  idempotencyKey?: string;
  /** D234 W2 (US-A12.7): `advance` | `arrears`; default `recurring.billing_timing`. */
  billingTiming?: string;
  /** D234 W2 (US-A12.17): every N months, quarters, years or weeks (default 1). */
  intervalCount?: number;
  /** D234 W2 (US-A12.17): the day in the month of a month-based Serie (default `day`). */
  monthlyRule?: string;
  /** D234 W4 (US-A12.24): the contract terms, shown and reminded, never enforced. */
  noticeDays?: number | null;
  minimumTermEnd?: string | null;
  renewalMonths?: number | null;
  /** D234 W5 (US-A12.38): periods one invoice bills ahead (1 to 12, default 1), used while `recurring.prebill` is on. */
  prebillPeriods?: number | null;
}

export interface UpdateRecurringSchedulePatch {
  name?: string | null;
  contactId?: string;
  lines?: RecurringLineInput[];
  currency?: string | null;
  notes?: string | null;
  /** US-A12.15; null takes it off. A new customer takes the old one's off too, unless the patch names one. */
  customerReference?: string | null;
  dueDays?: number | null;
  /** US-A12.40: null or `days` is plain days; another rule needs days, and leaves with them. */
  dueDaysRule?: string | null;
  interval?: string;
  customDays?: number | null;
  anchorDate?: string;
  endDate?: string | null;
  maxOccurrences?: number | null;
  autoIssue?: boolean;
  /** US-A12.29; leaves with `autoIssue`. */
  autoSend?: boolean;
  billingTiming?: string;
  intervalCount?: number | null;
  monthlyRule?: string | null;
  /** D234 W2 (US-A12.22): the yearly price clause. */
  indexation?: string;
  indexDate?: string | null;
  /** Basis points: 250 is 2.50%. */
  indexPercentBp?: number | null;
  /** Whether a falling index lowers the price (default: up only). */
  indexBothWays?: boolean;
  /** D234 W4 (US-A12.24): the contract terms; null clears one. */
  noticeDays?: number | null;
  minimumTermEnd?: string | null;
  renewalMonths?: number | null;
  /** D234 W5 (US-A12.38): periods one invoice bills ahead; null resets to 1. */
  prebillPeriods?: number | null;
}

/** D234 W2 (US-A12.21): the ONE pending change of a Serie, applied by the tick from `effectiveFrom`. */
export interface PendingChange {
  effectiveFrom: string;
  lines?: RecurringLineInput[];
  dueDays?: number | null;
  dueDaysRule?: PaymentTermsRule | null;
  notes?: string | null;
  customerReference?: string | null;
  name?: string | null;
  autoIssue?: boolean;
}

/** D234 W2 (US-A12.22): the clause, stored as one JSON column. */
export interface Indexation {
  kind: 'percent' | 'lik';
  indexDate: string;
  percentBp?: number;
  bothWays?: boolean;
}

/** D234 W2 (US-A12.19): a period a person chose not to bill, waiting for the tick to settle it. */
interface SkipRequest {
  period: string;
  reason: string;
  by: string;
  at: string;
}

function readJson<T>(json: string | null | undefined): T | null {
  if (typeof json !== 'string' || json.length === 0) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/** The stored choices, NULL read as the default (today's behaviour). */
export function billingTimingOf(row: Pick<ScheduleRow, 'billing_timing'>): BillingTiming {
  return row.billing_timing === 'arrears' ? 'arrears' : 'advance';
}
function shapeOf(row: Pick<ScheduleRow, 'interval_count' | 'monthly_rule'>): SeriesShape {
  return {
    count: typeof row.interval_count === 'number' && row.interval_count >= 1 ? row.interval_count : 1,
    rule: isOneOf(MONTHLY_RULES, row.monthly_rule) ? row.monthly_rule : 'day',
  };
}
function pendingChangeOf(row: Pick<ScheduleRow, 'pending_change'>): PendingChange | null {
  return readJson<PendingChange>(row.pending_change);
}
function indexationOf(row: Pick<ScheduleRow, 'indexation'>): Indexation | null {
  return readJson<Indexation>(row.indexation);
}
function skipRequestsOf(row: Pick<ScheduleRow, 'skip_requests'>): SkipRequest[] {
  const list = readJson<SkipRequest[]>(row.skip_requests);
  return Array.isArray(list) ? list : [];
}

/**
 * What stands against billing these lines of one period, or null: a line without a VAT code on a day that needs one, or a period in which
 * the book enters or leaves the MWST. Such a period is neither all with VAT nor all without, and one line carries one code, so nothing is
 * billed until a person splits it. The preview and the run both ask here.
 */
function generatedVatRefusal(ctx: WorkspaceContext, row: ScheduleRow, lines: readonly { taxCode?: string | null; supplyDate: string; supplyPeriodEnd?: string }[], period: string, first: string): Result | null {
  return (
    refuseMissingGeneratedTaxCode(ctx, lines, (n) => `lines[${n}].taxCode`) ??
    vatChangeRefusal(ctx, row, period, first) ??
    // US-A12.39: a line that states its whole period is judged as any invoice line is (a VAT rate that changes inside it).
    lines.reduce<Result | null>((found, l, i) => found ?? judgeLinePeriod(ctx, l, l.supplyDate, i + 1, []), null)
  );
}

/** The same question for the dry run, which has the template lines only. */
function rateChangeRefusal(ctx: WorkspaceContext, row: ScheduleRow, lines: readonly RecurringLineInput[], period: string): Result | null {
  const span = servicePeriod(ctx, row, period);
  if (span.supplyPeriodEnd === undefined) return null;
  const own = linesOfTheirDay(ctx, lines.map((l) => ({ ...l, ...span, supplyDate: period })));
  return own.reduce<Result | null>((found, l, i) => found ?? judgeLinePeriod(ctx, l, period, i + 1, []), null);
}

/** US-A12.39: the last day of a period, for its lines, under `recurring.line_service_period` = `from_to`; nothing for a period of one day. */
function servicePeriod(ctx: WorkspaceContext, row: ScheduleRow, period: string): { supplyPeriodEnd?: string } {
  if (getSetting<string>(ctx, 'recurring.line_service_period') !== 'from_to') return {};
  const next = periodEndExclusive(row, period);
  const last = next === undefined ? period : addDays(next, -1);
  return last > period ? { supplyPeriodEnd: last } : {};
}

/**
 * `vat_change_in_period` when the book enters or leaves the MWST inside this period, unless every line is `none`. A period billed ahead on
 * the invoice of `first` answers `vat_change_in_period_ahead`: the run row names `first`, and the one to skip is the later one.
 */
function vatChangeRefusal(ctx: WorkspaceContext, row: ScheduleRow, period: string, first: string): Result | null {
  const end = periodEndExclusive(row, period);
  if (end === undefined || !entersOrLeavesVat(ctx, period, addDays(end, -1))) return null;
  const template = [...readTemplateLines(row.lines_json), ...billedOneOffs(freeOneOff(ctx, row).free)];
  if (template.every((l) => l.taxCode === 'none')) return null;
  return err(period === first ? 'vat_change_in_period' : 'vat_change_in_period_ahead', {
    scheduleId: row.id,
    periodKey: period,
    periodEnd: addDays(end, -1),
    hint: 'The company enters or leaves the MWST inside this period. Skip the period (skip_recurring_period) and bill it once by hand with two lines: the days without MWST, and the days with it.',
  });
}

/** The first day after `period` (its exclusive end), or undefined past the walk's bound. */
function periodEndExclusive(row: ScheduleRow, period: string): string | undefined {
  return nextOccurrenceAfter(row.anchor_date, row.interval as RecurringInterval, row.custom_days, period, shapeOf(row));
}

/** Whether this period lasts 52 weeks or more (a yearly Serie on a weekday can have a year of 364 days). */
function billsAYear(row: ScheduleRow, period: string): boolean {
  const end = periodEndExclusive(row, period);
  return end !== undefined && end >= addDays(period, 364);
}

/** One Serie's first period still to bill whose last day is on or after a given day. */
export interface SeriesPeriodReaching {
  scheduleId: string;
  name: string | null;
  contactId: string;
  currency: string | null;
  status: string;
  /** The period's first day (the Leistungsdatum its lines carry) and its exclusive end. */
  period: string;
  periodEndExclusive: string;
  lines: RecurringLineInput[];
}

/**
 * A05 US-A05.7 (`vat-change`): per running or paused Serie the first period still to bill that reaches `day`, with the
 * lines that period would bill (a pending change from its day on, the one-off lines if it is the next to bill). A Serie that ends before `day`, by its end date or its
 * number of runs, is left out, and so is a period a person chose to skip. A pure read, §H-TENANT.
 */
export function seriesReaching(ctx: WorkspaceContext, day: string): SeriesPeriodReaching[] {
  const rows = ctx.store.db
    .prepare("SELECT * FROM recurring_schedule WHERE workspace_id = ? AND status IN ('active', 'paused') ORDER BY created_at, id")
    .all(ctx.workspaceId) as ScheduleRow[];
  const out: SeriesPeriodReaching[] = [];
  for (const row of rows) {
    const shape = shapeOf(row);
    const at = (n: number): string => occurrenceAt(row.anchor_date, row.interval as RecurringInterval, row.custom_days, n, shape);
    const skipped = new Set(skipRequestsOf(row).map((s) => s.period));
    const through = readJson<{ through: string }>(row.skip_through)?.through ?? null;
    // The free one-off lines go with the first period that makes an invoice, whenever that is; a line that went with a draft
    // is on that document, which the list reads as one.
    let oneOff = billedOneOffs(freeOneOff(ctx, row).free);
    let done = row.occurrences_done;
    let start = at(0);
    for (let n = 1; n <= MAX_OCCURRENCE_STEPS; n += 1) {
      const end = at(n);
      const period = start;
      start = end;
      if (period < row.next_run_date) continue;
      if (row.end_date !== null && period > row.end_date) break;
      if (row.max_occurrences !== null && done >= row.max_occurrences) break;
      done += 1;
      if (skipped.has(period) || (through !== null && (billingTimingOf(row) === 'arrears' ? end : period) <= through)) continue;
      // A settled period, or one whose document was made already (it waits, was issued or is gone), makes no other one.
      if (settledRow(ctx, row.id, period) !== undefined || coverOf(ctx, row, period) !== undefined) continue;
      if (end <= day) {
        oneOff = [];
        continue;
      }
      const change = pendingChangeOf(row);
      const applies = change !== null && change.effectiveFrom <= period;
      const lines = [...linesOfPeriod(ctx, row, period), ...oneOff];
      const name = applies && change.name !== undefined ? change.name : row.name;
      out.push({ scheduleId: row.id, name, contactId: row.contact_id, currency: row.currency, status: row.status, period, periodEndExclusive: end, lines });
      break;
    }
  }
  return out;
}

/** The lines a period not billed yet would carry: a pending change from its day on, at the prices the run would take today. */
function linesOfPeriod(ctx: WorkspaceContext, row: ScheduleRow, period: string): RecurringLineInput[] {
  const change = pendingChangeOf(row);
  const agreed =
    change !== null && change.effectiveFrom <= period && change.lines !== undefined
      ? change.lines.map((l) => (typeof l.itemId === 'string' ? { ...l, pricePinned: true } : l))
      : readTemplateLines(row.lines_json);
  // The price the run itself would take today (`recurring.item_price`), so the list and the preview say one amount.
  return itemPricedLines(ctx, row, agreed, {}, bookDay(ctx));
}

/** The bound of a walk over open periods: ten years of a daily Serie. */
const MAX_OPEN_PERIODS = 4000;

/** Issued before `day`: the work is booked in time. Only a document whose run was cut off before it wrote its row comes here. */
function bookedBefore(ctx: WorkspaceContext, documentId: string, day: string): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM document WHERE workspace_id = ? AND id = ? AND status <> 'draft' AND issue_date < ?").get(ctx.workspaceId, documentId, day) !== undefined;
}

/** A period a coming run still puts on an invoice: the run's own, or one it bills ahead. */
interface ForeseenPeriod {
  period: string;
  periodEndExclusive: string;
  /** The invoice made for it already, which still lives. */
  documentId?: string;
  lines: RecurringLineInput[];
}

/**
 * US-A12.37: THE FORECAST THE YEAR END READS: what the coming runs do with each period from the cursor on, decided by the
 * run itself (`decidePeriod` and `prebillAhead`, on a copy of the row, as `walkRuns` does). It keeps no rule of its own: a
 * skip, a settled period, a cancelled document and the months it covered are what the run makes of them. Only the pause for
 * unpaid invoices does not stop it: the work was done. `withLines` false leaves out the prices, for who asks which periods.
 */
function foresee(ctx: WorkspaceContext, schedule: ScheduleRow, goesOn: (period: string, end: string) => boolean, withLines = true): ForeseenPeriod[] {
  const row = { ...schedule };
  const out: ForeseenPeriod[] = [];
  if (row.status === 'ended') return out;
  lookInMemory(ctx, row);
  const today = bookDay(ctx);
  for (let guard = 0; guard < MAX_OPEN_PERIODS && (row.status as string) !== 'ended'; guard += 1) {
    const period = row.next_run_date;
    const end = periodEndExclusive(row, period);
    if (end === undefined || !goesOn(period, end)) break;
    // `dueDayOf` and `advanceInMemory` would walk to the end of the period again, each from the anchor.
    const dueOn = billingTimingOf(row) === 'arrears' ? end : period;
    if (row.end_date !== null && period > row.end_date) break;
    if (row.max_occurrences !== null && row.occurrences_done >= row.max_occurrences) break;
    const decided = decidePeriod(ctx, row, period, dueOn, true, today);
    if (decided.kind === 'converge' || decided.kind === 'skip') {
      advanceInMemory(row, period, end);
      continue;
    }
    if (decided.kind === 'again') break;
    if (decided.kind === 'follow') {
      // On the document of an earlier period: it goes where that one goes, and no other invoice comes for it.
      if (decided.documentId !== null && documentStatus(ctx, decided.documentId) !== 'cancelled') {
        out.push({ period, periodEndExclusive: end, documentId: decided.documentId, lines: withLines ? linesOfPeriod(ctx, row, period) : [] });
      }
      advanceInMemory(row, period, end);
      continue;
    }
    const ahead = decided.kind === 'pause_unpaid' ? aheadOf(ctx, row, period) : decided.ahead;
    const made = decided.kind === 'pause_unpaid' ? madeAlready(ctx, row, period, ahead) : decided.kind === 'made' ? decided : null;
    // A cancelled draft is deleted, a cancelled invoice stays: neither bills anything, and the run makes no other one.
    const status = made === null ? undefined : documentStatus(ctx, made.documentId);
    const covered = [period, ...ahead];
    if (status !== null && status !== 'cancelled') {
      for (const key of covered) {
        const endOf = key === period ? end : periodEndExclusive(row, key);
        if (endOf === undefined || !goesOn(key, endOf)) break;
        // The one-off lines (US-A12.10) are on the invoice that was made, or go with the first one that is.
        const once = key !== period ? [] : made === null ? billedOneOffs(freeOneOff(ctx, row).free) : withoutTemplateIds(listedOneOffs(ctx, row).filter((l) => l.draft?.documentId === made.documentId).map(plainOneOff));
        out.push({ period: key, periodEndExclusive: endOf, ...(made === null ? {} : { documentId: made.documentId }), lines: withLines ? [...linesOfPeriod(ctx, row, key), ...once] : [] });
      }
      if (made === null) giveInMemory(ctx, row);
    }
    for (const key of covered) if ((row.status as string) !== 'ended') advanceInMemory(row, key, key === period ? end : periodEndExclusive(row, key));
  }
  return out;
}

/**
 * The periods that run over the end of the day before `day` and that the last run refused, because the book enters or leaves
 * the MWST inside them or a rate changes there (`invoices.period_across_rate_change`), each with that reason. The forecast says what is still open: a period skipped, billed or drafted, or a Serie that ended, is none.
 */
export function periodsLeftForVat(ctx: WorkspaceContext, scheduleId: string, day: string): { period: string; reason: 'vat_change_in_period' | 'period_spans_rate_change' }[] {
  const row = readSchedule(ctx, scheduleId);
  if (row === undefined) return [];
  const last = ctx.store.db.prepare('SELECT outcome, error FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? ORDER BY rowid DESC LIMIT 1');
  return foresee(ctx, row, (period) => period < day, false)
    .filter((p) => p.periodEndExclusive > day && p.documentId === undefined)
    .flatMap(({ period }) => {
      const run = last.get(ctx.workspaceId, scheduleId, period) as { outcome: string; error: string | null } | undefined;
      const reason = run?.error;
      return run?.outcome === 'failed' && (reason === 'vat_change_in_period' || reason === 'period_spans_rate_change') ? [{ period, reason }] : [];
    });
}

/** US-A12.37: the periods a Serie has finished before `day` and not billed yet, each with the lines it would bill. */
export function endedUnbilledPeriods(ctx: WorkspaceContext, scheduleId: string, day: string): { period: string; periodEndExclusive: string; lines: RecurringLineInput[] }[] {
  const row = readSchedule(ctx, scheduleId);
  if (row === undefined) return [];
  return foresee(ctx, row, (_, end) => end <= day).filter((p) => p.documentId === undefined || !bookedBefore(ctx, p.documentId, day));
}

/**
 * US-A12.37: will this Serie still bill a period that stands on no living invoice? `never` when no coming run comes to it. The
 * caller has looked for a living invoice first. `seen` keeps the forecast of each Serie for a caller that asks for many
 * periods, none after `through`.
 */
export function unbilledOutlook(ctx: WorkspaceContext, scheduleId: string, period: string, seen?: { through: string; bySerie: Map<string, ReadonlySet<string>> }): 'never' | 'paused' | 'open' {
  const row = readSchedule(ctx, scheduleId);
  if (row === undefined || row.status === 'ended' || period < row.next_run_date) return 'never';
  const through = seen !== undefined && period <= seen.through ? seen.through : period;
  const known = through === period ? undefined : seen?.bySerie.get(scheduleId);
  const coming = known ?? new Set(foresee(ctx, row, (start) => start <= through, false).map((p) => p.period));
  if (through === seen?.through) seen.bySerie.set(scheduleId, coming);
  if (!coming.has(period)) return 'never';
  return row.status === 'paused' ? 'paused' : 'open';
}

/** The book's own day, as the run reads it. */
export function recurringBookDay(ctx: WorkspaceContext): string {
  return bookDay(ctx);
}

/**
 * The exclusive end of a period still to be billed, by the Serie as it stands (US-A12.31). Undefined for a Serie not in
 * this workspace (§H-TENANT) or past its walk's bound. A period already billed asks `billedPeriodEnd`.
 */
export function schedulePeriodEnd(ctx: WorkspaceContext, scheduleId: string, period: string): string | undefined {
  const row = readSchedule(ctx, scheduleId);
  return row === undefined ? undefined : periodEndExclusive(row, period);
}

/**
 * US-A12.37: the exclusive end of a period that was billed, as it was when it was billed: the run row's note names it.
 * A row from before it was noted is read by today's rhythm where the period still is one of its periods; undefined
 * where the rhythm has changed since and nothing tells the end.
 */
export function billedPeriodEnd(ctx: WorkspaceContext, scheduleId: string, period: string, note: string | null): string | undefined {
  const said = readJson<{ periodEnd?: unknown }>(note)?.periodEnd;
  if (isIsoDate(said)) return said;
  const row = readSchedule(ctx, scheduleId);
  if (row === undefined) return undefined;
  const own = firstOccurrenceOnOrAfter(row.anchor_date, row.interval as RecurringInterval, row.custom_days, period, shapeOf(row));
  return own === period ? periodEndExclusive(row, period) : undefined;
}

/**
 * US-A12.7: the day a period may be billed. In advance, its own first day (today's behaviour); in arrears, the
 * first day of the next period. The period KEY is the period's first day under both, so a switch of timing never
 * bills a period twice or skips one: the settled index is on (schedule, period key).
 */
function dueDayOf(row: ScheduleRow, period: string): string | undefined {
  return billingTimingOf(row) === 'arrears' ? periodEndExclusive(row, period) : period;
}

// --- Mapping -----------------------------------------------------------------------------------

/**
 * The stored template, read DEFENSIVELY (critic X1c): no A12 verb can write an unparseable
 * `lines_json` (the whitelist stores through `JSON.stringify` on create, patch and snapshot alike),
 * but a corrupted row must cost its own schedule an empty template, never the whole workspace's
 * list read. The tick deliberately does NOT use this: there a corrupt template must FAIL the
 * occurrence (visibly, as a failed run row), not bill an empty invoice.
 */
function readTemplateLines(json: string): RecurringLineInput[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as RecurringLineInput[]) : [];
  } catch {
    return [];
  }
}

function contractOf(row: ScheduleRow): ContractTerms {
  return { noticeDays: row.notice_days ?? null, minimumTermEnd: row.minimum_term_end ?? null, renewalMonths: row.renewal_months ?? null };
}

/** US-A12.15: the reference as it is stored: trimmed, a blank one is none. */
function checkedReference(value: unknown): { ok: true; value: string | null | undefined } | { ok: false; result: Result } {
  if (value === undefined || value === null) return { ok: true, value };
  if (typeof value !== 'string') return { ok: false, result: err('invalid_input', { field: 'customerReference' }) };
  return { ok: true, value: value.trim() === '' ? null : value.trim() };
}

/** D234 W4 (US-A12.24): write the contract members a create or a patch named (undefined leaves one as stored). */
function writeContract(ctx: WorkspaceContext, id: string, terms: Partial<ContractTerms>): void {
  if (terms.noticeDays === undefined && terms.minimumTermEnd === undefined && terms.renewalMonths === undefined) return;
  const row = readSchedule(ctx, id) as ScheduleRow;
  const now = contractOf(row);
  ctx.store.db
    .prepare('UPDATE recurring_schedule SET notice_days = ?, minimum_term_end = ?, renewal_months = ? WHERE workspace_id = ? AND id = ?')
    .run(
      terms.noticeDays !== undefined ? terms.noticeDays : now.noticeDays,
      terms.minimumTermEnd !== undefined ? terms.minimumTermEnd : now.minimumTermEnd,
      terms.renewalMonths !== undefined ? terms.renewalMonths : now.renewalMonths,
      ctx.workspaceId,
      id,
    );
}

function writeReference(ctx: WorkspaceContext, id: string, reference: string | null): void {
  ctx.store.db.prepare('UPDATE recurring_schedule SET customer_reference = ? WHERE workspace_id = ? AND id = ?').run(reference, ctx.workspaceId, id);
}

/** D234 W5 (US-A12.38): the most periods one invoice may bill ahead. */
export const PREBILL_MAX_PERIODS = 12;

/** US-A12.38: a stated `prebillPeriods` (1 to 12, null is 1), or the field it refuses on. Stored NULL for 1. */
function checkedPrebill(value: unknown): { ok: true; value: number | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === 1) return { ok: true, value: null };
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > PREBILL_MAX_PERIODS) return { ok: false };
  return { ok: true, value: value as number };
}

function writePrebill(ctx: WorkspaceContext, id: string, value: number | null | undefined): void {
  if (value === undefined) return;
  ctx.store.db.prepare('UPDATE recurring_schedule SET prebill_periods = ? WHERE workspace_id = ? AND id = ?').run(value, ctx.workspaceId, id);
}

function mapSchedule(ctx: WorkspaceContext, row: ScheduleRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    contactId: row.contact_id,
    lines: readTemplateLines(row.lines_json),
    currency: row.currency,
    notes: row.notes,
    customerReference: row.customer_reference ?? null,
    dueDays: row.due_days,
    ...termsRuleAnswer('dueDaysRule', row.due_days_rule),
    interval: row.interval,
    customDays: row.custom_days,
    anchorDate: row.anchor_date,
    nextRunDate: row.next_run_date,
    endDate: row.end_date,
    maxOccurrences: row.max_occurrences,
    occurrencesDone: row.occurrences_done,
    autoIssue: row.auto_issue === 1,
    // It makes drafts although it is set to issue: an agent wrote it, or changed it, with nobody asked.
    ...(row.auto_issue === 1 && row.status !== 'ended' && !mayIssueAlone(ctx, row) ? { heldFor: 'nobody_asked' } : {}),
    ...sendAnswer(ctx, row),
    status: row.status,
    billingTiming: billingTimingOf(row),
    intervalCount: shapeOf(row).count,
    monthlyRule: shapeOf(row).rule,
    pendingChange: pendingChangeOf(row),
    resumeOn: row.resume_on ?? null,
    skipRequests: skipRequestsOf(row).map((r) => ({ period: r.period, reason: r.reason })),
    ...oneOffView(ctx, row),
    indexation: indexationOf(row),
    indexProposal: readJson<Record<string, unknown>>(row.index_proposal),
    // D234 W4 (US-A12.24): the contract terms and why it ended (the term running today is on the get read).
    ...contractOf(row),
    endReason: row.end_reason ?? null,
    // D234 W5 (US-A12.38): periods one invoice bills ahead (1 is today's behaviour).
    prebillPeriods: row.prebill_periods ?? 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // The C5 repair, kept: a permanently failing schedule must be visible on the LIST a person
    // actually watches, not only in the detail history. Null (never absent) when the schedule has
    // not run, so a client can tell "never ran" from "not asked".
    ...(row.last_outcome !== undefined
      ? { lastOutcome: row.last_outcome ?? null, lastError: row.last_error ?? null }
      : {}),
    // Resolved for the list and detail reads so a client renders the customer without a second
    // request; null when the contact was since anonymised or removed.
    ...(row.contact_name !== undefined ? { contactName: row.contact_name ?? null } : {}),
  };
}

function readSchedule(ctx: WorkspaceContext, id: string): ScheduleRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM recurring_schedule WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as ScheduleRow | undefined;
}

// --- Template validation (the whitelist) -------------------------------------------------------

type NormalizedLines = { ok: true; lines: RecurringLineInput[] } | { ok: false; result: Result };

/**
 * Validate raw positions and copy them through the whitelist. Everything not on
 * `RecurringLineInput` is DROPPED, silently and deliberately: the boundary schema is permissive
 * (`additionalProperties: true` repo-wide), so stripping at store is the layer that holds.
 */
function normalizeTemplateLines(raw: unknown, keepPin = false, allowEmpty = false, allowFill = false): NormalizedLines {
  if (allowEmpty && Array.isArray(raw) && raw.length === 0) return { ok: true, lines: [] };
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, result: err('needs_positions') };
  }
  const lines: RecurringLineInput[] = [];
  for (const [index, entry] of raw.entries()) {
    const position = index + 1;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return { ok: false, result: err('invalid_input', { field: 'lines', position }) };
    }
    const line = entry as Record<string, unknown>;
    // D234 W3 (US-A12.12): a caller's line may ask to be filled from its item; the price may then be left out.
    if (line.fillFromItem !== undefined && line.fillFromItem !== null && typeof line.fillFromItem !== 'boolean') {
      return { ok: false, result: err('invalid_input', { field: 'fillFromItem', position }) };
    }
    const fill = allowFill && line.fillFromItem === true;
    const priceAbsent = line.unitPriceMinor === undefined || line.unitPriceMinor === null;
    if (!(fill && priceAbsent) && (!Number.isInteger(line.unitPriceMinor) || (line.unitPriceMinor as number) < 0)) {
      return { ok: false, result: err('invalid_input', { field: 'unitPriceMinor', position }) };
    }
    if (line.unit !== undefined && line.unit !== null && (typeof line.unit !== 'string' || line.unit.trim().length > 40)) {
      return { ok: false, result: err('invalid_input', { field: 'unit', position }) };
    }
    if (line.quantityMilli !== undefined && line.quantityMilli !== null) {
      if (!Number.isInteger(line.quantityMilli) || (line.quantityMilli as number) <= 0) {
        return { ok: false, result: err('invalid_input', { field: 'quantityMilli', position }) };
      }
    }
    for (const field of ['itemId', 'description', 'taxCode', 'costCenterId'] as const) {
      if (line[field] !== undefined && line[field] !== null && typeof line[field] !== 'string') {
        return { ok: false, result: err('invalid_input', { field, position }) };
      }
    }
    const normalized: RecurringLineInput = { unitPriceMinor: priceAbsent ? (undefined as unknown as number) : (line.unitPriceMinor as number) };
    if (typeof line.itemId === 'string') normalized.itemId = line.itemId;
    if (typeof line.description === 'string') normalized.description = line.description;
    if (typeof line.quantityMilli === 'number') normalized.quantityMilli = line.quantityMilli;
    if (typeof line.taxCode === 'string') normalized.taxCode = line.taxCode;
    if (typeof line.costCenterId === 'string' && line.costCenterId.length > 0) normalized.costCenterId = line.costCenterId;
    if (typeof line.unit === 'string' && line.unit.trim().length > 0) normalized.unit = line.unit.trim();
    // D00 G1 v4.4: the factor travels only with a decision (`lineDecision.ts`), whole with its unit, or as the stored
    // template reads back (`keepPin`, the run); a caller's factor never passes the whitelist undecided. The decision
    // and the unit the price was resolved in ride on (symbols, never stored), and the line keeps its decided id.
    const d = decisionOf(line);
    const factor = (d !== undefined && d.kind === 'decided' && d.stamp.kind === 'unit') || keepPin;
    const out: RecurringLineInput = {
      ...normalized,
      ...(factor && normalized.unit !== undefined && isFactor(line.unitNum) && isFactor(line.unitDen) ? { unitNum: line.unitNum as number, unitDen: line.unitDen as number } : {}),
      ...(d !== undefined ? { [DECIDED]: d } : {}),
      ...(Object.prototype.hasOwnProperty.call(line, PRICED_IN) ? { [PRICED_IN]: line[PRICED_IN as unknown as string] } : {}),
    };
    if (fill) out.fillFromItem = true;
    if (line.discount !== undefined) out.discount = line.discount as DiscountInput; // settled at save (`withDiscounts`), checked again by the run's invoice
    if (keepPin && line.pricePinned === true) out.pricePinned = true;
    lines.push(out);
  }
  return { ok: true, lines };
}

function isFactor(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

/** §H-TENANT: the schedule's customer must exist in THIS workspace. */
function contactExists(ctx: WorkspaceContext, contactId: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, contactId) !== undefined
  );
}

// --- Cadence validation ------------------------------------------------------------------------

interface CadenceFields {
  interval: RecurringInterval;
  customDays: number | null;
  anchorDate: string;
  endDate: string | null;
  dueDays: number | null;
  maxOccurrences: number | null;
  /** D234 W2 (US-A12.17): NULL is 1. */
  intervalCount: number | null;
  /** D234 W2 (US-A12.17): NULL is `day`. */
  monthlyRule: MonthlyRule | null;
}

/** A new or changed term of a Serie stays inside the one range of every Zahlungsfrist; a longer one stored before is left as it is. */
function dueDaysTooLong(days: unknown, stored: number | null): Result | null {
  return typeof days === 'number' && days > PAYMENT_TERMS_MAX_DAYS && days !== stored ? err('invalid_input', { field: 'dueDays', max: PAYMENT_TERMS_MAX_DAYS }) : null;
}

/** The due day of an invoice a Serie makes on `day` by its own terms, or null when it has none (the issue then takes the customer's). */
function serieDueDate(day: string, days: number | null, rule: string | null | undefined): string | null {
  return days === null ? null : dueDateByRule(day, days, paymentTermsRuleOf(rule));
}

function writeDueRule(ctx: WorkspaceContext, id: string, rule: PaymentTermsRule | null): void {
  ctx.store.db.prepare('UPDATE recurring_schedule SET due_days_rule = ? WHERE workspace_id = ? AND id = ?').run(rule, ctx.workspaceId, id);
}

/** Validate the cadence and bound fields as ONE effective set, so create and patch share one rule. */
function validateCadence(fields: {
  interval: unknown;
  customDays: unknown;
  anchorDate: unknown;
  endDate: unknown;
  dueDays: unknown;
  maxOccurrences: unknown;
  intervalCount?: unknown;
  monthlyRule?: unknown;
}): { ok: true; cadence: CadenceFields } | { ok: false; result: Result } {
  if (!isRecurringInterval(fields.interval)) {
    return { ok: false, result: err('invalid_input', { field: 'interval' }) };
  }
  let customDays: number | null = null;
  if (fields.interval === 'custom') {
    if (!Number.isInteger(fields.customDays) || (fields.customDays as number) < 1) {
      return { ok: false, result: err('invalid_input', { field: 'customDays' }) };
    }
    customDays = fields.customDays as number;
  }
  if (!isIsoDate(fields.anchorDate)) {
    return { ok: false, result: err('invalid_input', { field: 'anchorDate' }) };
  }
  let endDate: string | null = null;
  if (fields.endDate !== undefined && fields.endDate !== null) {
    if (!isIsoDate(fields.endDate)) {
      return { ok: false, result: err('invalid_input', { field: 'endDate' }) };
    }
    // The C4 repair: an end date before the anchor is an impossible series, refused at create AND
    // on the patched pair, never accepted silently.
    if (fields.endDate < fields.anchorDate) {
      return {
        ok: false,
        result: err('end_before_anchor', { anchorDate: fields.anchorDate, endDate: fields.endDate }),
      };
    }
    endDate = fields.endDate;
  }
  let dueDays: number | null = null;
  if (fields.dueDays !== undefined && fields.dueDays !== null) {
    if (!Number.isInteger(fields.dueDays) || (fields.dueDays as number) < 0) {
      return { ok: false, result: err('invalid_input', { field: 'dueDays' }) };
    }
    dueDays = fields.dueDays as number;
  }
  let maxOccurrences: number | null = null;
  if (fields.maxOccurrences !== undefined && fields.maxOccurrences !== null) {
    if (!Number.isInteger(fields.maxOccurrences) || (fields.maxOccurrences as number) < 1) {
      return { ok: false, result: err('invalid_input', { field: 'maxOccurrences' }) };
    }
    maxOccurrences = fields.maxOccurrences as number;
  }
  // D234 W2 (US-A12.17): every N periods, and the day in the month. A count on `custom` (already a day stride)
  // and a rule on anything but a month-based interval are refused with the field.
  let intervalCount: number | null = null;
  if (fields.intervalCount !== undefined && fields.intervalCount !== null) {
    if (!Number.isInteger(fields.intervalCount) || (fields.intervalCount as number) < 1 || (fields.intervalCount as number) > 120) {
      return { ok: false, result: err('invalid_input', { field: 'intervalCount' }) };
    }
    if (fields.interval === 'custom' && fields.intervalCount !== 1) {
      return { ok: false, result: err('invalid_input', { field: 'intervalCount', reason: 'custom_has_days' }) };
    }
    intervalCount = fields.intervalCount === 1 ? null : (fields.intervalCount as number);
  }
  let monthlyRule: MonthlyRule | null = null;
  if (fields.monthlyRule !== undefined && fields.monthlyRule !== null) {
    if (!isOneOf(MONTHLY_RULES, fields.monthlyRule)) {
      return { ok: false, result: err('invalid_input', { field: 'monthlyRule' }) };
    }
    if (fields.monthlyRule !== 'day' && (fields.interval === 'custom' || fields.interval === 'weekly')) {
      return { ok: false, result: err('invalid_input', { field: 'monthlyRule', reason: 'not_month_based' }) };
    }
    monthlyRule = fields.monthlyRule === 'day' ? null : fields.monthlyRule;
  }
  return {
    ok: true,
    cadence: {
      interval: fields.interval,
      customDays,
      anchorDate: fields.anchorDate,
      endDate,
      dueDays,
      maxOccurrences,
      intervalCount,
      monthlyRule,
    },
  };
}

// --- createRecurringSchedule -------------------------------------------------------------------

/** `sourceDays`: the days of the Serie this one is copied from, which may be longer than a new term can be (US-A12.40). */
export function createRecurringSchedule(
  ctx: WorkspaceContext,
  input: CreateRecurringScheduleInput,
  sourceDays: number | null = null,
): Result {
  // D156 critic F1: the schema REQUIRES the key, so the engine does too. With it optional, a call
  // without one ran unkeyed (and, from a governed seat, fell past the dial's draft screen).
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const cadence = validateCadence({
    interval: input.interval,
    customDays: input.customDays,
    anchorDate: input.anchorDate,
    endDate: input.endDate,
    dueDays: input.dueDays,
    maxOccurrences: input.maxOccurrences,
    intervalCount: input.intervalCount,
    monthlyRule: input.monthlyRule,
  });
  if (!cadence.ok) return cadence.result;
  const contract = checkedContract(input);
  if (!contract.ok) return err('invalid_input', { field: contract.field });
  const prebill = checkedPrebill(input.prebillPeriods);
  if (!prebill.ok) return err('invalid_input', { field: 'prebillPeriods', min: 1, max: PREBILL_MAX_PERIODS });
  const tooLong = dueDaysTooLong(input.dueDays, sourceDays);
  if (tooLong !== null) return tooLong;
  const rule = judgeTermsRule('dueDaysRule', { days: input.dueDays, rule: input.dueDaysRule }, { days: null });
  if ('refusal' in rule) return rule.refusal;
  const reference = checkedReference(input.customerReference);
  if (!reference.ok) return reference.result;
  // D234 W2 (US-A12.7): the Serie's own timing, defaulting to the workspace's (stored on the record, so a later
  // change of the key never moves a running Serie).
  if (input.billingTiming !== undefined && !isOneOf(BILLING_TIMINGS, input.billingTiming)) {
    return err('invalid_input', { field: 'billingTiming' });
  }
  const billingTiming: BillingTiming = isOneOf(BILLING_TIMINGS, input.billingTiming)
    ? input.billingTiming
    : getSetting<string>(ctx, 'recurring.billing_timing') === 'arrears' ? 'arrears' : 'advance';
  const shape: SeriesShape = { count: cadence.cadence.intervalCount, rule: cadence.cadence.monthlyRule };
  // The cursor starts at the first occurrence on or after the anchor: the anchor itself, unless a day rule
  // (US-A12.17) places the anchor's month on a later day.
  const firstRun = firstOccurrenceOnOrAfter(cadence.cadence.anchorDate, cadence.cadence.interval, cadence.cadence.customDays, cadence.cadence.anchorDate, shape);
  if (firstRun === undefined) return err('invalid_input', { field: 'anchorDate' });

  // Resolve the template: inline fields, or a SNAPSHOT of an existing A10 document. The snapshot is
  // taken NOW and never referenced again: a later edit of that document cannot retarget the
  // schedule, and A12 holds no live link into a table A10 owns (US-A12.1).
  let contactId: string | null = typeof input.contactId === 'string' ? input.contactId : null;
  let rawLines: unknown = input.lines;
  // D00 G1 (critic round 2 N4): lines snapshotted from an invoice carry its stamped unit factor (an engine source).
  let fromInvoice = false;
  let currency: string | null = typeof input.currency === 'string' ? input.currency : null;
  let notes: string | null = typeof input.notes === 'string' ? input.notes : null;

  if (typeof input.templateDocumentId === 'string') {
    // §H-TENANT: a foreign and a nonexistent template document earn the SAME rejection, so an id
    // can never be probed across tenants (critic probe C12).
    const doc = ctx.store.db
      .prepare('SELECT id, type, status, contact_id, currency, notes, cost_center_id FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.templateDocumentId) as
      | { id: string; type: string; status: string; contact_id: string | null; currency: string; notes: string | null; cost_center_id: string | null }
      | undefined;
    if (doc === undefined) return err('not_found', { templateDocumentId: input.templateDocumentId });
    // C02 S5a (critic, 23.11.2026): a quote is an OFFER, not a bill. Its lines may be options the
    // customer never picked, so a schedule snapshotted from it would bill them every period. The way to
    // an invoice is the conversion (the S5.1 chokepoint), never a template copy.
    if (doc.type === 'quote') {
      return err('invalid_type', {
        templateDocumentId: input.templateDocumentId,
        type: doc.type,
        reason: 'quote_template',
        wayOut: 'quotes_convert',
      });
    }
    contactId = contactId ?? doc.contact_id;
    currency = currency ?? doc.currency;
    notes = notes ?? currentWords(ctx, doc).notes; // A10 US-A10.34
    if (rawLines === undefined) {
      // A10 US-A10.28: a line without a price has none in a Serie either, and a Serie issues with nobody looking.
      const unpriced = openPriceRefusal(ctx, doc.id);
      if (unpriced !== null) return unpriced;
      // The snapshot copies the whitelist keys ONLY. A real document line may carry a
      // `supply_date`; the template must not (critic probe R2: three invoices for three service
      // months must never claim one frozen Leistungsdatum).
      rawLines = (
        ctx.store.db
          .prepare(
            'SELECT item_id, description, quantity_milli, unit_price_minor, tax_code, unit, unit_num, unit_den, line_total_minor, discount_kind, discount_value, discount_qty, cost_center_id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position',
          )
          .all(ctx.workspaceId, doc.id) as (DiscountColumns & {
          line_total_minor: number;
          item_id: string | null;
          description: string | null;
          quantity_milli: number;
          unit_price_minor: number;
          tax_code: string | null;
          unit: string | null;
          unit_num: number | null;
          unit_den: number | null;
          cost_center_id: string | null;
        })[]
      ).map((l) => {
        // A Serie has lines only: the invoice's own cost centre goes to every line without one.
        const costCentre = costCentreOf(l, doc);
        // D00 G1 v4.4 (E1): the Serie is an engine copy of the invoice line through THE decider: its stamp (a label
        // included) and its price are kept, the invoice's agreed figure, never the live factor. D04.3a: its discount too.
        const discount = storedDiscount(l);
        const base = {
          ...(l.item_id !== null ? { itemId: l.item_id } : {}),
          ...(l.description !== null ? { description: l.description } : {}),
          quantityMilli: l.quantity_milli,
          unitPriceMinor: l.unit_price_minor,
          ...(l.tax_code !== null ? { taxCode: l.tax_code } : {}),
          ...(costCentre !== null ? { costCenterId: costCentre } : {}),
          ...(discount !== null ? { discount: discountSaid(discount) } : {}),
        };
        if (l.item_id === null) return base;
        const stock = stockUnitOf(ctx, l.item_id);
        const copied = copiedLine(ctx, base as Record<PropertyKey, unknown>, {
          id: `invoice:${doc.id}`,
          itemId: l.item_id,
          stamp: stampOfColumns(l.unit, l.unit_num, l.unit_den, stock),
          priceMinor: l.unit_price_minor,
          quantityMilli: l.quantity_milli,
        });
        // Without a restated figure an engine copy cannot be refused (B1).
        return copied.ok ? copied.line : base;
      });
      fromInvoice = true;
    }
  }

  if (contactId === null || !contactExists(ctx, contactId)) return err('needs_customer');
  const erased = erasedContactRefusal(ctx, contactId);
  if (erased !== null) return erased;
  // D234 W3 (US-A12.13): only a currency the workspace keeps.
  const currencyRefused = refuseUnkeptCurrency(ctx, currency);
  if (currencyRefused !== null) return currencyRefused;
  // D00 G1 v4.4: a caller's lines through THE decider (`create`); the invoice a Serie is made from is decided above.
  if (!fromInvoice) {
    const decided = decidedTemplateLines(ctx, rawLines, 'lines', [], 'create', currency, false);
    if (!decided.ok) return decided.result;
    rawLines = decided.lines as RecurringLineInput[] | undefined;
  }
  const normalized = normalizeTemplateLines(rawLines, false, false, true);
  if (!normalized.ok) return normalized.result;
  // D234 W3 (US-A12.11, US-A12.12): the customer's prefill, the item checked and, when asked, filled.
  const prepared = preparedLines(ctx, normalized.lines, { contactId, currency }, 'lines');
  if (!prepared.ok) return prepared.result;
  // D234 W0 (US-A12.5): the one generated-line chokepoint. In a VAT-registered book a line with an
  // item and no code takes the item's code, and a line still without one is refused here, at save.
  // G1 re-cut v3.1 (point 3): the first save with `items.units` on mints the template line ids.
  // A new Serie has no stored line to keep: every line gets a fresh id, also an engine copy of another record's line
  // (the invoice, the duplicated Serie), whose decision names the SOURCE line (F5 keeps ids within one record only).
  const discounted = withDiscounts(ctx, prepared.lines, rawLines, []);
  if (!discounted.ok) return discounted.result;
  const templateLines = withTemplateIds(ctx, fillGeneratedLineTaxCodes(ctx, discounted.lines));
  const missingCode = refuseMissingGeneratedTaxCode(ctx, templateLines, (n) => `lines[${n}].taxCode`);
  if (missingCode !== null) return missingCode;
  const direction = refuseWrongVatDirection(ctx, templateLines);
  if (direction !== null) return direction;
  const resolvedContactId = contactId;
  const send = judgeSend(ctx, input.autoSend, input.autoIssue === true, null);
  if (!send.ok) return send.result;

  const run = (): Result => {
    const id = ctx.ids.next('rsched');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO recurring_schedule
           (id, workspace_id, name, contact_id, lines_json, currency, notes, due_days, interval,
            custom_days, anchor_date, next_run_date, end_date, max_occurrences, occurrences_done,
            auto_issue, status, created_by, content_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        typeof input.name === 'string' ? input.name : null,
        resolvedContactId,
        '[]',
        currency,
        notes,
        cadence.cadence.dueDays,
        cadence.cadence.interval,
        cadence.cadence.customDays,
        cadence.cadence.anchorDate,
        // The cursor starts AT the anchor: occurrence 0 is the anchor itself (or its rule day, US-A12.17).
        firstRun,
        cadence.cadence.endDate,
        cadence.cadence.maxOccurrences,
        input.autoIssue === true ? 1 : 0,
        ctx.actor,
        contentAuthor(ctx),
        at,
        at,
      );
    // D00 G1 v4.1: the template lines go through the one template writer (guard 4), never a stringify here.
    writeTemplateLines(ctx, id, { lines: templateLines });
    // US-A12.10: a new Serie has no document from before the list named any.
    writeLastDraft(ctx, id, null);
    ctx.store.db
      .prepare('UPDATE recurring_schedule SET billing_timing = ?, interval_count = ?, monthly_rule = ? WHERE workspace_id = ? AND id = ?')
      .run(billingTiming, cadence.cadence.intervalCount, cadence.cadence.monthlyRule, ctx.workspaceId, id);
    writeContract(ctx, id, contract.value);
    writePrebill(ctx, id, prebill.value);
    if (typeof reference.value === 'string') writeReference(ctx, id, reference.value);
    if (rule.write !== undefined) writeDueRule(ctx, id, rule.write);
    recordHistory(ctx, id, 'recurring_schedule_created');
    writeSend(ctx, id, send.write);
    // One that only drafts needs nobody's yes; switching it on is judged when it happens.
    if (input.autoIssue === true) noteAlone(ctx, { id, created_by: ctx.actor });
    noteYes(ctx, { id, created_by: ctx.actor }, false);
    return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, id) as ScheduleRow) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_recurring_schedule', run);
  }
  return ctx.store.tx(run);
}

// --- updateRecurringSchedule -------------------------------------------------------------------

/** The patch keys a pending change (US-A12.21) may carry: positions and terms, never the cadence. */
const PENDING_CHANGE_KEYS: ReadonlySet<string> = new Set(['lines', 'dueDays', 'dueDaysRule', 'notes', 'customerReference', 'name', 'autoIssue']);

/** The customer and currency a Serie's lines are filled for (US-A12.11, US-A12.12). */
interface LineScope {
  contactId: string | null;
  currency: string | null;
}

/**
 * D234 W3: the caller's lines made ready to store, before the VAT chokepoint.
 *  - US-A12.11: a line without a code for a `foreign_business` customer is prefilled with the not-taxable code.
 *  - US-A12.12: a named item must exist in this workspace (`not_found`, §H-TENANT: a foreign id reads the same);
 *    a line with `fillFromItem` takes its text, price and VAT code from Artikel's one filler (preview mode, so
 *    `items.line.fill` and `items.line.text_source` decide and nothing is stamped), and its unit from the item.
 *    The flag is never stored. The item's revenue account is not copied: A11 resolves it from `itemId` at issue.
 */
function preparedLines(
  ctx: WorkspaceContext,
  lines: readonly RecurringLineInput[],
  scope: LineScope,
  field: string,
): { ok: true; lines: RecurringLineInput[] } | { ok: false; result: Result } {
  const out: RecurringLineInput[] = [];
  for (const [index, source] of lines.entries()) {
    const position = index + 1;
    const { fillFromItem, ...line } = source;
    const costCentre = costCentreRefusal(ctx, line.costCenterId, undefined);
    if (costCentre !== null) return { ok: false, result: { ...costCentre, field: `${field}[${position}].costCenterId` } };
    // Critic 0424 round 2 (m2): a product line to a customer abroad prefills the goods export code.
    if (!hasTaxCode(line.taxCode)) {
      const prefill = contactPrefillTaxCode(ctx, scope.contactId, lineSupplyKind(ctx, line.itemId));
      if (prefill !== null) line.taxCode = prefill;
    }
    if (typeof line.itemId === 'string' && line.itemId.length > 0) {
      const item = ctx.store.db.prepare('SELECT id, unit FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.itemId) as
        | { id: string; unit: string | null }
        | undefined;
      if (item === undefined) return { ok: false, result: err('not_found', { field: `${field}[${position}].itemId`, itemId: line.itemId }) };
      if (fillFromItem === true) {
        // D00 G1 v4.4: the fill prices the line's DECISION (`lineDecision.ts`), never `line.unit`: the unit keys and
        // the decision ride on as decided. With `items.units` off a unit is a label and the fill reads none (D278).
        const filled = previewLineFill(
          ctx,
          {
            itemId: line.itemId,
            ...(decisionOf(line) !== undefined ? decidedKeysOf(line) : {}),
            ...(line.quantityMilli !== undefined ? { quantityMilli: line.quantityMilli } : {}),
            ...(Number.isInteger(line.unitPriceMinor) ? { unitPriceMinor: line.unitPriceMinor } : {}),
            taxCode: line.taxCode ?? null,
            description: line.description ?? null,
          },
          // The Serie template is not a dated document: saving it previews the item's price on the book's day
          // (`bookDay`), the same day the tick reads. Each run prices again on its own tick day (itemPricedLines).
          { verb: 'document', legacyContactId: scope.contactId, contactId: scope.contactId, currency: scope.currency ?? baseCurrencyOf(ctx), documentDate: bookDay(ctx) },
        );
        if (!filled.ok) {
          const refusal = filled as unknown as { error: string } & Record<string, unknown>;
          return { ok: false, result: err(refusal.error, { ...refusal, field: `${field}[${position}]`, position }) };
        }
        const got = (filled as unknown as { line: { unitPriceMinor?: number; taxCode?: string | null; description?: string | null } }).line;
        if (Number.isInteger(got.unitPriceMinor)) line.unitPriceMinor = got.unitPriceMinor as number;
        if (hasTaxCode(got.taxCode)) line.taxCode = got.taxCode;
        if (typeof got.description === 'string') line.description = got.description;
        // The unit the price was resolved in rides on to the template writer (guard 4), never stored.
        if (Object.prototype.hasOwnProperty.call(got, PRICED_IN)) Object.assign(line, { [PRICED_IN]: (got as Record<PropertyKey, unknown>)[PRICED_IN] });
        // D00 G1 v4.1 (m1): with units off a fill line keeps the item's unit as its label, as today (D278); with units
        // on the line is in its decided unit and nothing is written onto it here.
        if (!unitsOn(ctx) && (typeof line.unit !== 'string' || line.unit.length === 0) && typeof item.unit === 'string' && item.unit.length > 0) {
          out.push(stockLabelled(line, item.unit));
          continue;
        }
      }
    } else if (fillFromItem === true) {
      return { ok: false, result: err('invalid_input', { field: `${field}[${position}].itemId`, position, reason: 'fillFromItem needs the item the line is filled from' }) };
    }
    if (!Number.isInteger(line.unitPriceMinor) || line.unitPriceMinor < 0) {
      return { ok: false, result: err('invalid_input', { field: 'unitPriceMinor', position }) };
    }
    out.push(line);
  }
  return { ok: true, lines: out };
}

/**
 * D234 W3 (US-A12.13): a Serie bills in a currency the workspace keeps: its base currency, a bank account's, or
 * one it has a recorded exchange rate for (the invoice converts at the issue day's rate, A11 §H-FX). Null is
 * the base currency, as today.
 */
function refuseUnkeptCurrency(ctx: WorkspaceContext, currency: unknown): Result | null {
  if (currency === undefined || currency === null) return null;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency', currency });
  if (currency === baseCurrencyOf(ctx)) return null;
  const kept =
    ctx.store.db.prepare('SELECT 1 AS one FROM bank_account WHERE workspace_id = ? AND currency = ? LIMIT 1').get(ctx.workspaceId, currency) !== undefined ||
    ctx.store.db
      .prepare('SELECT 1 AS one FROM exchange_rate WHERE workspace_id = ? AND (base_currency = ? OR quote_currency = ?) LIMIT 1')
      .get(ctx.workspaceId, currency, currency) !== undefined;
  return kept ? null : err('invalid_input', { field: 'currency', currency, reason: 'currency_not_kept', detail: 'keep a bank account or an exchange rate in this currency first' });
}

/**
 * D00 G1 v4.1 (m1): a units-off fill line names the item's unit as its label (D278: what `lines_json` holds today).
 * Allowlisted in walk 2 of the decision chokepoint guard by this function's name: units off only, a label, no factor.
 */
function stockLabelled(line: RecurringLineInput, unit: string): RecurringLineInput {
  if (!Number.isInteger(line.unitPriceMinor) || line.unitPriceMinor < 0) return line;
  return { ...line, unit };
}

/**
 * D00 G1 v4.4: a caller's template lines through THE decider (`lineDecision.ts`). Two Serie answers stay as the r7
 * head gives them (r8 GO, must hold 4): a line's `unit` is trimmed before it is judged, and a factor on a line with no
 * item is refused `unit_factor_invalid` in the frozen shape (a text line's unit is a label, never a claim). An item
 * line's refusal names its field by index, as today (`lines[2].unitNum`). v4.5 (r8 critic F1): `currencyChanges` comes from
 * the one place that knows the patch, so a price in the stored currency is never kept in a new one (v4.1 m5).
 */
function decidedTemplateLines(
  ctx: WorkspaceContext,
  raw: unknown,
  field: string,
  stored: readonly RecurringLineInput[],
  context: 'create' | 'update',
  currency: string | null,
  currencyChanges: boolean,
): { ok: true; lines: unknown } | { ok: false; result: Result } {
  if (!Array.isArray(raw)) return { ok: true, lines: raw };
  const trimmed: Record<PropertyKey, unknown>[] = [];
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { ok: true, lines: raw }; // the whitelist answers it
    const line = entry as Record<PropertyKey, unknown>;
    const unit = typeof line.unit === 'string' ? line.unit.trim() : line.unit;
    const position = index + 1;
    const itemId = typeof line.itemId === 'string' && line.itemId.length > 0 ? line.itemId : null;
    const sentNum = line.unitNum;
    const sentDen = line.unitDen;
    const sentFactor = (sentNum !== undefined && sentNum !== null) || (sentDen !== undefined && sentDen !== null);
    if (sentFactor && itemId === null) {
      return {
        ok: false,
        result: err('unit_factor_invalid', {
          field: `${field}[${position}].unitNum`,
          position,
          itemId,
          unit: typeof unit === 'string' && unit.length > 0 ? unit : null,
          unitNum: sentNum,
          unitDen: sentDen,
          reason: FACTOR_REFUSAL_REASON,
        }),
      };
    }
    const said = typeof line.unit === 'string' ? { ...line, unit } : line;
    // Units off: the stock unit at 1/1 on a line the engine fills is its name alone, which is what such a line stores.
    if (line.fillFromItem === true && itemId !== null && sentNum === 1 && sentDen === 1 && !unitsOn(ctx) && unit === stockUnitOf(ctx, itemId)) {
      const { unitNum: _num, unitDen: _den, ...named } = said;
      trimmed.push(named);
      continue;
    }
    trimmed.push(said);
  }
  const decided = decideLines(ctx, storedTemplateLines(ctx, stored, currency), trimmed, { idKey: 'id', context, scope: { documentDate: () => bookDay(ctx) }, currencyChanges, linesField: field });
  if (!decided.ok) return decided;
  return { ok: true, lines: decided.lines };
}

/** Validate positions through the whitelist and the one generated-line chokepoint (US-A12.5). */
function checkedLines(
  ctx: WorkspaceContext,
  raw: unknown,
  field: string,
  allowEmpty = false,
  scope: LineScope = { contactId: null, currency: null },
  stored: readonly RecurringLineInput[] = [],
  mergeOntoStored = false,
  storedCurrency: string | null = scope.currency,
  mintIds = false,
): { ok: true; lines: RecurringLineInput[] } | { ok: false; result: Result } {
  // D00 G1 v4.4: every template line field is an `update` of the Serie: a line is decided against the stored line whose
  // id it sends, exactly; a next-only line against the stored next-only line of its id.
  // v4.5 (r8 F1): the stored lines are in the Serie's stored currency; a patch to another one keeps no price (m5). No
  // currency on a Serie is the book's own, so null and the base currency are the same currency. v4.8: THE currency
  // rule decides it (`currencyDecision`); with units off it reaches only a line stamped while units were on, which
  // then answers as today's unstamped line (a line sent without a price is refused, as today).
  const base = baseCurrencyOf(ctx);
  const currencyChanges = currencyDecision(ctx, storedCurrency ?? base, scope.currency ?? base).changes;
  const idErr = mergeOntoStored ? templateIdRefusal(raw, stored, field) : null;
  if (idErr !== null) return { ok: false, result: idErr };
  const decided = decidedTemplateLines(ctx, raw, field, mergeOntoStored ? stored : [], 'update', storedCurrency, currencyChanges);
  if (!decided.ok) return decided;
  const normalized = normalizeTemplateLines(decided.lines, false, allowEmpty, true);
  if (!normalized.ok) return normalized;
  const prepared = preparedLines(ctx, normalized.lines, scope, field);
  if (!prepared.ok) return prepared;
  const discounted = withDiscounts(ctx, prepared.lines, raw, mergeOntoStored ? stored : []);
  if (!discounted.ok) return discounted;
  const filled = fillGeneratedLineTaxCodes(ctx, discounted.lines);
  const missingCode = refuseMissingGeneratedTaxCode(ctx, filled, (n) => `${field}[${n}].taxCode`);
  if (missingCode !== null) return { ok: false, result: missingCode };
  const direction = refuseWrongVatDirection(ctx, filled);
  if (direction !== null) return { ok: false, result: direction };
  return { ok: true, lines: mergeOntoStored ? withTemplateIds(ctx, filled, namedLines(raw), mintIds) : filled };
}

/** A stored template line, as the discount of the line a caller sends is held against it. */
function discountedTemplateLine(ctx: WorkspaceContext, l: RecurringLineInput): DiscountedLine {
  const quantityMilli = l.quantityMilli ?? 1000;
  const discount = discountFromSaid(l);
  const itemId = l.itemId ?? null;
  return {
    itemId,
    quantityMilli,
    unitPriceMinor: l.unitPriceMinor,
    stamp: stampOfColumns(l.unit ?? null, l.unitNum ?? null, l.unitDen ?? null, itemId === null ? null : stockUnitOf(ctx, itemId)),
    open: false,
    discount,
    offMinor: discount === null ? 0 : lineNet(quantityMilli, l.unitPriceMinor, null) - lineNet(quantityMilli, l.unitPriceMinor, discount),
  };
}

/** D04.3a, D346: the discount and the cost centre of every line about to be stored. A line sent with its id and without the key keeps the one it has. */
function withDiscounts(ctx: WorkspaceContext, lines: RecurringLineInput[], raw: unknown, stored: readonly RecurringLineInput[]): { ok: true; lines: RecurringLineInput[] } | { ok: false; result: Result } {
  const sent = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
  const byId = new Map(stored.filter((l) => typeof l.id === 'string').map((l) => [l.id as string, l]));
  const out: RecurringLineInput[] = [];
  for (const [index, line] of lines.entries()) {
    const { discount: _said, ...rest } = line;
    const id = sent[index]?.id;
    const was = typeof id === 'string' ? byId.get(id) : undefined;
    // A form that shows no cost centre (the Studio's) sends none: only `costCenterId: null` takes it off.
    if (typeof was?.costCenterId === 'string' && !Object.hasOwn(sent[index] ?? {}, 'costCenterId')) rest.costCenterId = was.costCenterId;
    const settled = settleDiscount(ctx, rest, sent[index], was === undefined ? undefined : discountedTemplateLine(ctx, was), index + 1);
    if (!settled.ok) return settled;
    const refusal = aboveLineRefusal(line.quantityMilli ?? 1000, line.unitPriceMinor, settled.discount, index + 1);
    if (refusal !== null) return { ok: false, result: refusal };
    out.push(settled.discount === null ? rest : { ...rest, discount: discountSaid(settled.discount) });
  }
  return { ok: true, lines: out };
}

/** The stored line each sent line names by its id; undefined for a line sent without one, which is a new line. */
function namedLines(raw: unknown): (string | undefined)[] {
  return (Array.isArray(raw) ? (raw as ({ id?: unknown } | null)[]) : []).map((l) => (typeof l?.id === 'string' && l.id.length > 0 ? l.id : undefined));
}

/**
 * An id a template line is sent with names a line of THIS Serie, once, with units on or off and with or without an item: the
 * rule of a document (US-A10.31). An unknown one is a line somebody took out since the caller read the Serie: written as a
 * new line it would come back without its discount, so nothing is written.
 */
function templateIdRefusal(raw: unknown, stored: readonly RecurringLineInput[], field: string): Result | null {
  if (!Array.isArray(raw)) return null;
  const known = new Set(stored.map((l) => l.id));
  const seen = new Set<unknown>();
  for (const [index, line] of raw.entries()) {
    const id = (line as { id?: unknown } | null)?.id;
    if (id === undefined || id === null || id === '') continue;
    const at = { field: `${field}[${index + 1}].id`, position: index + 1, id };
    if (typeof id !== 'string' || !known.has(id)) return err('line_id_unknown', { ...at, reason: 'the id names no line of this Serie: read the Serie again, or leave the id out for a new line' });
    if (seen.has(id)) return err('invalid_input', { ...at, reason: 'one stored line is named twice: leave the id out of the copy' });
    seen.add(id);
  }
  // A Serie without a discount and a cost centre has no line ids to send (D278), so a form that read it then cannot name the
  // line that has one by now. Written as a new line it would bill the full price, or book without its cost centre, unseen, so
  // the caller says which it is.
  for (const [key, words] of [['discount', 'a discount'], ['costCenterId', 'a cost centre']] as const) {
    const left = stored.find((l) => l[key] !== undefined && l[key] !== null && typeof l.id === 'string' && !seen.has(l.id));
    const unsaid = raw.findIndex((l) => l !== null && typeof l === 'object' && !Object.hasOwn(l, 'id') && !Object.hasOwn(l, key));
    if (left === undefined || unsaid < 0) continue;
    return err('line_ids_needed', {
      field: `${field}[${unsaid + 1}].id`,
      position: unsaid + 1,
      storedLine: { id: left.id, description: left.description, [key]: left[key] },
      reason: `a stored line with ${words} is named by nobody: read the Serie again and send its lines with their ids, or \`id: null\` on a new line`,
    });
  }
  return null;
}

/**
 * THE LINE ID SURVIVES A SAVE: a line sent with the id of a stored line (`named`, judged by `templateIdRefusal`) is that line
 * and keeps the id, so the next save from the same form still finds its discount and its unit. A new line gets a fresh id with
 * `items.units` on or in a Serie with a discount or a cost centre; elsewhere nothing is added (D278). A one-off line gets one
 * `always`: a save, a draft and a run row name it by its id (US-A12.10).
 */
function withTemplateIds(ctx: WorkspaceContext, lines: RecurringLineInput[], named: readonly (string | undefined)[] = [], always = false): RecurringLineInput[] {
  const mint = always || unitsOn(ctx) || lines.some((l) => l.discount !== undefined || typeof l.costCenterId === 'string');
  return lines.map(({ id: _old, ...l }, index) => {
    const id = named[index] ?? (mint ? ctx.ids.next('rtline') : undefined);
    return id === undefined ? l : { id, ...l };
  });
}

/**
 * D00 G1 v4.1: THE ONE WRITER of a Serie's template lines (`lines_json`, `pending_change`, `next_only`). Every item line
 * passes guard 4 (`decidedStamp`: with units on its decision, compared by value; with units off no undecided whole
 * stamp), and this is the only place template lines are serialised. Writes only the columns it is handed, and
 * `updated_at` when given.
 */
export function writeTemplateLines(
  ctx: WorkspaceContext,
  scheduleId: string,
  fields: { lines?: readonly RecurringLineInput[]; pending?: PendingChange | null; nextOnly?: readonly RecurringLineInput[] | null },
  updatedAt?: string,
  persist = true,
): { lines_json?: string; pending_change?: string | null; next_only?: string | null } {
  const check = (lines: readonly RecurringLineInput[], where: string): void => {
    for (const l of lines) decidedStamp(ctx, l, { priceMinor: l.unitPriceMinor, quantityMilli: l.quantityMilli ?? 1000 }, where);
  };
  const sets: string[] = [];
  const values: (string | null)[] = [];
  const out: { lines_json?: string; pending_change?: string | null; next_only?: string | null } = {};
  if (fields.lines !== undefined) {
    check(fields.lines, 'recurring_schedule.lines_json');
    out.lines_json = JSON.stringify(fields.lines);
    sets.push('lines_json = ?');
    values.push(out.lines_json);
  }
  if (fields.pending !== undefined) {
    if (fields.pending !== null && fields.pending.lines !== undefined) check(fields.pending.lines, 'recurring_schedule.pending_change');
    out.pending_change = fields.pending === null ? null : JSON.stringify(fields.pending);
    sets.push('pending_change = ?');
    values.push(out.pending_change);
  }
  if (fields.nextOnly !== undefined) {
    if (fields.nextOnly !== null) check(fields.nextOnly, 'recurring_schedule.next_only');
    out.next_only = fields.nextOnly === null || fields.nextOnly.length === 0 ? null : JSON.stringify(fields.nextOnly);
    sets.push('next_only = ?');
    values.push(out.next_only);
  }
  if (updatedAt !== undefined) {
    sets.push('updated_at = ?');
    values.push(updatedAt);
  }
  // A dry run (US-A12.20) is handed the strings it would write and writes nothing.
  if (persist && sets.length > 0) {
    ctx.store.db.prepare(`UPDATE recurring_schedule SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`).run(...values, ctx.workspaceId, scheduleId);
  }
  return out;
}

/**
 * D00 G1 v4.1 (E7): the stored template lines a write without a verb carries (the introductory full-price copy, the
 * index confirmation, the pending change the tick applies), each an engine copy through THE decider: the stamp and
 * the price are kept, an index restates the price on the same stamp.
 */
function copiedTemplateLines(
  ctx: WorkspaceContext,
  lines: readonly RecurringLineInput[],
  currency: string | null,
  restate?: (line: RecurringLineInput) => number,
): RecurringLineInput[] {
  return lines.map((l) => {
    const price = restate !== undefined ? restate(l) : undefined;
    const base = price !== undefined ? { ...l, unitPriceMinor: price } : l;
    if (typeof l.itemId !== 'string' || l.itemId.length === 0) return base;
    const copied = copiedLine(ctx, base as unknown as Record<PropertyKey, unknown>, templateLineSource(ctx, l, currency, typeof l.id === 'string' ? l.id : 'template'), price !== undefined ? { priceMinor: price } : undefined);
    // A copy with no restated quantity is never refused (B1); a restated price on its own stamp neither.
    if (!copied.ok) throw new Error(`copiedTemplateLines: ${JSON.stringify(copied.result)}`);
    return copied.line as unknown as RecurringLineInput;
  });
}

/**
 * v4.8: THE currency rule for this call on this Serie (`currencyDecision`): no currency is the book's own, so null and
 * the base currency are one. Only `redecide` (units on) re-decides a stored line set; `develop` (units off, D278) is
 * today's change, byte for byte: the currency is written and every stored line set stays as stored.
 */
function serieCurrency(ctx: WorkspaceContext, row: ScheduleRow, scope: LineScope): CurrencyDecision {
  const base = baseCurrencyOf(ctx);
  return currencyDecision(ctx, row.currency ?? base, scope.currency ?? base);
}

/** v4.8 (rule 2): one stored item line re-priced by a currency change, as the update answers it. */
export interface ItemPriceRedecided {
  /** The stored line set (`lines`, `pendingChange.lines`, `nextOnly`, `introductory.fullPrice`). */
  field: string;
  /** The line's position in that set, from 1 (as a refusal names `<field>[n]`). */
  index: number;
  /** The stored price, in the Serie's old currency, and the decided price in the new one. */
  from: number;
  to: number;
}

/**
 * v4.6 (coordinator ruling 3, r8 F1's rule): the full-price lines an introductory change brings back after its periods.
 * The Serie's currency stays, or units are off (v4.8, D278: today's copy of the stored lines): they are engine copies
 * of the stored lines (E7, stamp and price kept). Units on and the patch changes the currency: they are re-decided like
 * every other stored line set (`reDecidedForCurrency`, v4.7).
 */
function fullPriceLines(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  scope: LineScope,
): { ok: true; lines: RecurringLineInput[]; redecided: ItemPriceRedecided[] } | { ok: false; result: Result } {
  const stored = readTemplateLines(row.lines_json);
  if (serieCurrency(ctx, row, scope).kind !== 'redecide') return { ok: true, lines: copiedTemplateLines(ctx, stored, row.currency), redecided: [] };
  return reDecidedForCurrency(ctx, stored, row, scope, 'introductory.fullPrice');
}

/** The key a stored line without a template id is named by while it is re-decided (never stored). */
const CURRENCY_SOURCE_ID = 'currency-source:';

/**
 * v4.7 (coordinator ruling): ONE stored line set of a Serie re-decided for a currency change, through the same
 * `checkedLines` (THE decider with `currencyChanges`) as a caller's set: every item line is resent by its id with no
 * price, so the filler prices it in the new currency or refuses it (`currency_mismatch` from the filler, naming
 * `<field>[n]`). A line that nothing can price in the new currency refuses the change, naming its field: a text line
 * with a price (`<field>[n].unitPriceMinor`). A text line at 0 goes as it is. Never the stored figure in the new
 * currency (v4.1 m5). Every set keeps its line ids (a line stored without one gets a fresh id, as every
 * save mints them while units are on).
 * v4.8: runs only under `redecide` (units on); with units off a currency change is today's (D278). A pinned line
 * (US-A12.9: an index confirmation's figure) is never re-priced silently: it refuses `currency_mismatch` naming the
 * pin, and the person confirms a new price (sends the lines) or drops the change (`cancelPendingChange`). The answer
 * names every re-priced item line (`ItemPriceRedecided`).
 */
function reDecidedForCurrency(
  ctx: WorkspaceContext,
  lines: readonly RecurringLineInput[],
  row: ScheduleRow,
  scope: LineScope,
  field: string,
): { ok: true; lines: RecurringLineInput[]; redecided: ItemPriceRedecided[] } | { ok: false; result: Result } {
  const base = baseCurrencyOf(ctx);
  const refuse = (position: number, pinned = false): { ok: false; result: Result } => ({
    ok: false,
    result: err('currency_mismatch', {
      field: `${field}[${position}].unitPriceMinor`,
      position,
      currency: scope.currency ?? base,
      storedCurrency: row.currency ?? base,
      ...(pinned
        ? {
            pricePinned: true,
            reason:
              field === 'pendingChange.lines'
                ? 'this line\'s price is pinned (a confirmed index or a planned change set it) in the Serie\'s stored currency: cancel the planned change (cancelPendingChange) with the currency change, then plan it again in the new currency'
                : field === 'introductory.fullPrice'
                  ? 'this line\'s price is pinned (a confirmed index or a planned change set it) in the Serie\'s stored currency: change the currency with the lines first, each with its price in the new currency, then plan the introductory price'
                  : 'this line\'s price is pinned (a confirmed index or a planned change set it) in the Serie\'s stored currency: send the lines with the currency change, each with its price in the new currency',
          }
        : { reason: 'this line is priced in the Serie\'s stored currency and nothing prices it in the new one: send the lines with the currency change' }),
    }),
  });
  const stored: RecurringLineInput[] = [];
  const resent: Record<string, unknown>[] = [];
  for (const [index, l] of lines.entries()) {
    const position = index + 1;
    const hasItem = typeof l.itemId === 'string' && l.itemId.length > 0;
    if (!hasItem) {
      if (l.unitPriceMinor !== 0) return refuse(position);
      const { pricePinned: _pin, ...text } = l;
      void _pin;
      stored.push(l);
      resent.push(text);
      continue;
    }
    if (l.pricePinned === true) return refuse(position, true);
    const id = typeof l.id === 'string' && l.id.length > 0 ? l.id : `${CURRENCY_SOURCE_ID}${index}`;
    const { unitPriceMinor: _price, pricePinned: _pin, ...rest } = l;
    void _price;
    void _pin;
    stored.push({ ...l, id });
    resent.push({ ...rest, id, fillFromItem: true });
  }
  const checked = checkedLines(ctx, resent, field, true, scope, stored, true, row.currency);
  if (!checked.ok) return checked;
  const redecided: ItemPriceRedecided[] = [];
  const out = checked.lines.map((l, index) => {
    const { id, ...rest } = l;
    const keptId = typeof id === 'string' && !id.startsWith(CURRENCY_SOURCE_ID) ? { id } : { id: ctx.ids.next('rtline') };
    const from = lines[index];
    if (from !== undefined && typeof from.itemId === 'string' && from.itemId.length > 0) {
      redecided.push({ field, index: index + 1, from: from.unitPriceMinor, to: l.unitPriceMinor });
    }
    // A text line keeps its pin (an item line that carries one refused above).
    return { ...keptId, ...rest, ...(from?.pricePinned === true ? { pricePinned: true } : {}) } as RecurringLineInput;
  });
  return { ok: true, lines: out, redecided };
}

/**
 * v4.7 (coordinator ruling): a currency change re-decides EVERY stored item line of the Serie at the time of the change,
 * in the write's transaction (`row` is read inside it): the template lines unless the call sends its own (`lines` or
 * `introductory`), and a waiting pending change's lines unless the call sets or cancels it (never at the tick). The free
 * one-off lines follow in `savedOneOffs`. One line nothing can price refuses the whole change, nothing written.
 * v4.8: only under `redecide` (units on). With units off (`develop`, D278) nothing is re-decided: the change writes the
 * currency and every stored line set stays as stored, as today.
 */
function currencyLineSets(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  scope: LineScope,
  sent: { lines: boolean; pending: boolean },
): { ok: true; lines?: RecurringLineInput[]; pending?: PendingChange; redecided: ItemPriceRedecided[] } | { ok: false; result: Result } {
  const out: { ok: true; lines?: RecurringLineInput[]; pending?: PendingChange; redecided: ItemPriceRedecided[] } = { ok: true, redecided: [] };
  if (serieCurrency(ctx, row, scope).kind !== 'redecide') return out;
  if (!sent.lines) {
    const lines = reDecidedForCurrency(ctx, readTemplateLines(row.lines_json), row, scope, 'lines');
    if (!lines.ok) return lines;
    out.lines = lines.lines;
    out.redecided.push(...lines.redecided);
  }
  const waiting = pendingChangeOf(row);
  if (!sent.pending && waiting !== null && waiting.lines !== undefined) {
    const lines = reDecidedForCurrency(ctx, waiting.lines, row, scope, 'pendingChange.lines');
    if (!lines.ok) return lines;
    out.pending = { ...waiting, lines: lines.lines };
    out.redecided.push(...lines.redecided);
  }
  return out;
}

/** The template lines without their ids, for every path that turns them into an invoice's (or a preview's) lines. */
function withoutTemplateIds(lines: RecurringLineInput[]): RecurringLineInput[] {
  return lines.map(({ id: _id, ...l }) => l);
}

// --- US-A12.10: the one-off lines (`oneOff.ts` states the rule) ---------------------------------

/** A free one-off line: what the next invoice bills, with what is stored, and the figure it had in another currency. */
interface FreeOneOff {
  stored: OneOffLine;
  line: RecurringLineInput & { id: string };
  from?: { unitPriceMinor: number; currency: string };
}

/** Where each one-off line of a Serie is: free, on a document a run made, or waiting for a person's word. */
interface OneOffs {
  free: FreeOneOff[];
  given: { line: OneOffLine; documentId: string; issued: boolean }[];
  open: { line: OneOffLine; reason: 'older_draft' | 'price'; documentIds: string[]; currency: string }[];
}

/** A stored one-off line without what the engine wrote on it. */
function plainOneOff({ draft: _draft, open: _open, ...line }: OneOffLine): RecurringLineInput & { id: string } {
  return line;
}

/** The one-off lines as a document, a preview and the VAT list take them: no id, and none of the engine's marks. */
function billedOneOffs(free: readonly FreeOneOff[]): RecurringLineInput[] {
  return withoutTemplateIds(free.map((f) => f.line));
}

/**
 * THE ONE FUNCTION THAT SAYS WHAT IS FREE (US-A12.10). A line is free while it names no document, or one that is gone. The run,
 * a save, a currency change, the reads, the walk and the VAT list ask here and nowhere else.
 *
 * A line that comes back from a document keeps its figure; when the Serie bills in another currency by then, and `items.units`
 * is on, the line alone is decided again (`reDecidedForCurrency`), and one nothing prices is `open` for the reason `price`. That
 * is worked out from the line's currency at each read and never stored, so it ends when the Serie goes back.
 */
function freeOneOff(ctx: WorkspaceContext, row: ScheduleRow): OneOffs {
  const out: OneOffs = { free: [], given: [], open: [] };
  for (const stored of listedOneOffs(ctx, row)) {
    const status = stored.draft === undefined ? null : documentStatus(ctx, stored.draft.documentId);
    if (stored.draft !== undefined && status !== null) {
      out.given.push({ line: stored, documentId: stored.draft.documentId, issued: status !== 'draft' });
      continue;
    }
    const waiting = stored.open === undefined ? [] : questionedDocuments(ctx, stored.open);
    if (stored.open !== undefined && waiting.length > 0) {
      out.open.push({ line: stored, reason: 'older_draft', documentIds: waiting, currency: stored.open.currency });
      continue;
    }
    const line = plainOneOff(stored);
    const currency = stored.draft?.currency ?? stored.open?.currency;
    const moved = currency === undefined ? { line } : oneOffInCurrency(ctx, row, line, currency, { contactId: row.contact_id, currency: row.currency });
    if (moved === null) {
      out.open.push({ line: stored, reason: 'price', documentIds: [], currency: currency as string });
      continue;
    }
    const from = moved.from ?? stored.draft?.from;
    out.free.push({ stored, line: moved.line, ...(from !== undefined ? { from } : {}) });
  }
  return out;
}

/** A line whose figure is in `currency`, as the Serie bills it in `scope`; null when nothing prices it there. */
function oneOffInCurrency(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  line: RecurringLineInput & { id: string },
  currency: string,
  scope: LineScope,
): { line: RecurringLineInput & { id: string }; from?: FreeOneOff['from'] } | null {
  const was = { ...row, currency };
  if (serieCurrency(ctx, was, scope).kind !== 'redecide') return { line };
  const decided = reDecidedForCurrency(ctx, [line], was, scope, 'nextOnly');
  if (!decided.ok) return null;
  const [now] = decided.lines as (RecurringLineInput & { id: string })[];
  if (now === undefined) return null;
  return { line: storedOneOff(now), ...(decided.redecided.length > 0 ? { from: { unitPriceMinor: line.unitPriceMinor, currency } } : {}) };
}

/** What a read says about the one-off lines: each is in exactly one of the lists. */
function oneOffView(ctx: WorkspaceContext, row: ScheduleRow) {
  const { free, given, open } = freeOneOff(ctx, row);
  const onDocuments = (issued: boolean): { documentId: string; lines: RecurringLineInput[] }[] => {
    const by = new Map<string, RecurringLineInput[]>();
    for (const g of given) if (g.issued === issued) by.set(g.documentId, [...(by.get(g.documentId) ?? []), plainOneOff(g.line)]);
    return [...by].map(([documentId, lines]) => ({ documentId, lines }));
  };
  const base = baseCurrencyOf(ctx);
  const prices = free.flatMap((f) =>
    f.from === undefined ? [] : [{ id: f.line.id, from: f.from.unitPriceMinor, fromCurrency: f.from.currency, to: f.line.unitPriceMinor, toCurrency: row.currency ?? base }],
  );
  return {
    nextOnly: free.map((f) => f.line),
    nextOnlyInDraft: onDocuments(false),
    nextOnlyBilled: onDocuments(true),
    nextOnlyOpen: open.map((o) => ({ id: o.line.id, reason: o.reason, documentIds: o.documentIds, currency: o.currency, line: plainOneOff(o.line) })),
    ...(prices.length > 0 ? { nextOnlyPrices: prices } : {}),
  };
}

/** The Serien with a one-off line only a person can answer for (the Serien queue). An ended Serie takes no answer any more. */
export function openOneOffs(ctx: WorkspaceContext): { id: string; label: string; since: string; count: number }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT s.*, COALESCE(s.name, c.name, s.id) AS label FROM recurring_schedule s
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status <> 'ended' AND s.next_only IS NOT NULL ORDER BY s.created_at, s.id`,
    )
    .all(ctx.workspaceId) as (ScheduleRow & { label: string })[];
  return rows.map((row) => ({ id: row.id, label: row.label, since: row.updated_at, count: freeOneOff(ctx, row).open.length })).filter((r) => r.count > 0);
}

/** Stores the list, through the one template writer. A line a caller sent is decided; every other one is an engine copy. */
function writeOneOffs(ctx: WorkspaceContext, row: ScheduleRow, lines: readonly OneOffLine[]): void {
  const decided = lines.map((l) =>
    decisionOf(l) !== undefined ? l : (copiedTemplateLines(ctx, [l], l.draft?.currency ?? l.open?.currency ?? row.currency)[0] as OneOffLine),
  );
  row.next_only = writeTemplateLines(ctx, row.id, { nextOnly: decided }).next_only ?? null;
}

/** The row's one-off columns as they are stored now: a run row, a settle and the next period read what the create wrote. */
function refreshOneOffs(ctx: WorkspaceContext, row: ScheduleRow): void {
  const now = readSchedule(ctx, row.id);
  if (now === undefined) return;
  row.next_only = now.next_only ?? null;
  row.one_off_draft = now.one_off_draft ?? null;
}

/** One line that left the list outside a settle. The chain holds no values, so its entity names the Serie, the line and the document. */
function recordOneOff(ctx: WorkspaceContext, scheduleId: string, lineId: string, documentId: string, action: 'recurring_one_off_billed' | 'recurring_one_off_closed'): void {
  ctx.audit.record({ entityKind: 'recurring_one_off', entityId: `${scheduleId}:${lineId}:${documentId}`, action, actor: ctx.actor, at: ctx.clock.now() });
}

/**
 * The step at the start of each run and each write of a Serie: once, the look at the documents from before the list named any;
 * always, the lines of a document that is no longer a draft leave the list. It writes no run row and moves no cursor. The
 * cursor's own period is left to its settle, which records the lines and reports the invoice. A document whose period has no
 * settled row naming the line (the rhythm moved) will never get one, so the line goes into the audit chain instead.
 */
function settleOneOffs(ctx: WorkspaceContext, row: ScheduleRow): void {
  ctx.store.tx(() => {
    // `row` may be old: a run reads all its Serien at its start, and another process may have saved a line or made a draft
    // since. The list is judged and written as it stands now; every other column of `row` stays, so `serieChanged` sees it move.
    const now = readSchedule(ctx, row.id);
    if (now === undefined) return;
    const looked = typeof now.one_off_draft === 'string';
    // US-A12.38: what an older version kept of its drafts becomes rows here, before the change of this act is written.
    // Where only the run log names the draft of a settled period, how far it reached would be a guess from the Serie of today.
    for (const period of new Set([lastDraft(ctx, now.id)?.period, now.next_run_date])) {
      const kept = period === undefined ? undefined : keptCover(ctx, now.id, period);
      if (period === undefined || kept === undefined || (kept.periods === undefined && settledRow(ctx, now.id, period) !== undefined)) continue;
      writeCover(ctx, now.id, coverOf(ctx, now, period) as DraftCover);
    }
    const listed = listedOneOffs(ctx, now);
    const own = settledRow(ctx, now.id, now.next_run_date) === undefined ? periodDocument(ctx, now.id, now.next_run_date) : undefined;
    const billed = listed.filter((l) => l.draft !== undefined && l.draft.documentId !== own && !['draft', null].includes(documentStatus(ctx, l.draft.documentId)));
    if (listed.length > 0 && (!looked || billed.length > 0)) writeOneOffs(ctx, now, listed.filter((l) => !billed.includes(l)));
    if (!looked) now.one_off_draft = writeLastDraft(ctx, now.id, null);
    for (const l of billed) {
      const documentId = (l.draft as { documentId: string }).documentId;
      if (!rowsRecording(ctx, now.id, l.id).some((r) => r.settled && r.documentId === documentId)) recordOneOff(ctx, now.id, l.id, documentId, 'recurring_one_off_billed');
    }
    row.next_only = now.next_only ?? null;
    row.one_off_draft = now.one_off_draft ?? null;
  });
}

/** The columns a run decides with or builds a draft from: the draft is made only while the Serie still reads as the run read it. */
const DRAFTED_FROM = [
  'lines_json', 'next_only', 'currency', 'contact_id', 'due_days', 'due_days_rule', 'notes', 'customer_reference', 'pending_change', 'skip_requests', 'skip_through',
  'interval', 'custom_days', 'anchor_date', 'interval_count', 'monthly_rule', 'billing_timing', 'prebill_periods',
  'next_run_date', 'end_date', 'max_occurrences', 'occurrences_done', 'auto_issue', 'auto_send', 'auto_send_by', 'status',
] as const satisfies readonly (keyof ScheduleRow)[];

/** Whether anybody changed the Serie since the run read it. */
function serieChanged(ctx: WorkspaceContext, row: ScheduleRow): boolean {
  const now = readSchedule(ctx, row.id);
  return now === undefined || DRAFTED_FROM.some((column) => (now[column] ?? null) !== (row[column] ?? null));
}

/** Gives the free lines a run sent to the document it made: each names it, with the figure that was sent and its currency. */
function giveOneOffs(ctx: WorkspaceContext, row: ScheduleRow, sent: readonly FreeOneOff[], documentId: string): void {
  if (sent.length === 0) return;
  const currency = row.currency ?? baseCurrencyOf(ctx);
  writeOneOffs(
    ctx,
    row,
    listedOneOffs(ctx, row).map((stored): OneOffLine => {
      const given = sent.find((f) => f.line.id === stored.id);
      return given === undefined ? stored : { ...storedOneOff(given.line), draft: { documentId, currency, ...(given.from !== undefined ? { from: given.from } : {}) } };
    }),
  );
}

/** A line as it is stored: its keys, without the decision a re-pricing left on it (the writer makes an engine copy). */
function storedOneOff(line: RecurringLineInput & { id: string }): RecurringLineInput & { id: string } {
  return Object.fromEntries(Object.entries(line)) as unknown as RecurringLineInput & { id: string };
}

interface OneOffInput {
  nextOnly?: unknown;
  nextOnlyRead?: unknown;
  oneOffOpen?: unknown;
}

type SavedOneOffs =
  | { ok: true; lines?: OneOffLine[]; closed: OneOffLine[]; redecided: ItemPriceRedecided[]; said: { nextOnlyRemoved?: RecurringLineInput[]; nextOnlyKept?: RecurringLineInput[] } }
  | { ok: false; result: Result };

/**
 * What a save makes of the one-off lines, judged on the row read inside its own transaction.
 *  - `nextOnly` replaces the free lines the caller read. A line that went with a draft, one already billed and an open one are
 *    not the caller's to change: their id refuses, sent or read and left out.
 *  - A free line that is not among `nextOnlyRead` stays. Without `nextOnlyRead` one that came back from a cancelled draft stays:
 *    the caller may have read the Serie while the draft held it.
 *  - A change of the Serie's currency reaches the free lines it leaves; one that comes back to the currency its figure is in
 *    keeps that figure.
 *  - `oneOffOpen` answers for the open lines.
 */
function savedOneOffs(ctx: WorkspaceContext, row: ScheduleRow, input: OneOffInput, scope: LineScope): SavedOneOffs {
  const refuse = (error: string, detail: Record<string, unknown>): { ok: false; result: Result } => ({ ok: false, result: err(error, detail) });
  const saves = input.nextOnly !== undefined;
  const { free, given, open } = freeOneOff(ctx, row);
  /** Why a line of this id is not the caller's to change, or null for a free one and one nobody knows. */
  const taken = (id: string, field: string): { ok: false; result: Result } | null => {
    const on = given.find((g) => g.line.id === id);
    const recorded = on === undefined ? rowsRecording(ctx, row.id, id).find((r) => !['draft', null].includes(documentStatus(ctx, r.documentId)))?.documentId : undefined;
    const billedOn = on?.issued === true ? on.documentId : recorded;
    if (billedOn !== undefined) return refuse('one_off_billed', { field, id, documentId: billedOn, reason: 'this line is on an issued invoice: read the Serie again' });
    if (on !== undefined) return refuse('one_off_in_draft', { field, id, documentId: on.documentId, reason: 'this line went with a draft: edit or cancel that draft' });
    const asked = open.find((o) => o.line.id === id);
    if (asked !== undefined) return refuse('one_off_open', { field, id, openReason: asked.reason, documentIds: asked.documentIds, reason: 'say with oneOffOpen whether this line was billed' });
    return null;
  };

  let read: Set<string> | undefined;
  if (input.nextOnlyRead !== undefined) {
    if (!saves || !Array.isArray(input.nextOnlyRead) || input.nextOnlyRead.some((id) => typeof id !== 'string')) return refuse('invalid_input', { field: 'nextOnlyRead' });
    read = new Set(input.nextOnlyRead as string[]);
  }
  const named = namedLines(input.nextOnly);
  const sent = new Set(named.filter((id): id is string => id !== undefined));
  for (const [index, id] of named.entries()) {
    const refusal = id === undefined ? null : taken(id, `nextOnly[${index + 1}].id`);
    if (refusal !== null) return refusal;
  }
  for (const [index, id] of [...(read ?? [])].entries()) {
    const refusal = sent.has(id) ? null : taken(id, `nextOnlyRead[${index + 1}]`);
    if (refusal !== null) return refusal;
  }

  const stays = (f: FreeOneOff): boolean =>
    !sent.has(f.line.id) && (!saves || (read !== undefined ? !read.has(f.line.id) : f.stored.draft !== undefined || f.stored.open !== undefined));
  let entered: OneOffLine[] = [];
  if (saves) {
    // With `nextOnlyRead` the caller has said which lines it takes off, so only the lines it names are held against it.
    const against = free.filter((f) => sent.has(f.line.id) || (read === undefined && !stays(f))).map((f) => f.line);
    const checked = checkedLines(ctx, input.nextOnly, 'nextOnly', true, scope, against, true, row.currency, true);
    if (!checked.ok) return checked;
    entered = checked.lines as OneOffLine[];
  }

  const redecided: ItemPriceRedecided[] = [];
  const kept = new Map<string, OneOffLine>();
  const moves = serieCurrency(ctx, row, scope).changes;
  for (const [index, f] of free.entries()) {
    if (!stays(f)) continue;
    if (!moves) {
      kept.set(f.line.id, f.stored);
      continue;
    }
    const figure = f.stored.draft?.currency ?? f.stored.open?.currency;
    const target = scope.currency ?? baseCurrencyOf(ctx);
    if (figure === target || serieCurrency(ctx, row, scope).kind !== 'redecide') {
      kept.set(f.line.id, storedOneOff(plainOneOff(f.stored)));
      continue;
    }
    const decided = reDecidedForCurrency(ctx, [f.line], row, scope, 'nextOnly');
    if (!decided.ok) return { ok: false, result: atPosition(decided.result, index + 1) };
    kept.set(f.line.id, decided.lines[0] as OneOffLine);
    redecided.push(...decided.redecided.map((r) => ({ ...r, index: index + 1 })));
  }

  const answers = answeredOneOffs(ctx, row, input.oneOffOpen, open, scope, taken);
  if (!answers.ok) return answers;

  if (!saves && !moves && input.oneOffOpen === undefined) return { ok: true, closed: [], redecided, said: {} };
  const lines: OneOffLine[] = [];
  const closed: OneOffLine[] = [];
  for (const l of listedOneOffs(ctx, row)) {
    const answer = answers.by.get(l.id);
    if (answer === 'billed') closed.push(l);
    else if (answer !== undefined) lines.push(answer);
    else if (!free.some((f) => f.line.id === l.id)) lines.push(l);
    else if (kept.has(l.id)) lines.push(kept.get(l.id) as OneOffLine);
  }
  const removed = saves ? free.filter((f) => !sent.has(f.line.id) && !kept.has(f.line.id)).map((f) => f.line) : [];
  const left = saves ? lines.filter((l) => !answers.by.has(l.id) && !given.some((g) => g.issued && g.line.id === l.id)).map(plainOneOff) : [];
  return {
    ok: true,
    lines: [...lines, ...entered],
    closed,
    redecided,
    said: { ...(removed.length > 0 ? { nextOnlyRemoved: removed } : {}), ...(left.length > 0 ? { nextOnlyKept: left } : {}) },
  };
}

/** A refusal of a set of one line, naming the line's own position. */
function atPosition(result: Result, position: number): Result {
  const { field, position: _one, ...rest } = result as unknown as { field?: unknown; position?: unknown };
  return { ...rest, ...(typeof field === 'string' ? { field: field.replace('[1]', `[${position}]`) } : {}), position } as unknown as Result;
}

/** What a person says about the open lines: billed (the line leaves) or not (it is free, with a price when it had none). */
function answeredOneOffs(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  raw: unknown,
  open: OneOffs['open'],
  scope: LineScope,
  taken: (id: string, field: string) => { ok: false; result: Result } | null,
): { ok: true; by: Map<string, OneOffLine | 'billed'> } | { ok: false; result: Result } {
  const by = new Map<string, OneOffLine | 'billed'>();
  if (raw === undefined) return { ok: true, by };
  if (!Array.isArray(raw)) return { ok: false, result: err('invalid_input', { field: 'oneOffOpen' }) };
  for (const [index, entry] of raw.entries()) {
    const at = `oneOffOpen[${index + 1}]`;
    const answer = (typeof entry === 'object' && entry !== null ? entry : {}) as { id?: unknown; billed?: unknown; unitPriceMinor?: unknown };
    if (typeof answer.id !== 'string' || by.has(answer.id)) return { ok: false, result: err('invalid_input', { field: `${at}.id` }) };
    if (typeof answer.billed !== 'boolean') return { ok: false, result: err('invalid_input', { field: `${at}.billed` }) };
    const asked = open.find((o) => o.line.id === answer.id);
    if (asked === undefined) {
      const refusal = taken(answer.id, `${at}.id`);
      if (refusal !== null) return refusal;
      return { ok: false, result: err('invalid_state', { field: `${at}.id`, id: answer.id, reason: 'one_off_not_open' }) };
    }
    const price = answer.unitPriceMinor;
    if (price !== undefined && (answer.billed || !Number.isInteger(price) || (price as number) < 0)) return { ok: false, result: err('invalid_input', { field: `${at}.unitPriceMinor` }) };
    if (answer.billed) {
      by.set(answer.id, 'billed');
      continue;
    }
    const line = plainOneOff(asked.line);
    const moved = oneOffInCurrency(ctx, row, line, asked.currency, scope);
    if (moved === null && price === undefined) {
      return { ok: false, result: err('invalid_input', { field: `${at}.unitPriceMinor`, reason: 'price_missing', id: line.id, currency: scope.currency ?? baseCurrencyOf(ctx), storedCurrency: asked.currency }) };
    }
    if (moved !== null && price !== undefined) return { ok: false, result: err('invalid_input', { field: `${at}.unitPriceMinor`, reason: 'price_known', id: line.id, unitPriceMinor: moved.line.unitPriceMinor }) };
    by.set(answer.id, moved !== null ? storedOneOff(moved.line) : (copiedTemplateLines(ctx, [line], scope.currency, () => price as number)[0] as OneOffLine));
  }
  return { ok: true, by };
}

/** Writes what `savedOneOffs` decided, in the save's transaction. */
function writeSavedOneOffs(ctx: WorkspaceContext, row: ScheduleRow, saved: Extract<SavedOneOffs, { ok: true }>): void {
  if (saved.lines !== undefined) writeOneOffs(ctx, row, saved.lines);
  for (const l of saved.closed) recordOneOff(ctx, row.id, l.id, l.open?.documentId ?? l.draft?.documentId ?? '', 'recurring_one_off_closed');
}

/**
 * The document the runs made for a period, by the key they make it under; undefined when none was made. It may be gone. A
 * restored book has no keys, but the rows of its documents.
 */
function periodDocument(ctx: WorkspaceContext, scheduleId: string, period: string): string | undefined {
  const made = ctx.store.recallIdempotent<Result>(ctx.workspaceId, `recurring:${scheduleId}:${period}`, 'create_document');
  if (made !== undefined) return documentIdOf(made);
  const kept = keptCover(ctx, scheduleId, period);
  return kept !== undefined && kept.head === period && kept.documentId !== null ? kept.documentId : undefined;
}

/**
 * What the document of a period covers. One that only the run log names is worked out from the Serie as it stands, as the
 * version that made it did. Somebody else's invoice under the key of a run is named nowhere and is one period.
 */
function coverOf(ctx: WorkspaceContext, row: ScheduleRow, period: string): DraftCover | undefined {
  const kept = keptCover(ctx, row.id, period);
  if (kept !== undefined) return { ...kept, periods: kept.periods ?? [period, ...prebillAhead(ctx, row, period)] };
  const documentId = periodDocument(ctx, row.id, period);
  return documentId === undefined ? undefined : { head: period, documentId, periods: [period] };
}

/** The periods billed with this one: those on its document where one was made, else as the Serie says now. */
function aheadOf(ctx: WorkspaceContext, row: ScheduleRow, period: string, cover = coverOf(ctx, row, period)): string[] {
  return cover === undefined ? prebillAhead(ctx, row, period) : cover.periods.filter((key) => key !== period && settledRow(ctx, row.id, key) === undefined);
}

/** A dry run and the walk keep the look and what they foresee on their own copy of the row. */
function lookInMemory(ctx: WorkspaceContext, row: ScheduleRow): void {
  const listed = listedOneOffs(ctx, row);
  row.next_only = listed.length > 0 ? JSON.stringify(listed) : null;
  row.one_off_draft = row.one_off_draft ?? '{}';
}

/** The free lines went with a foreseen invoice: what stays on the copy are the lines on documents and the open ones. */
function giveInMemory(ctx: WorkspaceContext, row: ScheduleRow): void {
  const { given, open } = freeOneOff(ctx, row);
  const left = [...given, ...open].map((l) => l.line);
  row.next_only = left.length > 0 ? JSON.stringify(left) : null;
}

/** The occurrence `n` periods after the cursor (US-A12.21's introductory price, US-A12.22's next period). */
function occurrenceFrom(row: ScheduleRow, from: string, steps: number): string | undefined {
  let at: string | undefined = from;
  for (let i = 0; i < steps && at !== undefined; i += 1) at = periodEndExclusive(row, at);
  return at;
}

/** Validate the index clause of a patch, merged over the stored one (US-A12.22). */
function patchedIndexation(row: ScheduleRow, patch: UpdateRecurringSchedulePatch): { ok: true; value: Indexation | null | undefined } | { ok: false; result: Result } {
  const touched = patch.indexation !== undefined || patch.indexDate !== undefined || patch.indexPercentBp !== undefined || patch.indexBothWays !== undefined;
  if (!touched) return { ok: true, value: undefined };
  const stored = indexationOf(row);
  const kind = patch.indexation !== undefined ? patch.indexation : stored?.kind ?? 'none';
  if (!isOneOf(INDEXATION_KINDS, kind)) return { ok: false, result: err('invalid_input', { field: 'indexation' }) };
  if (kind === 'none') return { ok: true, value: null };
  const indexDate = patch.indexDate !== undefined ? patch.indexDate : stored?.indexDate;
  if (!isIsoDate(indexDate)) return { ok: false, result: err('invalid_input', { field: 'indexDate' }) };
  const value: Indexation = { kind, indexDate };
  if (kind === 'percent') {
    const bp = patch.indexPercentBp !== undefined ? patch.indexPercentBp : stored?.percentBp;
    if (!Number.isInteger(bp) || (bp as number) <= -10000 || (bp as number) > 10000) {
      return { ok: false, result: err('invalid_input', { field: 'indexPercentBp' }) };
    }
    value.percentBp = bp as number;
  }
  const bothWays = patch.indexBothWays !== undefined ? patch.indexBothWays : stored?.bothWays;
  if (bothWays !== undefined && typeof bothWays !== 'boolean') return { ok: false, result: err('invalid_input', { field: 'indexBothWays' }) };
  if (bothWays === true) value.bothWays = true;
  return { ok: true, value };
}

/** One line's price after an index factor, whole Rappen (US-A12.22). Half a Rappen rounds up. */
function indexedPrice(price: number, num: number, den: number): number {
  return Math.round((price * num) / den);
}

export interface UpdateRecurringScheduleInput {
  scheduleId: string;
  patch: UpdateRecurringSchedulePatch;
  /** D234 W2 (US-A12.21): the patch is stored as the ONE pending change, applied by the tick from this day. */
  effectiveFrom?: string;
  /** D234 W2 (US-A12.21): withdraw the pending change. */
  cancelPendingChange?: boolean;
  /** D234 W2 (US-A12.21): the lower price for `periods` periods now, the stored lines back after them. */
  introductory?: { periods?: unknown; lines?: unknown };
  /** D234 W2 (US-A12.10): lines the next billed period carries once; an empty list clears them. */
  nextOnly?: unknown;
  /** US-A12.10: the ids of the free one-off lines the caller read; one that is not among them stays. */
  nextOnlyRead?: unknown;
  /** US-A12.10: `[{id, billed, unitPriceMinor?}]`, the answers for the open one-off lines. */
  oneOffOpen?: unknown;
  /** US-A12.1: the `autoIssue` the caller read. Sent back as it was read it says yes to what stands and switches nothing. */
  autoIssueRead?: boolean;
  /** D234 W2 (US-A12.22): confirm the waiting index adjustment; with `lik` the two index values. */
  confirmIndex?: { likFrom?: unknown; likTo?: unknown };
  /** The same change sent again under its key answers what the first call did and writes nothing. */
  idempotencyKey?: string;
}

/**
 * The call without its `autoIssue` where that only repeats what the caller read and somebody else has switched it since: a
 * form left open does not undo that, and says no yes to it either. Judged on the row of the transaction that writes. Only
 * for a person's own save: what an agent proposes and a person approves does what the card says.
 */
function unlessSwitchedSince(ctx: WorkspaceContext, input: UpdateRecurringScheduleInput, stored: ScheduleRow): UpdateRecurringScheduleInput {
  const { autoIssue, ...rest } = input.patch;
  const repeated = autoIssue !== undefined && autoIssue === input.autoIssueRead && contentAuthor(ctx) === 'person';
  return repeated && autoIssue !== (stored.auto_issue === 1) ? { ...input, patch: rest } : input;
}

export function updateRecurringSchedule(ctx: WorkspaceContext, input: UpdateRecurringScheduleInput): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  // Before any check: what the first call made true (a planned change, a confirmed index) would refuse its own repeat.
  const done = key === undefined ? undefined : ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'update_recurring_schedule');
  if (done !== undefined) return done;
  const act = (write: () => Result): Result => (key === undefined ? ctx.store.tx(write) : ctx.store.rememberIdempotent(ctx.workspaceId, key, 'update_recurring_schedule', write));
  // D156 critic F1: the schema requires the patch; a call without one was an unkeyed no-op update.
  if (typeof input.patch !== 'object' || input.patch === null || Array.isArray(input.patch)) {
    return err('invalid_input', { field: 'patch' });
  }
  const row = readSchedule(ctx, input.scheduleId);
  if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
  if (row.status === 'ended') return err('schedule_ended', { scheduleId: input.scheduleId });
  const patch = input.patch ?? {};
  const contract = checkedContract(patch);
  if (!contract.ok) return err('invalid_input', { field: contract.field });
  const prebill = checkedPrebill(patch.prebillPeriods);
  if (!prebill.ok) return err('invalid_input', { field: 'prebillPeriods', min: 1, max: PREBILL_MAX_PERIODS });
  // D234 W3 (US-A12.11, US-A12.12, US-A12.13): the customer and currency the patched lines are filled for.
  const lineScope: LineScope = {
    contactId: typeof patch.contactId === 'string' ? patch.contactId : row.contact_id,
    currency: patch.currency !== undefined ? (patch.currency ?? null) : row.currency,
  };
  if (patch.currency !== undefined) {
    const currencyRefused = refuseUnkeptCurrency(ctx, patch.currency);
    if (currencyRefused !== null) return currencyRefused;
  }

  const reference = checkedReference(patch.customerReference);
  if (!reference.ok) return reference.result;
  const tooLong = dueDaysTooLong(patch.dueDays, row.due_days);
  if (tooLong !== null) return tooLong;
  const rule = judgeTermsRule('dueDaysRule', { days: patch.dueDays, rule: patch.dueDaysRule }, { days: row.due_days });
  if ('refusal' in rule) return rule.refusal;

  // --- D234 W2 (US-A12.21): a change from a date is stored, never applied here. ---
  if (input.effectiveFrom !== undefined) {
    if (!isIsoDate(input.effectiveFrom)) return err('invalid_input', { field: 'effectiveFrom' });
    if (input.effectiveFrom < row.next_run_date) {
      return err('invalid_input', { field: 'effectiveFrom', reason: 'before_next_run', nextRunDate: row.next_run_date });
    }
    for (const key of Object.keys(patch)) {
      if (!PENDING_CHANGE_KEYS.has(key)) return err('invalid_input', { field: key, reason: 'not_with_effectiveFrom' });
    }
    if (pendingChangeOf(row) !== null) {
      return err('invalid_state', { field: 'effectiveFrom', reason: 'pending_change_exists', pendingChange: pendingChangeOf(row) });
    }
    const change: PendingChange = { effectiveFrom: input.effectiveFrom };
    if (patch.lines !== undefined) {
      const checked = checkedLines(ctx, patch.lines, 'lines', false, lineScope, readTemplateLines(row.lines_json), true, row.currency);
      if (!checked.ok) return checked.result;
      change.lines = checked.lines;
    }
    if (patch.dueDays !== undefined) {
      if (patch.dueDays !== null && (!Number.isInteger(patch.dueDays) || (patch.dueDays as number) < 0)) return err('invalid_input', { field: 'dueDays' });
      change.dueDays = patch.dueDays;
    }
    if (rule.write !== undefined) change.dueDaysRule = rule.write;
    if (patch.notes !== undefined) change.notes = patch.notes;
    if (reference.value !== undefined) change.customerReference = reference.value;
    if (patch.name !== undefined) change.name = patch.name;
    // The switch is planned only where the plan changes it: a form repeats it as it stands, and that is no word about the day.
    return orRefused(() =>
      act(() => {
        // The one-off lines go with the next invoice whenever the change applies, so they are saved here as in any other save.
        const current = readSchedule(ctx, row.id) as ScheduleRow;
        const said = unlessSwitchedSince(ctx, input, current);
        if (said.patch.autoIssue !== undefined && (said.patch.autoIssue === true) !== (current.auto_issue === 1)) change.autoIssue = said.patch.autoIssue === true;
        settleOneOffs(ctx, current);
        // For the customer and the currency the Serie has now: a planned change carries neither, and another process may have moved them.
        const oneOffs = savedOneOffs(ctx, current, input, { contactId: current.contact_id, currency: current.currency });
        if (!oneOffs.ok) throw new RecurringUpdateAbort(oneOffs.result);
        writeSavedOneOffs(ctx, current, oneOffs);
        writeTemplateLines(ctx, row.id, { pending: change }, ctx.clock.now());
        noteSeriesChange(ctx, row, said);
        recordHistory(ctx, row.id, 'recurring_change_planned');
        return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, row.id) as ScheduleRow), pendingChange: change, ...oneOffs.said });
      }),
    );
  }

  // Validate the EFFECTIVE cadence: the patched fields merged over the stored ones, so
  // `end_before_anchor` is refused on the pair as it will exist, not only on the fields named
  // (critic probes C4, R8).
  const cadence = validateCadence({
    interval: patch.interval !== undefined ? patch.interval : row.interval,
    customDays: patch.customDays !== undefined ? patch.customDays : row.custom_days,
    anchorDate: patch.anchorDate !== undefined ? patch.anchorDate : row.anchor_date,
    endDate: patch.endDate !== undefined ? patch.endDate : row.end_date,
    dueDays: patch.dueDays !== undefined ? patch.dueDays : row.due_days,
    maxOccurrences: patch.maxOccurrences !== undefined ? patch.maxOccurrences : row.max_occurrences,
    intervalCount: patch.intervalCount !== undefined ? patch.intervalCount : row.interval_count,
    monthlyRule: patch.monthlyRule !== undefined ? patch.monthlyRule : row.monthly_rule,
  });
  if (!cadence.ok) return cadence.result;
  if (patch.billingTiming !== undefined && !isOneOf(BILLING_TIMINGS, patch.billingTiming)) {
    return err('invalid_input', { field: 'billingTiming' });
  }
  const indexation = patchedIndexation(row, patch);
  if (!indexation.ok) return indexation.result;

  if (patch.contactId !== undefined) {
    if (typeof patch.contactId !== 'string' || !contactExists(ctx, patch.contactId)) {
      return err('needs_customer');
    }
  }
  let newLines: RecurringLineInput[] | undefined;
  if (patch.lines !== undefined) {
    // D234 W0 (US-A12.5): the same chokepoint as create.
    const checked = checkedLines(ctx, patch.lines, 'lines', false, lineScope, readTemplateLines(row.lines_json), true, row.currency);
    if (!checked.ok) return checked.result;
    newLines = checked.lines;
  }

  // v4.8 (rule 2): the stored item lines a currency change re-priced, named on the answer (units on only).
  const redecided: ItemPriceRedecided[] = [];
  // D234 W2 (US-A12.21): an introductory price. The given lines bill now, and the stored lines (the full price)
  // come back as the one pending change after `periods` periods.
  let pending: PendingChange | null | undefined;
  if (input.introductory !== undefined) {
    if (patch.lines !== undefined) return err('invalid_input', { field: 'introductory', reason: 'lines_twice' });
    const periods = input.introductory?.periods;
    if (!Number.isInteger(periods) || (periods as number) < 1 || (periods as number) > 120) {
      return err('invalid_input', { field: 'introductory.periods' });
    }
    if (pendingChangeOf(row) !== null) return err('invalid_state', { field: 'introductory', reason: 'pending_change_exists' });
    const checked = checkedLines(ctx, input.introductory?.lines, 'introductory.lines', false, lineScope, readTemplateLines(row.lines_json), true, row.currency);
    if (!checked.ok) return checked.result;
    const from = occurrenceFrom(row, row.next_run_date, periods as number);
    if (from === undefined) return err('invalid_input', { field: 'introductory.periods' });
    // D00 G1 v4.1 (E7): the full-price lines come back as engine copies of the stored template lines; v4.6 (ruling 3)
    // under a currency change they are a decided line set of this call like the others (`fullPriceLines`).
    const fullPrice = fullPriceLines(ctx, row, lineScope);
    if (!fullPrice.ok) return fullPrice.result;
    redecided.push(...fullPrice.redecided);
    newLines = checked.lines;
    pending = { effectiveFrom: from, lines: fullPrice.lines };
  }
  if (input.cancelPendingChange === true) {
    if (pending !== undefined) return err('invalid_input', { field: 'cancelPendingChange' });
    pending = null;
  }

  // D234 W2 (US-A12.22): confirming the waiting index adjustment writes the pending change from the next period
  // and moves the clause on by one year. Nothing applies unconfirmed.
  let indexJson: string | null | undefined = indexation.value === undefined ? undefined : indexation.value === null ? null : JSON.stringify(indexation.value);
  let proposalJson: string | null | undefined;
  if (input.confirmIndex !== undefined) {
    const clause = indexationOf(row);
    const proposal = readJson<{ indexDate: string; kind: string }>(row.index_proposal);
    if (clause === null || proposal === null) return err('invalid_state', { field: 'confirmIndex', reason: 'no_index_due' });
    if (pendingChangeOf(row) !== null || pending !== undefined) return err('invalid_state', { field: 'confirmIndex', reason: 'pending_change_exists' });
    // v4.6 (ruling 3's census): the index restates each stored price in the Serie's stored currency; in the same call
    // as a currency change that figure would be read as the new currency (v4.1 m5), so the two go in separate calls.
    // v4.8: with units on (`redecide`); units off the call is today's (D278).
    if (serieCurrency(ctx, row, lineScope).kind === 'redecide') {
      return err('currency_mismatch', {
        field: 'confirmIndex',
        currency: lineScope.currency ?? baseCurrencyOf(ctx),
        storedCurrency: row.currency ?? baseCurrencyOf(ctx),
        reason: 'the index restates the prices in the Serie\'s stored currency: change the currency with its lines first, then confirm the index',
      });
    }
    let num = 10000 + (clause.percentBp ?? 0);
    let den = 10000;
    if (clause.kind === 'lik') {
      const from = input.confirmIndex?.likFrom;
      const to = input.confirmIndex?.likTo;
      if (typeof from !== 'number' || !Number.isFinite(from) || from <= 0) return err('invalid_input', { field: 'confirmIndex.likFrom' });
      if (typeof to !== 'number' || !Number.isFinite(to) || to <= 0) return err('invalid_input', { field: 'confirmIndex.likTo' });
      // Index points to one decimal (the LIK publishes them so), as exact integers.
      num = Math.round(to * 10);
      den = Math.round(from * 10);
    }
    // Up only, unless the clause works both ways.
    if (num < den && clause.bothWays !== true) num = den;
    const today = bookDay(ctx);
    const base = row.next_run_date > today ? row.next_run_date : firstOccurrenceOnOrAfter(row.anchor_date, row.interval as RecurringInterval, row.custom_days, today, shapeOf(row));
    if (base === undefined) return err('invalid_input', { field: 'confirmIndex' });
    if (num !== den) {
      // D00 G1 v4.1 (E7): the index restates each stored line's price on its own stamp (an engine copy).
      const lines = copiedTemplateLines(ctx, readTemplateLines(row.lines_json), row.currency, (l) => indexedPrice(l.unitPriceMinor, num, den)).map((l) => ({ ...l, pricePinned: true }));
      pending = { effectiveFrom: base, lines };
    }
    indexJson = JSON.stringify({ ...clause, indexDate: addMonths(clause.indexDate, 12) } satisfies Indexation);
    proposalJson = null;
  }

  // A cadence change restarts the series from the new anchor at the next occurrence on or after
  // TODAY (the injected clock, never the caller's word). Settled periods stay settled: the run log
  // and the memos remember them whatever the cursor does. A cadence sent as it stands is no change: the Studio sends the
  // whole form, and a corrected note would otherwise jump over every period that is due and not drafted yet.
  const cadenceChanged =
    cadence.cadence.interval !== row.interval ||
    cadence.cadence.customDays !== (row.custom_days ?? null) ||
    cadence.cadence.anchorDate !== row.anchor_date ||
    cadence.cadence.intervalCount !== (row.interval_count ?? null) ||
    cadence.cadence.monthlyRule !== (row.monthly_rule ?? null);
  let nextRunDate = row.next_run_date;
  if (cadenceChanged) {
    const today = bookDay(ctx);
    const next = firstOccurrenceOnOrAfter(
      cadence.cadence.anchorDate,
      cadence.cadence.interval,
      cadence.cadence.customDays,
      today,
      { count: cadence.cadence.intervalCount, rule: cadence.cadence.monthlyRule },
    );
    // The bounded walk came back empty (R9's shape: a custom cadence anchored centuries back). The
    // anchor is what is unreachable, so the refusal names it, and nothing has been written.
    if (next === undefined) return err('invalid_input', { field: 'anchorDate' });
    nextRunDate = next;
  }

  const write = (): Result => {
    // v4.7: a currency change re-decides every stored line set the call does not send, on the row read in this
    // transaction (never at the tick); one line nothing can price refuses the whole change.
    const current = readSchedule(ctx, input.scheduleId) as ScheduleRow;
    settleOneOffs(ctx, current);
    const repriced = currencyLineSets(ctx, current, lineScope, {
      lines: newLines !== undefined,
      pending: pending !== undefined,
    });
    if (!repriced.ok) throw new RecurringUpdateAbort(repriced.result);
    redecided.push(...repriced.redecided);
    if (repriced.lines !== undefined) newLines = repriced.lines;
    if (repriced.pending !== undefined) pending = repriced.pending;
    // D234 W2 (US-A12.10): the one-off lines, judged and stored on that same row.
    const oneOffs = savedOneOffs(ctx, current, input, lineScope);
    if (!oneOffs.ok) throw new RecurringUpdateAbort(oneOffs.result);
    redecided.push(...oneOffs.redecided);
    writeSavedOneOffs(ctx, current, oneOffs);
    // US-A12.40: days and rule are one pair, so both come from the row read in this transaction.
    const pair = judgeTermsRule('dueDaysRule', { days: patch.dueDays, rule: patch.dueDaysRule }, { days: current.due_days });
    if ('refusal' in pair) throw new RecurringUpdateAbort(pair.refusal);
    const said = unlessSwitchedSince(ctx, input, current);
    const autoIssue = said.patch.autoIssue !== undefined ? said.patch.autoIssue === true : current.auto_issue === 1;
    const send = judgeSend(ctx, patch.autoSend, autoIssue, current);
    if (!send.ok) throw new RecurringUpdateAbort(send.result);
    if (patch.contactId !== undefined) customerLeavesRecord(ctx, 'recurring_schedule', input.scheduleId, patch.contactId);
    ctx.store.db
      .prepare(
        `UPDATE recurring_schedule
            SET name = ?, contact_id = ?, currency = ?, notes = ?, due_days = ?,
                interval = ?, custom_days = ?, anchor_date = ?, next_run_date = ?, end_date = ?,
                max_occurrences = ?, auto_issue = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name : row.name,
        patch.contactId !== undefined ? patch.contactId : row.contact_id,
        patch.currency !== undefined ? patch.currency : row.currency,
        patch.notes !== undefined ? patch.notes : row.notes,
        patch.dueDays !== undefined ? cadence.cadence.dueDays : current.due_days,
        cadence.cadence.interval,
        cadence.cadence.customDays,
        cadence.cadence.anchorDate,
        nextRunDate,
        cadence.cadence.endDate,
        cadence.cadence.maxOccurrences,
        autoIssue ? 1 : 0,
        ctx.clock.now(),
        ctx.workspaceId,
        input.scheduleId,
      );
    // US-A12.15: the reference is the customer's own, so another customer's invoices never carry it, now or from a planned day.
    const otherCustomer = patch.contactId !== undefined && !sameParty(ctx, patch.contactId, current.contact_id);
    if (reference.value !== undefined || otherCustomer) writeReference(ctx, input.scheduleId, reference.value ?? null);
    if (pair.write !== undefined) writeDueRule(ctx, input.scheduleId, pair.write);
    const planned = pending !== undefined ? pending : pendingChangeOf(current);
    if (planned !== null) {
      const left = withoutPlannedSwitch(planned, said.patch, current.auto_issue === 1);
      if (otherCustomer) delete left.customerReference;
      if (Object.keys(left).length < Object.keys(planned).length) pending = Object.keys(left).length > 1 ? left : null;
    }
    // D234 W2: the additive columns, each written only when the call names it.
    ctx.store.db
      .prepare(
        `UPDATE recurring_schedule
            SET billing_timing = ?, interval_count = ?, monthly_rule = ?,
                indexation = ?, index_proposal = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        patch.billingTiming !== undefined ? patch.billingTiming : row.billing_timing ?? null,
        cadence.cadence.intervalCount,
        cadence.cadence.monthlyRule,
        indexJson !== undefined ? indexJson : row.indexation ?? null,
        proposalJson !== undefined ? proposalJson : indexJson === null ? null : row.index_proposal ?? null,
        ctx.workspaceId,
        input.scheduleId,
      );
    // D00 G1 v4.2 (m-b): the template fields the call changes, through the one template writer; an unchanged string
    // is never rewritten.
    writeTemplateLines(ctx, input.scheduleId, {
      ...(newLines !== undefined ? { lines: newLines } : {}),
      ...(pending !== undefined ? { pending } : {}),
    });
    writeSend(ctx, input.scheduleId, send.write);
    writeContract(ctx, input.scheduleId, contract.value);
    writePrebill(ctx, input.scheduleId, prebill.value);
    noteSeriesChange(ctx, row, said);
    if (goesOnLonger(row, readSchedule(ctx, input.scheduleId) as ScheduleRow)) runsAgain(ctx, readSchedule(ctx, input.scheduleId) as ScheduleRow);
    // D234 W4 (US-A12.23): who changed the Serie and when, the kind of change named by the action.
    recordHistory(
      ctx,
      input.scheduleId,
      input.confirmIndex !== undefined ? 'recurring_index_confirmed' : input.introductory !== undefined ? 'recurring_change_planned' : 'recurring_schedule_updated',
    );
    // v4.8 (rule 2): every stored item line a currency change re-priced is named (units on only; none otherwise).
    return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, input.scheduleId) as ScheduleRow), ...(redecided.length > 0 ? { itemPriceRedecided: redecided } : {}), ...oneOffs.said });
  };
  return orRefused(() => act(write));
}

/** What of a Serie decides no invoice: who, when and in which words, and how long the contract runs. */
const DECIDES_NO_INVOICE: ReadonlySet<string> = new Set(['name', 'notes', 'due_days', 'due_days_rule', 'updated_at', 'content_by', 'notice_days', 'minimum_term_end', 'renewal_months']);
function billsOtherwise(before: ScheduleRow, after: ScheduleRow): boolean {
  const was = before as unknown as Record<string, unknown>;
  return Object.entries(after).some(([column, value]) => !DECIDES_NO_INVOICE.has(column) && value !== was[column]);
}

/** Whether a save lets a Serie issue where it would have stopped: an end later or gone, more invoices, a planned stop later or gone. */
function goesOnLonger(before: ScheduleRow, after: ScheduleRow): boolean {
  const later = (was: string | number | null | undefined, now: string | number | null | undefined): boolean => was != null && (now == null || now > was);
  const stops = (r: ScheduleRow): string | null => {
    const planned = pendingChangeOf(r);
    return planned?.autoIssue === false ? planned.effectiveFrom : null;
  };
  return later(before.end_date, after.end_date) || later(before.max_occurrences, after.max_occurrences) || later(stops(before), stops(after));
}

/** Whoever turns the issuing off today does not find it on again on the day of a planned change, and the other way round. */
function withoutPlannedSwitch(planned: PendingChange, patch: UpdateRecurringSchedulePatch, issues: boolean): PendingChange {
  const { autoIssue, ...rest } = planned;
  const takenBack = patch.autoIssue === false ? true : patch.autoIssue === true && !issues ? false : undefined;
  return autoIssue === undefined || autoIssue !== takenBack ? { ...planned } : rest;
}

/** Who wrote the Serie's content from here on, and that somebody let it issue by itself again (G04 item 18). */
function noteSeriesChange(ctx: WorkspaceContext, row: ScheduleRow, input: UpdateRecurringScheduleInput): void {
  const { id } = row;
  const autoIssue = (input.patch as { autoIssue?: unknown } | undefined)?.autoIssue;
  stampContentChange(ctx, 'recurring_schedule', id);
  // A name or a payment term is the agent's to change; what the dial governs needs somebody's yes.
  if (dialCapabilityForCall('update_recurring_schedule', { ...input }) !== undefined) {
    if (billsOtherwise(row, readSchedule(ctx, id) as ScheduleRow)) noteAlone(ctx, row);
    noteYes(ctx, row, autoIssue === true);
  }
  // The form sends the switch with every save, so an `off` that was off says nothing.
  if (autoIssue === true) settleRestoredPower(ctx, 'series', id, () => 'on');
}

/** v4.7: a refusal found inside the update's transaction, thrown so the transaction rolls back and returned. */
class RecurringUpdateAbort {
  constructor(public readonly result: Result) {}
}

/** Runs a save and answers the refusal its transaction was rolled back with. */
function orRefused(save: () => Result): Result {
  try {
    return save();
  } catch (e) {
    if (e instanceof RecurringUpdateAbort) return e.result;
    throw e;
  }
}

// --- The lifecycle verbs (absolute state; automatable per D66) ---------------------------------

/**
 * D234 W4 (US-A12.23): one row of a Serie's history in the audit chain (A03): who, when, and the kind of change in
 * the action. The chain row carries no field values (its canonical content is fixed), so the "what" is the act.
 */
export const RECURRING_HISTORY_ACTIONS = [
  'recurring_schedule_created',
  'recurring_schedule_updated',
  'recurring_change_planned',
  'recurring_index_confirmed',
  'recurring_schedule_paused',
  'recurring_schedule_resumed',
  'recurring_schedule_ended',
] as const;
function recordHistory(ctx: WorkspaceContext, scheduleId: string, action: (typeof RECURRING_HISTORY_ACTIONS)[number]): void {
  ctx.audit.record({ entityKind: 'recurring_schedule', entityId: scheduleId, action, actor: ctx.actor, at: ctx.clock.now() });
}

/**
 * D234 W4 (US-A12.23): a record's history, oldest first, read from the audit chain (§H-TENANT). Shared by the
 * Serie and the Mandat (`entityKind` `recurring_schedule` or `retainer`).
 */
export function recordHistoryOf(ctx: WorkspaceContext, entityKind: 'recurring_schedule' | 'retainer', entityId: string): { action: string; actor: string | null; at: string }[] {
  return ctx.store.db
    .prepare('SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = ? AND entity_id = ? ORDER BY rowid ASC')
    .all(ctx.workspaceId, entityKind, entityId) as { action: string; actor: string | null; at: string }[];
}

function setStatus(ctx: WorkspaceContext, scheduleId: string, status: 'active' | 'paused' | 'ended'): Result {
  const row = readSchedule(ctx, scheduleId);
  if (row === undefined) return err('not_found', { scheduleId });
  // `ended` is terminal: pause and resume refuse; a replayed end settles to the same answer.
  if (row.status === 'ended' && status !== 'ended') return err('schedule_ended', { scheduleId });
  if (row.status !== status) {
    ctx.store.tx(() => {
      settleOneOffs(ctx, row);
      moveStatus(ctx, { family: 'recurring_schedule', id: scheduleId, from: row.status, to: status, set: { updated_at: ctx.clock.now() } });
      recordHistory(ctx, scheduleId, status === 'paused' ? 'recurring_schedule_paused' : status === 'ended' ? 'recurring_schedule_ended' : 'recurring_schedule_resumed');
    });
  }
  return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, scheduleId) as ScheduleRow) });
}

export function pauseRecurringSchedule(ctx: WorkspaceContext, input: { scheduleId: string; resumeOn?: string | null }): Result {
  // D234 W2 (US-A12.18): pause until a date. The tick resumes it on that day, with the workspace's choice.
  if (input.resumeOn !== undefined && input.resumeOn !== null) {
    if (!isIsoDate(input.resumeOn)) return err('invalid_input', { field: 'resumeOn' });
    if (input.resumeOn <= bookDay(ctx)) return err('invalid_input', { field: 'resumeOn', reason: 'not_in_future' });
  }
  const res = setStatus(ctx, input.scheduleId, 'paused');
  if (!res.ok || input.resumeOn === undefined) return res;
  ctx.store.db
    .prepare('UPDATE recurring_schedule SET resume_on = ? WHERE workspace_id = ? AND id = ?')
    .run(input.resumeOn, ctx.workspaceId, input.scheduleId);
  // The day it runs again on is as good as letting it run.
  if (input.resumeOn !== null) {
    stampContentChange(ctx, 'recurring_schedule', input.scheduleId);
    const row = readSchedule(ctx, input.scheduleId) as ScheduleRow;
    noteAlone(ctx, row);
    noteYes(ctx, row, true);
    runsAgain(ctx, row);
  }
  return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, input.scheduleId) as ScheduleRow) });
}

/** US-A12.18: the periods that fell due on or before `day` from the cursor (the resume dialog's count). */
function missedPeriods(row: ScheduleRow, day: string): string[] {
  const out: string[] = [];
  let period: string | undefined = row.next_run_date;
  while (period !== undefined && out.length < 240) {
    if (row.end_date !== null && period > row.end_date) break;
    const due = dueDayOf(row, period);
    if (due === undefined || due > day) break;
    out.push(period);
    period = periodEndExclusive(row, period);
  }
  return out;
}

/**
 * Resume one paused Serie. US-A12.18: with `skip` the periods due on or before today are marked for the tick to
 * settle as `skipped`; with `bill` (today's behaviour, D66) the tick bills them, at most 24 per tick.
 */
function applyResume(ctx: WorkspaceContext, row: ScheduleRow, missed: ResumeMissed, reason: string | null, today: string = bookDay(ctx)): void {
  moveStatus(ctx, {
    family: 'recurring_schedule',
    id: row.id,
    from: row.status,
    to: 'active',
    set: {
      resume_on: null,
      skip_through: missed === 'skip' ? JSON.stringify({ through: today, reason: reason ?? 'resume_skip' }) : null,
      updated_at: ctx.clock.now(),
    },
  });
}

export function resumeRecurringSchedule(
  ctx: WorkspaceContext,
  input: { scheduleId: string; missed?: string; reason?: string },
): Result {
  // Resuming restores exactly what a person configured: it cannot retarget the template or flip
  // autoIssue, which is why D66 keeps it automatable. Periods missed while paused are generated by
  // the next tick (each separately idempotent, bounded per tick), and D66 states that accepted cost.
  // D234 W2 (US-A12.18): unless the call (or `recurring.resume_missed`) says `skip`.
  if (input.missed !== undefined && !isOneOf(RESUME_MISSED_VALUES, input.missed)) return err('invalid_input', { field: 'missed' });
  const setting = getSetting<string>(ctx, 'recurring.resume_missed');
  const missed: ResumeMissed = input.missed !== undefined ? (input.missed as ResumeMissed) : setting === 'skip' ? 'skip' : 'bill';
  const differs = input.missed !== undefined && setting !== 'ask' && input.missed !== setting;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (differs && (reason.length === 0 || reason.length > 500)) return err('invalid_input', { field: 'reason', reason: 'differs_from_setting', setting });
  const row = readSchedule(ctx, input.scheduleId);
  if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
  if (row.status === 'ended') return err('schedule_ended', { scheduleId: input.scheduleId });
  const wasPaused = row.status === 'paused';
  // One day for the count the dialog shows and the `skip_through` the tick settles by (D254 book's day).
  const today = bookDay(ctx);
  const periods = wasPaused ? missedPeriods(row, today) : [];
  if (wasPaused) {
    ctx.store.tx(() => {
      settleOneOffs(ctx, row);
      applyResume(ctx, row, missed, reason.length > 0 ? reason : null, today);
      stampContentChange(ctx, 'recurring_schedule', row.id);
      recordHistory(ctx, row.id, 'recurring_schedule_resumed');
      noteAlone(ctx, row);
      noteYes(ctx, row, true);
      runsAgain(ctx, row);
      if (differs) {
        ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_resume_missed_override', actor: ctx.actor, at: ctx.clock.now() });
      }
    });
  }
  return ok({
    schedule: mapSchedule(ctx, readSchedule(ctx, input.scheduleId) as ScheduleRow),
    missed: { choice: wasPaused ? missed : 'bill', count: periods.length, periods },
  });
}

/**
 * D234 W4 (US-A12.24): an end takes a `reason` (a seeded code or free text), required only under
 * `recurring.end_reason_required`. An end before the running term is over is NEVER refused (OR Art. 404): it asks
 * `needs_confirmation` naming the term, and `confirm: true` ends it. A Serie without a term ends as before.
 */
export function endRecurringSchedule(ctx: WorkspaceContext, input: { scheduleId: string; reason?: unknown; confirm?: unknown }): Result {
  const reason = checkedEndReason(input.reason);
  if (!reason.ok) return err('invalid_input', { field: 'reason' });
  const row = readSchedule(ctx, input.scheduleId);
  if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
  if (row.status !== 'ended') {
    if (reason.value === null && getSetting<string>(ctx, 'recurring.end_reason_required') === 'on') {
      return err('invalid_input', { field: 'reason', reason: 'end_reason_required' });
    }
    const today = bookDay(ctx);
    const view = contractView(contractOf(row), today);
    if (view.termEnd !== null && today < view.termEnd && input.confirm !== true) {
      return err('needs_confirmation', { reason: 'before_minimum_term', termEnd: view.termEnd, lastNoticeDay: view.lastNoticeDay });
    }
  }
  return ctx.store.tx(() => {
    const res = setStatus(ctx, input.scheduleId, 'ended');
    if (res.ok && row.status !== 'ended' && reason.value !== null) {
      ctx.store.db.prepare('UPDATE recurring_schedule SET end_reason = ? WHERE workspace_id = ? AND id = ?').run(reason.value, ctx.workspaceId, input.scheduleId);
      return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, input.scheduleId) as ScheduleRow) });
    }
    return res;
  });
}

/**
 * D234 W2 (US-A12.19): skip ONE period with a reason. The request is stored on the Serie and the TICK settles the
 * period as `skipped` when it reaches it (the one place every period settles); nothing is drafted for it, the
 * counter and the end rules count it as settled, and no invoice number is spent (drafts are unnumbered).
 */
export function skipRecurringPeriod(
  ctx: WorkspaceContext,
  input: { scheduleId: string; period?: unknown; reason?: unknown; idempotencyKey?: string },
): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const run = (): Result => {
    const row = readSchedule(ctx, input.scheduleId);
    if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
    if (row.status === 'ended') return err('schedule_ended', { scheduleId: input.scheduleId });
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length === 0 || reason.length > 500) return err('invalid_input', { field: 'reason' });
    const period = input.period;
    if (!isIsoDate(period) || period < row.anchor_date || (row.end_date !== null && period > row.end_date)) {
      return err('invalid_input', { field: 'period' });
    }
    const onSeries = firstOccurrenceOnOrAfter(row.anchor_date, row.interval as RecurringInterval, row.custom_days, period, shapeOf(row));
    if (onSeries !== period) return err('invalid_input', { field: 'period', reason: 'not_an_occurrence' });
    if (settledRow(ctx, row.id, period) !== undefined) return err('invalid_state', { field: 'period', reason: 'period_settled' });
    if (period < row.next_run_date) return err('invalid_state', { field: 'period', reason: 'period_passed' });
    const requests = skipRequestsOf(row);
    if (requests.some((r) => r.period === period)) return err('invalid_state', { field: 'period', reason: 'skip_requested' });
    // A period with a waiting draft is skipped by cancelling that draft (A12 §4b), never by a second row. The same goes for a
    // period the draft bills ahead (US-A12.38), and one billed ahead on an invoice that went out is billed.
    const cover = coverOf(ctx, row, period);
    const status = typeof cover?.documentId === 'string' ? documentStatus(ctx, cover.documentId) : null;
    if (status === 'draft') return err('invalid_state', { field: 'period', reason: 'draft_waiting', documentId: cover?.documentId, wayOut: 'cancel_document' });
    if (status !== null && cover?.head !== period) return err('invalid_state', { field: 'period', reason: 'period_settled', documentId: cover?.documentId });
    settleOneOffs(ctx, row);
    const next = [...requests, { period, reason, by: ctx.actor, at: ctx.clock.now() }].sort((a, b) => (a.period < b.period ? -1 : 1));
    ctx.store.db
      .prepare('UPDATE recurring_schedule SET skip_requests = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(JSON.stringify(next), ctx.clock.now(), ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_period_skipped', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ schedule: mapSchedule(ctx, readSchedule(ctx, row.id) as ScheduleRow), skip: { period, reason } });
  };
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'skip_recurring_period', run);
}

/** The settled run row of one period, if any (the partial UNIQUE index allows one). */
function settledRow(ctx: WorkspaceContext, scheduleId: string, period: string): { outcome: string } | undefined {
  return ctx.store.db
    .prepare(
      `SELECT outcome FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND period_key = ?
          AND outcome IN ('drafted', 'issued', 'discarded', 'skipped') LIMIT 1`,
    )
    .get(ctx.workspaceId, scheduleId, period) as { outcome: string } | undefined;
}

// --- Reads -------------------------------------------------------------------------------------

/** The correlated last-run pair (C5): per schedule AND per workspace, so nothing bleeds (R7). */
const LAST_RUN_SELECT = `
  (SELECT r.outcome FROM recurring_run_log r
    WHERE r.workspace_id = s.workspace_id AND r.schedule_id = s.id
    ORDER BY r.ran_at DESC, r.rowid DESC LIMIT 1) AS last_outcome,
  (SELECT r.error FROM recurring_run_log r
    WHERE r.workspace_id = s.workspace_id AND r.schedule_id = s.id
    ORDER BY r.ran_at DESC, r.rowid DESC LIMIT 1) AS last_error,
  (SELECT c.name FROM contact c
    WHERE c.workspace_id = s.workspace_id AND c.id = s.contact_id) AS contact_name`;

export function listRecurringSchedules(
  ctx: WorkspaceContext,
  filter: {
    status?: string;
    contactId?: string;
    savedViewId?: string;
    /** D234 W3 (US-A12.33): the cadence, a next run before a day, the last run's outcome, an end before a day. */
    interval?: string;
    nextRunBefore?: string;
    lastOutcome?: string;
    endsBefore?: string;
  } = {},
): Result {
  const viewed = applySavedView(ctx, 'recurring_schedule', filter);
  if (!viewed.ok) return viewed;
  filter = viewed.filter as typeof filter;
  if (filter.interval !== undefined && !isRecurringInterval(filter.interval)) return err('invalid_input', { field: 'interval' });
  if (filter.lastOutcome !== undefined && !isOneOf(RUN_OUTCOMES, filter.lastOutcome)) return err('invalid_input', { field: 'lastOutcome' });
  for (const field of ['nextRunBefore', 'endsBefore'] as const) {
    if (filter[field] !== undefined && !isIsoDate(filter[field])) return err('invalid_input', { field });
  }
  const clauses = ['s.workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (filter.interval !== undefined) {
    clauses.push('s.interval = ?');
    params.push(filter.interval);
  }
  if (filter.nextRunBefore !== undefined) {
    clauses.push("s.status <> 'ended' AND s.next_run_date < ?");
    params.push(filter.nextRunBefore);
  }
  if (filter.endsBefore !== undefined) {
    clauses.push('s.end_date IS NOT NULL AND s.end_date < ?');
    params.push(filter.endsBefore);
  }
  if (filter.status !== undefined) {
    clauses.push('s.status = ?');
    params.push(filter.status);
  }
  if (filter.contactId !== undefined) {
    clauses.push('s.contact_id = ?');
    params.push(filter.contactId);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT s.*, ${LAST_RUN_SELECT} FROM recurring_schedule s
        WHERE ${clauses.join(' AND ')} ORDER BY s.created_at DESC, s.rowid DESC`,
    )
    .all(...params) as ScheduleRow[];
  const kept = filter.lastOutcome === undefined ? rows : rows.filter((r) => r.last_outcome === filter.lastOutcome);
  return ok({ schedules: kept.map((row) => mapSchedule(ctx, row)), mailConnected: ctx.emailRelay !== undefined });
}

export function getRecurringSchedule(ctx: WorkspaceContext, input: { scheduleId: string }): Result {
  const row = ctx.store.db
    .prepare(
      `SELECT s.*, ${LAST_RUN_SELECT} FROM recurring_schedule s WHERE s.workspace_id = ? AND s.id = ?`,
    )
    .get(ctx.workspaceId, input.scheduleId) as ScheduleRow | undefined;
  if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
  // The run log IS the provenance: A10's table carries no recurring column, and the generated
  // documents are found from here, never the other way round. The document join is LEFT and
  // tenant-scoped: a cancelled draft's period survives with a null pointer (C3).
  const runs = ctx.store.db
    .prepare(
      `SELECT r.id, r.period_key, r.document_id, r.outcome, r.error, r.ran_at,
              d.number AS document_number, d.status AS document_status
         FROM recurring_run_log r
         LEFT JOIN document d ON d.id = r.document_id AND d.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.schedule_id = ?
        ORDER BY r.ran_at DESC, r.rowid DESC`,
    )
    .all(ctx.workspaceId, input.scheduleId) as {
    id: string;
    period_key: string;
    document_id: string | null;
    outcome: string;
    error: string | null;
    ran_at: string;
    document_number: string | null;
    document_status: string | null;
  }[];
  const sends = sendsOf(ctx, row.id);
  return ok({
    schedule: mapSchedule(ctx, row),
    // D234 W3 (US-A12.27): the next twelve runs, through the tick's own decisions (no write).
    upcoming: upcomingRuns(ctx, row, 12),
    // D234 W4 (US-A12.23): who changed the Serie, what kind of change, and when (the tick's own acts included).
    history: recordHistoryOf(ctx, 'recurring_schedule', row.id),
    // D234 W4 (US-A12.24): the term running today and the last day to give notice (null without a term).
    contract: contractView(contractOf(row), bookDay(ctx)),
    runs: runs.map((r) => ({
      id: r.id,
      periodKey: r.period_key,
      documentId: r.document_id,
      outcome: r.outcome,
      error: r.error,
      ranAt: r.ran_at,
      documentNumber: r.document_number,
      documentStatus: r.document_status,
      // US-A12.29: what became of its mail, on the runs of a Serie that sends by itself.
      ...(r.document_id !== null && sends.has(r.document_id) ? { mail: sends.get(r.document_id) } : {}),
    })),
  });
}

// --- D234 W3 (US-A12.16): duplicate and delete --------------------------------------------------

/** The first day of the month after `today` (ISO), the anchor of a fresh copy. */
function nextFirstOfMonthIso(today: string): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

/**
 * `duplicate_recurring_schedule` (US-A12.16): a NEW active Serie with the source's name, positions, cadence and
 * terms, for the contact named (else the source's), through `createRecurringSchedule` itself (the VAT chokepoint,
 * the currency rule and the key). It starts fresh: counter 0, no end date or count, anchored on `anchorDate` (else
 * the first of next month). Auto-issue is always OFF on the copy: D78's confirm must be given again.
 */
export function duplicateRecurringSchedule(
  ctx: WorkspaceContext,
  input: { scheduleId?: unknown; contactId?: unknown; anchorDate?: unknown; name?: unknown; idempotencyKey?: unknown },
): Result {
  if (typeof input.scheduleId !== 'string') return err('invalid_input', { field: 'scheduleId' });
  const source = readSchedule(ctx, input.scheduleId);
  if (source === undefined) return err('not_found', { scheduleId: input.scheduleId });
  if (input.anchorDate !== undefined && !isIsoDate(input.anchorDate)) return err('invalid_input', { field: 'anchorDate' });
  const anchorDate = typeof input.anchorDate === 'string' ? input.anchorDate : nextFirstOfMonthIso(bookDay(ctx));
  const created = createRecurringSchedule(ctx, {
    ...(typeof input.name === 'string' ? { name: input.name } : source.name !== null ? { name: source.name } : {}),
    contactId: typeof input.contactId === 'string' ? input.contactId : source.contact_id,
    // D00 G1 v4.4 (E1): the copy's lines are the stored template lines through the engine copy, decided (kept) on their
    // own stamps, so a box line stays a box line and a label stays a label (L1); without the source's line ids, which
    // name no line of the new Serie. As a caller payload they met `line_id_unknown`, and a label met A7 (a box).
    lines: withoutTemplateIds(copiedTemplateLines(ctx, readTemplateLines(source.lines_json).map(({ pricePinned: _pin, ...l }) => l), source.currency)),
    ...(source.currency !== null ? { currency: source.currency } : {}),
    ...(source.notes !== null ? { notes: source.notes } : {}),
    // The reference is the source customer's own: a copy for somebody else starts without one.
    ...(source.customer_reference != null && (typeof input.contactId !== 'string' || sameParty(ctx, input.contactId, source.contact_id)) ? { customerReference: source.customer_reference } : {}),
    ...(source.due_days !== null ? { dueDays: source.due_days, ...termsRuleAnswer('dueDaysRule', source.due_days_rule) } : {}),
    interval: source.interval,
    ...(source.custom_days !== null ? { customDays: source.custom_days } : {}),
    anchorDate,
    autoIssue: false,
    billingTiming: billingTimingOf(source),
    ...(source.interval_count !== null && source.interval_count !== undefined ? { intervalCount: source.interval_count } : {}),
    ...(source.monthly_rule !== null && source.monthly_rule !== undefined ? { monthlyRule: source.monthly_rule } : {}),
    idempotencyKey: input.idempotencyKey as string,
  }, source.due_days);
  if (!created.ok) return created;
  // The copy says what the source says: who wrote that wrote the copy too (G04 item 18).
  const copyId = (created as unknown as { schedule: { id: string } }).schedule.id;
  ctx.store.db
    .prepare('UPDATE recurring_schedule SET content_by = (SELECT content_by FROM recurring_schedule WHERE workspace_id = ? AND id = ?) WHERE workspace_id = ? AND id = ? AND content_by = ?')
    .run(ctx.workspaceId, source.id, ctx.workspaceId, copyId, 'person');
  return ok({ ...(created as unknown as Record<string, unknown>), duplicatedFrom: source.id });
}

/**
 * `delete_recurring_schedule` (US-A12.16): removes a Serie that NEVER ran (no run row), so a mistake leaves no trace.
 * A Serie with a run row refuses `invalid_state` pointing to `end_recurring_schedule`: its run log and documents stay.
 * Audited (`recurring_schedule_deleted`), §H-TENANT on every statement.
 */
export function deleteRecurringSchedule(ctx: WorkspaceContext, input: { scheduleId?: unknown; idempotencyKey?: unknown }): Result {
  if (typeof input.scheduleId !== 'string') return err('invalid_input', { field: 'scheduleId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  // A replay under the same key answers what the first call made true (the delete), never not_found.
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'delete_recurring_schedule');
  if (replayed !== undefined) return replayed;
  const row = readSchedule(ctx, input.scheduleId);
  if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
  // A run that stopped after its draft left the periods of the draft and no run row: the Serie has run all the same.
  const ran = ctx.store.db
    .prepare('SELECT 1 AS one FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? UNION ALL SELECT 1 FROM recurring_draft_period WHERE workspace_id = ? AND schedule_id = ? LIMIT 1')
    .get(ctx.workspaceId, row.id, ctx.workspaceId, row.id);
  if (ran !== undefined) return err('invalid_state', { scheduleId: row.id, reason: 'has_runs', wayOut: 'end_recurring_schedule' });
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delete_recurring_schedule', () => {
    customerLeavesRecord(ctx, 'recurring_schedule', row.id);
    ctx.store.db.prepare('DELETE FROM recurring_schedule WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_schedule_deleted', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ deleted: true, scheduleId: row.id });
  });
}

// --- D234 W3 (US-A12.27): the preview and the next runs -----------------------------------------

/** One coming run: what the tick would decide for the period, with its net amount when it bills. */
export interface UpcomingRun {
  periodKey: string;
  /** The day the tick may bill it (its first day in advance, the next period's first day in arrears). */
  dueOn: string;
  outcome: 'due' | 'skipped' | 'refused' | 'paused_unpaid' | 'discarded' | 'issued';
  amountMinor?: number;
  /** US-A12.10: the period's draft was made already and waits: the amount is the draft's own. */
  waiting?: boolean;
  /** The document a run made for the period already (it waits, or a person issued it). */
  documentId?: string;
  /** The period in the contact's language, as the line will name it (US-A12.6), or null under `off`. */
  periodText?: string | null;
  reason?: string;
  error?: string;
  /** The pending change (US-A12.21) applies from this run. */
  changeApplies?: boolean;
  /**
   * D234 W6 (US-A12.38): with `recurring.prebill` on, every period this one invoice covers (the run's own first),
   * decided by the tick's own `prebillAhead`; absent when the run bills one period.
   */
  prebilledPeriods?: string[];
}

/** A template line on its way to an invoice, with its Leistungsdatum and, when the Serie states it, the last day of its period. */
type BilledLine = RecurringLineInput & { supplyDate: string; supplyPeriodEnd?: string };

interface WalkedRun extends UpcomingRun {
  /** The terms and the name the run itself would use, a pending change applied. */
  dueDays?: number | null;
  dueDaysRule?: string | null;
  name?: string | null;
  reference?: string | null;
  lines?: BilledLine[];
  /** What refuses this run, as the preview says it. */
  refusal?: Result;
}

/**
 * Walk the next `count` periods of a Serie the way the tick decides them, on a COPY of the row and with no write
 * (`decidePeriod` in its dry-run mode): a pending change, a skip request, a resume skip, the unpaid pause and the
 * item price apply in the run they affect; a line without its VAT code in a registered book is the tick's refusal.
 */
function walkRuns(ctx: WorkspaceContext, schedule: ScheduleRow, count: number, today: string, until: string | null = null): WalkedRun[] {
  const row = { ...schedule };
  const out: WalkedRun[] = [];
  if (row.status === 'ended') return out;
  lookInMemory(ctx, row);
  const wordsMode = getSetting<string>(ctx, 'recurring.line_period_text');
  const lang = contactLangOf(ctx, row.contact_id);
  for (let guard = 0; out.length < count && guard < count * 4 + 8; guard += 1) {
    const period = row.next_run_date;
    const dueOn = dueDayOf(row, period);
    if (dueOn === undefined) break;
    if (until !== null && dueOn > until) break;
    if (row.end_date !== null && period > row.end_date) break;
    if (row.max_occurrences !== null && row.occurrences_done >= row.max_occurrences) break;
    const changeBefore = row.pending_change ?? null;
    const decision = decidePeriod(ctx, row, period, dueOn, true, today);
    if (decision.kind === 'again') break;
    const changeApplies = changeBefore !== null && row.pending_change === null ? { changeApplies: true } : {};
    if (decision.kind === 'converge') {
      advanceInMemory(row, period);
      if (row.status !== 'active' && row.status !== 'paused') break;
      continue;
    }
    if (decision.kind === 'pause_unpaid') {
      out.push({ periodKey: period, dueOn, outcome: 'paused_unpaid', error: 'unpaid', ...changeApplies });
      break;
    }
    if (decision.kind === 'skip') {
      out.push({ periodKey: period, dueOn, outcome: 'skipped', reason: decision.reason, ...changeApplies });
      advanceInMemory(row, period);
      if (row.status === 'ended') break;
      continue;
    }
    if (decision.kind === 'follow') {
      // It stands on a document made for an earlier period: no invoice comes for it. A draft is with a person already.
      if (decision.outcome !== 'drafted') out.push({ periodKey: period, dueOn, outcome: decision.outcome, ...(decision.documentId !== null ? { documentId: decision.documentId } : {}), ...changeApplies });
      advanceInMemory(row, period);
      if (row.status === 'ended') break;
      continue;
    }
    const words = wordsMode === 'off' ? null : periodWords(row, period, lang, wordsMode);
    if (decision.kind === 'made') {
      // The tick finds the period's document under its key and makes no other one; the one-off lines on it are not free.
      const covered = decision.ahead;
      out.push({
        periodKey: period,
        dueOn,
        outcome: decision.fate === 'waiting' ? 'due' : decision.fate,
        ...(decision.fate === 'waiting' ? { waiting: true, amountMinor: decision.amountMinor, periodText: words } : {}),
        ...(decision.fate !== 'discarded' ? { documentId: decision.documentId } : {}),
        dueDays: row.due_days,
        dueDaysRule: row.due_days_rule ?? null,
        name: row.name,
        ...changeApplies,
        ...(covered.length > 0 ? { prebilledPeriods: [period, ...covered] } : {}),
      });
      for (const key of [period, ...covered]) if ((row.status as string) !== 'ended') advanceInMemory(row, key);
      if ((row.status as string) === 'ended') break;
      continue;
    }
    const priced = itemPricedLines(ctx, row, withoutTemplateIds(readTemplateLines(row.lines_json)), {}, today);
    const lines: BilledLine[] = linesOfTheirDay(ctx, [
      ...priced.map((l) => ({ ...l, ...servicePeriod(ctx, row, period), description: withPeriod(l.description, words) ?? null, supplyDate: period })),
      ...billedOneOffs(freeOneOff(ctx, row).free).map((l) => ({ ...l, supplyDate: period })),
    ].map(({ pricePinned: _pin, fillFromItem: _fill, id: _id, ...l }) => l));
    // D234 W6 (US-A12.38): the periods this invoice bills ahead, as the tick decided them (a read): each
    // adds its template lines with its own period words and Leistungsdatum, and the walk steps past it.
    const ahead = decision.ahead;
    let refused = generatedVatRefusal(ctx, row, lines, period, period);
    for (const key of ahead) {
      const aheadWords = wordsMode === 'off' ? null : periodWords(row, key, lang, wordsMode);
      const next = linesOfTheirDay(ctx, priced.map(({ pricePinned: _pin, fillFromItem: _fill, ...l }) => ({ ...l, ...servicePeriod(ctx, row, key), description: withPeriod(l.description, aheadWords) ?? null, supplyDate: key })));
      refused ??= generatedVatRefusal(ctx, row, next, key, period);
      lines.push(...next);
    }
    refused ??= discountAbove(lines);
    if (refused !== null) {
      out.push({ periodKey: period, dueOn, outcome: 'refused', error: (refused as unknown as { error: string }).error, refusal: refused, periodText: words, ...changeApplies });
      // A period over a change of the MWST or of a rate is skipped, and its one-off lines ride the next invoice.
      if (!/^(vat_change_in_period|period_spans_rate_change)/.test((refused as unknown as { error: string }).error)) giveInMemory(ctx, row);
      advanceInMemory(row, period);
      if (row.status === 'ended') break;
      continue;
    }
    out.push({
      periodKey: period,
      dueOn,
      outcome: 'due',
      dueDays: row.due_days,
      dueDaysRule: row.due_days_rule ?? null,
      name: row.name,
      reference: row.customer_reference ?? null,
      amountMinor: netOf(lines),
      periodText: words,
      lines,
      ...changeApplies,
      ...(ahead.length > 0 ? { prebilledPeriods: [period, ...ahead] } : {}),
    });
    giveInMemory(ctx, row);
    advanceInMemory(row, period);
    for (const key of ahead) {
      if (row.status === 'ended') break;
      advanceInMemory(row, key);
    }
    if (row.status === 'ended') break;
  }
  return out;
}

function upcomingRuns(ctx: WorkspaceContext, row: ScheduleRow, count: number): UpcomingRun[] {
  return walkRuns(ctx, row, count, bookDay(ctx)).map(({ lines: _lines, refusal: _refusal, dueDays: _dueDays, dueDaysRule: _rule, name: _name, reference: _reference, ...r }) => r);
}

/** One coming invoice of a running Serie, as the cash plan counts it (A40). */
export interface ComingInvoice {
  scheduleId: string;
  contactId: string;
  currency: string | null;
  /** The Serie's name, else its customer's. */
  name: string | null;
  /** The period's first day: with the Serie, the run's name. */
  periodKey: string;
  /** The day the invoice is due to be made. */
  dueOn: string;
  dueDays: number | null;
  /** How `dueDays` are counted; null is plain days. */
  dueDaysRule: string | null;
  /** The due day a person wrote on the period's waiting draft: the issue keeps it. Else null, and `dueDays` counts. */
  dueDate: string | null;
  outcome: 'due' | 'refused' | 'paused_unpaid';
  /** Its draft is made and waits. */
  waiting?: true;
  /** Priced as the run prices them, or as the period's waiting draft says; each with its supply date; empty unless `due`. */
  lines: (RecurringLineInput & { supplyDate?: string })[];
}

/** Two rows of one merged customer are the same customer. */
function sameParty(ctx: WorkspaceContext, a: string, b: string): boolean {
  const party = (id: string): string => resolveContactRef(ctx, id)?.id ?? id;
  return party(a) === party(b);
}

/**
 * A period whose draft was made and waits (a locked month, a refused issue) is billed by that draft, as a person may have
 * changed it: its customer, its currency, its nets, its codes, and the due day only a person could have written on it.
 */
function waitingInvoice(ctx: WorkspaceContext, row: ScheduleRow, run: WalkedRun): Partial<ComingInvoice> {
  const documentId = run.documentId as string;
  const doc = ctx.store.db
    .prepare('SELECT contact_id, currency, supply_date, due_date, created_at FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as { contact_id: string; currency: string; supply_date: string | null; due_date: string | null; created_at: string };
  const lines = ctx.store.db
    .prepare('SELECT line_total_minor, tax_code, supply_date FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as { line_total_minor: number; tax_code: string | null; supply_date: string | null }[];
  return {
    contactId: doc.contact_id,
    currency: doc.currency,
    // No due day left on it: the issue takes its own terms, not the Serie's.
    ...(doc.due_date === null ? { dueDays: null } : {}),
    dueDate: doc.due_date !== null && doc.due_date !== stampedDueDate(ctx, row, run.periodKey, doc) ? doc.due_date : null,
    lines: lines.map((l) => ({
      quantityMilli: 1000,
      unitPriceMinor: l.line_total_minor,
      ...(l.tax_code !== null ? { taxCode: l.tax_code } : {}),
      supplyDate: l.supply_date ?? doc.supply_date ?? run.periodKey,
    })),
  };
}

/**
 * A40, the cash plan's one source for the Serien: every invoice the running Serien make up to and including `until`,
 * decided by the run's own walk. The plan never reads the cadence, a planned change, a skip or the billing timing
 * itself: it once did, and counted «every 6 months» as every month. A pure read, §H-TENANT.
 * `yearly` asks only the Serien whose period lasts 52 weeks or more (US-A12.31), without walking the others.
 */
export function comingInvoices(ctx: WorkspaceContext, until: string, yearly = false): ComingInvoice[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT s.*, c.name AS contact_name FROM recurring_schedule s
         LEFT JOIN contact c ON c.workspace_id = s.workspace_id AND c.id = s.contact_id
        WHERE s.workspace_id = ? AND s.status = 'active' ORDER BY s.id`,
    )
    .all(ctx.workspaceId) as (ScheduleRow & { contact_name: string | null })[];
  const today = bookDay(ctx);
  const out: ComingInvoice[] = [];
  for (const row of rows) {
    if (yearly && !billsAYear(row, row.next_run_date)) continue;
    for (const run of walkRuns(ctx, row, MAX_OCCURRENCE_STEPS, today, until)) {
      // Nothing more comes of a skipped period, of one whose draft a person threw away, or of one a person issued: that
      // invoice is an open receivable already.
      if (run.outcome === 'skipped' || run.outcome === 'discarded' || run.outcome === 'issued') continue;
      out.push({
        scheduleId: row.id,
        contactId: row.contact_id,
        currency: row.currency,
        name: (run.name !== undefined ? run.name : row.name)?.trim() || row.contact_name,
        periodKey: run.periodKey,
        dueOn: run.dueOn,
        dueDays: run.dueDays !== undefined ? run.dueDays : row.due_days,
        dueDaysRule: (run.dueDaysRule !== undefined ? run.dueDaysRule : row.due_days_rule) ?? null,
        dueDate: null,
        outcome: run.outcome,
        lines: run.lines ?? [],
        ...(run.waiting === true ? { waiting: true, ...waitingInvoice(ctx, row, run) } : {}),
      });
    }
  }
  return out;
}

/**
 * `preview_recurring_invoice` (US-A12.27): the next invoice the tick would draft, through the same decisions, with
 * no write: its positions with period words, the Leistungsdatum, each line's VAT from A05's one authority
 * (`computeLineTax`, P6), the net, the tax, the total and the due date (the run day plus the payment terms). An ended
 * Serie has no preview (`schedule_ended`); a refusal the tick would give is answered instead of a figure. The issued
 * invoice stays A11's: this is a preview of the lines, not a second posting rule.
 */
export function previewRecurringInvoice(ctx: WorkspaceContext, input: { scheduleId?: unknown }): Result {
  if (typeof input.scheduleId !== 'string') return err('invalid_input', { field: 'scheduleId' });
  const row = readSchedule(ctx, input.scheduleId);
  if (row === undefined) return err('not_found', { scheduleId: input.scheduleId });
  if (row.status === 'ended') return err('schedule_ended', { scheduleId: row.id });
  // ONE book day for the whole preview: the prices it lists (item_current) and the run day of its due date.
  const today = bookDay(ctx);
  const runs = walkRuns(ctx, row, 12, today);
  // A draft that waits is read as a document; the preview is of the next invoice that is not made yet.
  const next = runs.find((r) => (r.outcome === 'due' && r.waiting !== true) || r.outcome === 'refused' || r.outcome === 'paused_unpaid');
  if (next === undefined) return err('invalid_state', { scheduleId: row.id, reason: 'no_coming_run' });
  if (next.outcome === 'refused') {
    return next.refusal ?? err('invalid_input', { periodKey: next.periodKey });
  }
  if (next.outcome === 'paused_unpaid') return err('invalid_state', { scheduleId: row.id, reason: 'paused_unpaid', periodKey: next.periodKey });
  const priced: {
    description: string | null;
    itemId: string | null;
    quantityMilli: number;
    unitPriceMinor: number;
    unit: string | null;
    taxCode: string | null;
    supplyDate: string;
    supplyPeriodEnd?: string;
    discount?: DiscountInput;
    discountMinor?: number;
    netMinor: number;
    taxMinor: number;
  }[] = [];
  for (const [index, line] of (next.lines ?? []).entries()) {
    const quantityMilli = line.quantityMilli ?? 1000;
    const discount = discountFromSaid(line);
    const net = lineNet(quantityMilli, line.unitPriceMinor, discount);
    const supplyDate = line.supplyDate ?? next.periodKey;
    const tax = computeLineTax(ctx, { amountMinor: net, amountIsGross: false, taxCode: line.taxCode ?? null, supplyDate });
    if (!tax.ok) return err((tax as unknown as { error: string }).error, { ...(tax as unknown as Record<string, unknown>), position: index + 1 });
    priced.push({
      description: line.description ?? null,
      itemId: line.itemId ?? null,
      quantityMilli,
      unitPriceMinor: line.unitPriceMinor,
      unit: line.unit ?? null,
      taxCode: line.taxCode ?? null,
      supplyDate,
      ...(line.supplyPeriodEnd !== undefined ? { supplyPeriodEnd: line.supplyPeriodEnd } : {}),
      ...(discount !== null ? { discount: discountSaid(discount), discountMinor: lineNet(quantityMilli, line.unitPriceMinor, null) - net } : {}),
      netMinor: net,
      taxMinor: (tax as unknown as { taxMinor: number }).taxMinor,
    });
  }
  const netMinor = priced.reduce((n, l) => n + l.netMinor, 0);
  const taxMinor = priced.reduce((n, l) => n + l.taxMinor, 0);
  // The day the tick would run it: its due day, or the book's day when that is later (the tick's own stamp rule).
  const runDay = next.dueOn > today ? next.dueOn : today;
  return ok({
    scheduleId: row.id,
    periodKey: next.periodKey,
    dueOn: next.dueOn,
    periodText: next.periodText ?? null,
    currency: row.currency ?? baseCurrencyOf(ctx),
    lines: priced,
    netMinor,
    taxMinor,
    totalMinor: netMinor + taxMinor,
    // The terms of the run itself, a planned change applied.
    dueDate: serieDueDate(runDay, next.dueDays ?? null, next.dueDaysRule),
    reference: next.reference ?? null,
    ...(next.changeApplies === true ? { changeApplies: true } : {}),
    ...(next.prebilledPeriods !== undefined ? { prebilledPeriods: next.prebilledPeriods } : {}),
  });
}

// --- The tick ----------------------------------------------------------------------------------

interface OccurrenceResult {
  scheduleId: string;
  periodKey: string;
  /** A run outcome; D234 W2 adds `paused_unpaid` (US-A12.26, no run row) and, on a dry run, `due` (US-A12.20). */
  outcome: RunOutcome | 'paused_unpaid' | 'due';
  documentId?: string;
  error?: string;
  /** D234 W2: the day the period was due (its first day in advance, the next period's first day in arrears). */
  dueOn?: string;
  /** D234 W2 (US-A12.20): on a dry run, the net amount the period would bill, in Rappen. */
  amountMinor?: number;
  /** US-A12.10: on a dry run, the period's draft was made already and waits: the amount is the draft's own. */
  waiting?: boolean;
  /** D234 W2 (US-A12.19): a skip's reason. */
  reason?: string;
  /** D234 W6 (US-A12.38): on a dry run, every period the one invoice covers while `recurring.prebill` is on. */
  prebilledPeriods?: string[];
  /** US-A12.29: whether the invoice was mailed, on a Serie that sends by itself, and why not. */
  sent?: boolean;
  sendError?: string;
}

type OccurrenceStep =
  | {
      kind: 'settle';
      outcome: 'drafted' | 'issued' | 'discarded';
      documentId: string | null;
      dueStamped: string | null;
      generatedDocument: boolean;
      /** US-A12.29: the run issued it, nobody else did; `before` where an earlier run did and broke off before it settled the period. */
      issuedByRun?: 'now' | 'before';
      /** D234 W2: facts about the run (the run row's `note`). */
      note?: Record<string, unknown> | null;
    }
  | { kind: 'open'; outcome: 'skipped_locked' | 'failed'; documentId: string | null; error: string | null };

function insertRunRow(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  period: string,
  outcome: RunOutcome,
  documentId: string | null,
  error: string | null,
  dueStamped: string | null,
  fingerprint: string | null = null,
  given: Record<string, unknown> | null = null,
): void {
  // US-A12.37: a billed period keeps the end it had, so a later change of the rhythm does not move the year-end share.
  // US-A12.10: every run row that names a document records the one-off lines on it, whatever became of the period.
  let note = given;
  if (documentId !== null) {
    const stored = readSchedule(ctx, row.id);
    const bound = stored === undefined ? [] : listedOneOffs(ctx, stored).filter((l) => l.draft?.documentId === documentId);
    note = { ...(given ?? {}), ...(noteOf(bound) ?? {}), periodEnd: periodEndExclusive(row, period) };
  }
  ctx.store.db
    .prepare(
      `INSERT INTO recurring_run_log
         (id, workspace_id, schedule_id, period_key, document_id, outcome, error, due_stamped, ran_at, draft_fingerprint, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ctx.ids.next('rrun'),
      ctx.workspaceId,
      row.id,
      period,
      documentId,
      outcome,
      error,
      dueStamped,
      ctx.clock.now(),
      fingerprint,
      note !== null && Object.keys(note).length > 0 ? JSON.stringify(note) : null,
    );
}

/** The settled half of the partial index refused the insert: this period settled elsewhere. */
function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: unknown }).code;
  const message = e instanceof Error ? e.message : '';
  return (
    (typeof code === 'string' && code === 'SQLITE_CONSTRAINT_UNIQUE') ||
    message.includes('UNIQUE constraint failed')
  );
}

/** Advance the cursor past `period` in memory (the dry run's half of `advancePast`). */
function advanceInMemory(row: ScheduleRow, period: string, next: string | undefined = periodEndExclusive(row, period)): void {
  const done = row.occurrences_done + 1;
  let status = row.status;
  if (next === undefined) status = 'ended';
  else {
    if (row.end_date !== null && next > row.end_date) status = 'ended';
    if (row.max_occurrences !== null && done >= row.max_occurrences) status = 'ended';
  }
  row.next_run_date = next ?? period;
  row.occurrences_done = done;
  row.status = status;
}

/** Whether somebody else moved the cursor since the tick read it: a person's new cadence, or another process that billed. */
function cursorMoved(ctx: WorkspaceContext, row: ScheduleRow): boolean {
  const stored = readSchedule(ctx, row.id);
  return stored !== undefined && stored.next_run_date !== row.next_run_date;
}

/** A period settled elsewhere is passed without counting it again where whoever settled it moved the cursor too. */
function convergePast(ctx: WorkspaceContext, row: ScheduleRow, period: string): void {
  ctx.store.tx(() => {
    if (!cursorMoved(ctx, row)) advancePast(ctx, row, period);
  });
}

/**
 * Advance the cursor past `period`, ending the schedule at its bounds. Mutates `row` to match. The cadence and the bounds
 * are those stored now, and a cursor somebody moved meanwhile (`moved`, D346) stays where they set it.
 */
function advancePast(ctx: WorkspaceContext, row: ScheduleRow, period: string, moved = false): void {
  Object.assign(row, readSchedule(ctx, row.id));
  const next = moved ? row.next_run_date : periodEndExclusive(row, period);
  const done = row.occurrences_done + 1;
  // K6-H1 (R35): the status is judged on the row as it is NOW, inside this transaction, never on the tick's snapshot.
  // A rule that paused or ended the Serie during the tick's own invoice (D66) holds: the period still settles and the
  // cursor still moves, but a person's pause is never overwritten back to `active` (the pre-K6 overwrite was a defect).
  const from = liveScheduleStatus(ctx, row);
  let status = from;
  const nextRun = next ?? period;
  if (next === undefined) {
    // Pathological (the 100'000-step bound): a series whose next occurrence cannot be computed is
    // ended rather than looped over forever. Reaching this needs a custom cadence and centuries.
    status = 'ended';
  } else {
    if (row.end_date !== null && next > row.end_date) status = 'ended';
    if (row.max_occurrences !== null && done >= row.max_occurrences) status = 'ended';
  }
  // K6: the status door (a touch while the series runs on; `active -> ended` or `paused -> ended` at a bound).
  // §H-TENANT: the tick's context is the row's workspace.
  moveStatus(ctx, {
    family: 'recurring_schedule',
    id: row.id,
    from,
    to: status,
    set: { next_run_date: nextRun, occurrences_done: done, updated_at: ctx.clock.now() },
  });
  row.next_run_date = nextRun;
  row.occurrences_done = done;
  row.status = status;
}

/** End a schedule whose bound excludes the CURRENT pending occurrence: no advance, no run row. */
function endAtBound(ctx: WorkspaceContext, row: ScheduleRow): void {
  ctx.store.tx(() => {
    // K6-H1 (R35): judged on the row as it is now (a paused Serie ends through `paused -> ended`), never the snapshot.
    moveStatus(ctx, { family: 'recurring_schedule', id: row.id, from: liveScheduleStatus(ctx, row), to: 'ended', set: { updated_at: ctx.clock.now() } });
  });
  row.status = 'ended';
}

/** The Serie's status as the row carries it now (the snapshot's when the row is gone, so the door refuses it). */
function liveScheduleStatus(ctx: WorkspaceContext, row: ScheduleRow): string {
  return currentStatus(ctx, 'recurring_schedule', row.id) ?? row.status;
}

/**
 * Settle one period and advance the cursor, in one transaction. A settle refused by the partial
 * UNIQUE index means the period already settled elsewhere (a crash-rewound cursor meeting its own
 * history): the tick CONVERGES by advancing without a second row (spec §4b, I3).
 */
function settleAndAdvance(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  period: string,
  step: Extract<OccurrenceStep, { kind: 'settle' }>,
  ahead: readonly string[] = [],
): boolean {
  let toSend = false;
  try {
    ctx.store.tx(() => {
      const moved = cursorMoved(ctx, row);
      insertRunRow(ctx, row, period, step.outcome, step.documentId, null, step.dueStamped, null, step.note ?? null);
      advancePast(ctx, row, period, moved);
      // D234 W5 (US-A12.38): every period the invoice billed ahead settles once, here, on the same document and in
      // the same transaction; the settled-once index refuses a second settle of any of them.
      for (const key of ahead) {
        insertRunRow(ctx, row, key, step.outcome, step.documentId, null, step.dueStamped, null, { prebilledWith: period });
        advancePast(ctx, row, key, moved);
      }
      // US-A12.10: the lines of an issued invoice leave the list, after the run row recorded them. The lines of a waiting draft
      // stay and name it: a person who cancels it has them back.
      if (step.outcome === 'issued' && step.documentId !== null) {
        const listed = listedOneOffs(ctx, readSchedule(ctx, row.id) as ScheduleRow);
        const left = listed.filter((l) => l.draft?.documentId !== step.documentId);
        if (left.length < listed.length) writeOneOffs(ctx, row, left);
        toSend = step.issuedByRun !== undefined && planSend(ctx, row.id, period, step.documentId);
      }
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    refreshOneOffs(ctx, row);
    convergePast(ctx, row, period);
    return false;
  }
  return toSend;
}

/** The invoked `create_document`'s answer, read defensively: both faces return the documentView. */
function documentIdOf(created: Result): string | undefined {
  const doc = (created as { document?: { id?: unknown } }).document;
  return doc !== undefined && typeof doc.id === 'string' ? doc.id : undefined;
}

/**
 * The due date A12 last stamped on this document, for the conditional re-assert (F4): the recorded
 * `due_stamped` of the latest run row for this (schedule, period, document), with the crash-window
 * fallback of re-deriving it from the document's own creation day.
 */
function stampedDueDate(
  ctx: WorkspaceContext,
  row: ScheduleRow,
  period: string,
  doc: { due_date: string | null; created_at: string },
): string | null {
  if (row.due_days === null) return null;
  const recorded = ctx.store.db
    .prepare(
      `SELECT due_stamped FROM recurring_run_log
        WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? AND due_stamped IS NOT NULL
        ORDER BY ran_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, row.id, period) as { due_stamped: string | null } | undefined;
  if (recorded !== undefined && recorded.due_stamped !== null) return recorded.due_stamped;
  // The tick stamped `bookDay + dueDays` in the same moment it created the draft, so the fallback cuts the creation
  // INSTANT in the same zone (D254 book's day); a slice would re-derive a different day in the local-midnight window.
  return serieDueDate(bookDay(ctx, doc.created_at), row.due_days, row.due_days_rule);
}

/**
 * The run-log error of an occurrence whose draft is not the schedule's own (D141, critic F1/F2). Its row
 * records NO due stamp (critic R3-1): the tick writes nothing onto a diverged draft, so a stamp on that
 * row would later read back as the date the draft carries and pass a stale machine date off as a
 * negotiated one.
 */
export const DRAFT_DIVERGED = 'draft_diverged';

/** The run-log error of a period whose Serie somebody changed between the run's read and its draft (US-A12.10). */
export const SERIE_CHANGED = 'serie_changed';

function documentType(ctx: WorkspaceContext, documentId: string): string | undefined {
  const row = ctx.store.db
    .prepare('SELECT type FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as { type: string } | undefined;
  return row?.type;
}

/**
 * The document columns a waiting draft may change without changing what the tick would issue: the
 * lifecycle fields issuing itself writes, and the due date (the F4 repair keeps a negotiated one and
 * the tick re-asserts its own stamp). EVERY other column of `document`, and every column of its lines
 * but the row id, is in the fingerprint, so a column added later is covered without anyone listing it.
 * `draft_version` (A10 US-A10.31) counts writes and holds no content: a draft edited and restored exactly is the same
 * draft, and one that waited across the upgrade got the column's default.
 */
const FINGERPRINT_EXCLUDED_DOCUMENT_COLUMNS: ReadonlySet<string> = new Set(['status', 'number', 'posted_entry_id', 'issue_date', 'due_date', 'sent_to_email', 'draft_version']);

/**
 * D00 S1: the nullable line columns added AFTER fingerprints existed, oldest first. A fingerprint recorded before
 * one of them was added holds every key but that column, so it is re-derivable by dropping the column wherever it
 * is still NULL on every line. Only the pre-S1 (full) form needs this list: from S1 on, a fingerprint is written
 * over the NON-NULL keys only, so a later additive nullable column changes no fingerprint at all.
 */
// D00 S4a appends `set_basis` (written only by the issue, NULL on every waiting draft). Verkauf (D232 S3a, C02 S5a)
// appends `supply_period_end`, `optional` (constant default 0), `source_line_position` and the document's
// `accepted_selection`. Each entry names its table and the value a row written before it holds (NULL, or the
// column's constant default), so a pre-S1 full form drops every column it never saw.
const FINGERPRINT_LATE_COLUMNS: ReadonlyArray<{ table: 'document' | 'document_line'; column: string; empty: null | number }> = [
  { table: 'document_line', column: 'revenue_account_id', empty: null },
  { table: 'document_line', column: 'filled_from_item_at', empty: null },
  { table: 'document_line', column: 'set_basis', empty: null },
  { table: 'document_line', column: 'supply_period_end', empty: null },
  { table: 'document_line', column: 'optional', empty: 0 },
  { table: 'document_line', column: 'source_line_position', empty: null },
  { table: 'document', column: 'accepted_selection', empty: null },
];

/** The canonical payload of the draft and its lines, minus the dropped keys (D141, critic R2). */
function fingerprintOf({ doc, lines, parts }: WaitingDraft, drop: (k: string, v: unknown, table: 'document' | 'document_line') => boolean): string {
  const canonical = (o: Record<string, unknown>, table: 'document' | 'document_line', always: (k: string) => boolean): [string, unknown][] =>
    Object.keys(o)
      .filter((k) => !always(k) && !drop(k, o[k], table))
      .sort()
      .map((k) => [k, o[k]]);
  const payload = JSON.stringify({
    document: canonical(doc, 'document', (k) => FINGERPRINT_EXCLUDED_DOCUMENT_COLUMNS.has(k)),
    lines: lines.map((l) => canonical(l, 'document_line', (k) => k === 'id')),
    // D311: a text or a heading a person put on the waiting draft is an edit like a changed line. Named only when there
    // is one, so a draft without any keeps the fingerprint it was recorded with.
    ...(parts.length > 0 ? { parts } : {}),
  });
  return createHash('sha256').update(payload).digest('hex');
}

interface WaitingDraft {
  doc: Record<string, unknown>;
  lines: Record<string, unknown>[];
  /** What stands beside the lines (`document_part`), as it is printed. */
  parts: unknown[];
}

function readDraft(ctx: WorkspaceContext, documentId: string): WaitingDraft | null {
  const doc = ctx.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | Record<string, unknown>
    | undefined;
  if (doc === undefined) return null;
  const lines = ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid')
    .all(ctx.workspaceId, documentId) as Record<string, unknown>[];
  const parts = ctx.store.db
    .prepare(
      `SELECT p.kind, p.place, l.position AS after_position, p.seq, p.bound, p.body, p.label, p.hidden, p.lang
         FROM document_part p LEFT JOIN document_line l ON l.workspace_id = p.workspace_id AND l.id = p.after_line_id
        WHERE p.workspace_id = ? AND p.document_id = ? ORDER BY p.place, l.position, p.seq, p.id`,
    )
    .all(ctx.workspaceId, documentId);
  return { doc, lines, parts };
}

/**
 * A canonical, order-stable digest of the draft and its lines (D141, critic R2), over the NON-NULL keys only
 * (D00 S1): a NULL column states nothing the tick would issue, so an additive nullable column (U4) never moves
 * the fingerprint of a draft waiting across the migration. A value set, changed or cleared still moves it.
 */
function draftFingerprint(ctx: WorkspaceContext, documentId: string): string | null {
  const draft = readDraft(ctx, documentId);
  if (draft === null) return null;
  return fingerprintOf(draft, (_k, v) => v === null);
}

/**
 * The forms a fingerprint recorded before D00 S1 may have (every key, NULLs included, over the columns that
 * existed then): the full form today, and the full form without each later column while it is still NULL on
 * every line. A match on any of them means the same non-null content, so the tick accepts it (the upgrade path).
 */
function legacyDraftFingerprints(ctx: WorkspaceContext, documentId: string): string[] {
  const draft = readDraft(ctx, documentId);
  if (draft === null) return [];
  const forms: string[] = [fingerprintOf(draft, () => false)];
  const dropped = new Set<string>();
  const key = (table: string, column: string): string => `${table}.${column}`;
  for (const late of [...FINGERPRINT_LATE_COLUMNS].reverse()) {
    const rows = late.table === 'document' ? [draft.doc] : draft.lines;
    if (!rows.every((r) => !(late.column in r) || r[late.column] === late.empty)) break;
    dropped.add(key(late.table, late.column));
    forms.push(fingerprintOf(draft, (k, _v, table) => dropped.has(key(table, k))));
  }
  return forms;
}

/** Whether the recorded fingerprint names this draft as it stands, in the current form or a pre-S1 one. */
function fingerprintMatches(ctx: WorkspaceContext, recorded: string | undefined, current: string, documentId: string): boolean {
  if (recorded === undefined) return false;
  if (recorded === current) return true;
  return legacyDraftFingerprints(ctx, documentId).includes(recorded);
}

/** The fingerprint the tick recorded for ITS OWN waiting draft of this period, or undefined. */
function recordedFingerprint(ctx: WorkspaceContext, row: ScheduleRow, period: string, documentId: string): string | undefined {
  const rec = ctx.store.db
    .prepare(
      `SELECT draft_fingerprint AS f FROM recurring_run_log
        WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? AND document_id = ? AND draft_fingerprint IS NOT NULL
        ORDER BY ran_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, row.id, period, documentId) as { f: string } | undefined;
  return rec?.f;
}

/**
 * One occurrence, one period. Invokes the registered verbs as the schedule's AUTHOR, verifies every
 * memoised answer against the store (invariant I2), and reports either a SETTLE (the caller writes
 * the row and advances, atomically) or an OPEN observation (written here; the caller stops this
 * schedule for this tick).
 */
function runOccurrence(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  row: ScheduleRow,
  period: string,
  today: string,
  issue: RecurringIssueMode = 'schedule',
  note: Record<string, unknown> = {},
  ahead: readonly string[] = [],
): OccurrenceStep {
  const author = row.created_by;
  const templateLines = normalizeTemplateLines(JSON.parse(row.lines_json), true);
  // D234 W2: the line's price (US-A12.9) and its period in words (US-A12.6, the contact's language).
  const priced = itemPricedLines(ctx, row, templateLines.ok ? templateLines.lines : [], note, today);
  const wordsMode = getSetting<string>(ctx, 'recurring.line_period_text');
  const words = wordsMode === 'off' ? null : periodWords(row, period, contactLangOf(ctx, row.contact_id), wordsMode);
  // US-A12.10: the one-off lines ride after the template lines, without period words.
  const free = templateLines.ok && templateLines.lines.length > 0 ? freeOneOff(ctx, row).free : [];
  // Defence in depth (R2b): even a lines_json poisoned behind the whitelist's back is re-filtered
  // here, and the stamp is then ADDED to whitelisted keys, so the period always wins.
  const lines = linesOfTheirDay(ctx, [
    ...priced.map((l) => ({ ...l, ...servicePeriod(ctx, row, period), description: withPeriod(l.description, words) })),
    ...billedOneOffs(free),
  ].map(({ pricePinned: _pin, id: _id, ...l }) => ({
    // G1 re-cut v3.1 (point 3): a template line's id never becomes an invoice line's id (`_id` is dropped).
    ...engineStampedLine(ctx, row, l),
    // THE SUPPLY-DATE LAW (C1/C2): the occurrence's own period is the Leistungsdatum, per line,
    // stamped by the tick, which is that field's single writer. This is what makes a catch-up bill
    // each period at ITS OWN VAT era, and what answers A11's era-ambiguity refusal before it fires.
    // In arrears (US-A12.7) the period is the one just ended, so its own era prices it.
    supplyDate: period,
  })));
  // D234 W5 (US-A12.38): a period billed ahead adds its own template lines, with its own period words and its own
  // Leistungsdatum (the supply-date law per period, D72), so each line takes the VAT of its own day.
  for (const key of ahead) {
    const aheadWords = wordsMode === 'off' ? null : periodWords(row, key, contactLangOf(ctx, row.contact_id), wordsMode);
    lines.push(...linesOfTheirDay(ctx, priced.map(({ pricePinned: _pin, ...l }) => ({ ...engineStampedLine(ctx, row, l), ...servicePeriod(ctx, row, key), description: withPeriod(l.description, aheadWords), supplyDate: key }))));
  }
  if (ahead.length > 0) note.prebilledPeriods = [period, ...ahead];
  // The row of a draft that waits says which periods it was made for (US-A12.37): those after its first have no row yet.
  const held = { waitsFor: [period, ...ahead].map((key) => ({ period: key, periodEnd: periodEndExclusive(row, key) })) };
  if (row.auto_send === 1) note.sends = sendBasisOf(ctx, row, [period, ...ahead], priced, wordsMode);
  if (lines.length === 0) {
    insertRunRow(ctx, row, period, 'failed', null, 'needs_positions', null);
    return { kind: 'open', outcome: 'failed', documentId: null, error: 'needs_positions' };
  }
  // D234 W0 (US-A12.5): a stored Serie whose line has no VAT code in a registered book drafts NOTHING
  // (never a silent 0% invoice). The period settles `failed` with the refusal's code on its run row and
  // the cursor stays, so the next tick retries once the Serie is corrected.
  // A period that has its invoice is not billed here, only settled, so neither question is asked of it any more.
  const made = periodDocument(ctx, row.id, period) !== undefined || keptCover(ctx, row.id, period) !== undefined;
  const missingCode = [period, ...ahead].reduce<Result | null>((found, key) => {
    if (found !== null || made) return found;
    const own = lines.filter((l) => l.supplyDate === key);
    return generatedVatRefusal(ctx, row, own, key, period);
  }, null);
  if (missingCode !== null) {
    const code = (missingCode as unknown as { error: string }).error;
    insertRunRow(ctx, row, period, 'failed', null, code, null);
    return { kind: 'open', outcome: 'failed', documentId: null, error: code };
  }
  // THE DUE-DATE LAW, moment one: the book's day (`bookDay`) + dueDays, counted by their rule. Never the asOf cursor (R1/F1/F7).
  const dueStamped = serieDueDate(today, row.due_days, row.due_days_rule);

  // D141 (non-author critic F1/R2): the key is derivable, so a caller can claim it first. Whether the
  // memo ALREADY existed decides provenance: a fresh create is the tick's own; a replayed one is the
  // tick's only when one of this schedule's run rows names that document with a fingerprint.
  const tickKey = `recurring:${row.id}:${period}`;
  // A known, accepted gap (critic R3-3, D141.6): the read below and the create are two steps, so under
  // D12's second writer a squat committed in the sub-millisecond between them would read as a fresh
  // create. Wrapping both in one transaction would close it but also stop the store-write chokepoint's
  // mid-tick refusal from landing between occurrences (the R4-2 guard in
  // test/core/store-write-chokepoint.test.mjs). The recurring rebuild (D141.6) removes the class.
  const keyed = ctx.store.recallIdempotent(ctx.workspaceId, tickKey, 'create_document') !== undefined;
  // A restored book has the document and the rows of what it covers, but not the key: the document stands, no other is made.
  const kept = keyed ? undefined : keptCover(ctx, row.id, period);
  const replayed = keyed || kept !== undefined;
  // US-A12.10: the free lines are given in the transaction that makes the draft, and only while the Serie still reads as this
  // run read it. A key that answers with an earlier document never gets here, so it gives nothing.
  let changed = false;
  const onDraftMade = (documentId: string): void => {
    if (serieChanged(ctx, row)) {
      changed = true;
      throw new Error(SERIE_CHANGED);
    }
    if (!keepCover(ctx, row.id, documentId, [period, ...ahead])) {
      changed = true;
      throw new Error(SERIE_CHANGED);
    }
    giveOneOffs(ctx, row, free, documentId);
    writeLastDraft(ctx, row.id, { documentId, period, ahead });
  };
  let created: Result;
  try {
    created = kept !== undefined ? ok({ document: { id: kept.documentId ?? '' } }) : invoke(
      'create_document',
      {
        [DRAFT_MADE]: onDraftMade,
        workspaceId: ctx.workspaceId,
        type: 'invoice',
        contactId: row.contact_id,
        lines,
        ...(row.currency !== null ? { currency: row.currency } : {}),
        ...(dueStamped !== null ? { dueDate: dueStamped } : {}),
        ...(row.notes !== null ? { notes: row.notes } : {}),
        ...(row.customer_reference != null ? { reference: row.customer_reference } : {}),
        idempotencyKey: tickKey,
        // D343: a blocked, paused or no longer active customer fails the run, which the run log and "Zu erledigen" show;
        // late and over the limit are told on the run row, because nobody sits here to give a reason.
        [UNATTENDED]: true,
      },
      author,
    );
  } catch (e) {
    if (!changed) throw e;
    created = err(SERIE_CHANGED);
  } finally {
    refreshOneOffs(ctx, row);
  }
  if (changed) {
    // Nothing was made: no draft, no key, no line given. The next run starts from the Serie as it stands then.
    insertRunRow(ctx, row, period, 'failed', null, SERIE_CHANGED, null);
    return { kind: 'open', outcome: 'failed', documentId: null, error: SERIE_CHANGED };
  }
  if (!created.ok) {
    insertRunRow(ctx, row, period, 'failed', null, created.error, dueStamped);
    return { kind: 'open', outcome: 'failed', documentId: null, error: created.error };
  }
  const told = customerWarnings(created);
  if (told.length > 0) note.warnings = told;
  const documentId = documentIdOf(created);
  if (documentId === undefined) {
    insertRunRow(ctx, row, period, 'failed', null, 'unexpected_result_shape', dueStamped);
    return { kind: 'open', outcome: 'failed', documentId: null, error: 'unexpected_result_shape' };
  }

  // INVARIANT I2: the memo's answer is a fact about the past. Verify the document's PRESENT fate
  // before writing anything that references it. The engine is synchronous, so nothing can move it
  // between this read and the run-log write.
  const doc = ctx.store.db
    .prepare('SELECT id, status, due_date, created_at FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as
    | { id: string; status: string; due_date: string | null; created_at: string }
    | undefined;

  if (doc === undefined) {
    // A human cancelled the waiting draft (A10 hard-deletes a cancelled draft). Discarding the
    // artefact IS discarding the period: settle `discarded` and advance, and the sibling schedules
    // never notice (the F6 repair). Nothing is re-billed unattended.
    return { kind: 'settle', outcome: 'discarded', documentId: null, dueStamped, generatedDocument: false, note };
  }
  // D141 (non-author critic F1, 28.09.2026): the memo is keyed by (workspace, key, verb) and the key
  // is derivable, so a caller can claim it with a document of its own before the tick runs. Whatever
  // the memo hands back must at least be an invoice; a squatted quote must not settle the period.
  if (documentType(ctx, documentId) !== 'invoice') {
    insertRunRow(ctx, row, period, 'failed', documentId, DRAFT_DIVERGED, null, null, held);
    return { kind: 'open', outcome: 'failed', documentId, error: DRAFT_DIVERGED };
  }
  if (doc.status !== 'draft') {
    // Issued: by a human hand-issuing the waiting draft (F5), or by a crash replay whose settle row
    // was lost (C14/F2). One rule for both: the period IS billed; settle `issued` and advance. A
    // post-issue cancel also lands here on purpose: the billing happened and its reversal is a
    // human's correction in A10's history, which a re-bill would undo.
    // The run's own issue, whose settle was lost, is told from a person's by its key: it becomes a task of a Serie that sends by itself.
    const byRun = issuedUnderKey(ctx, documentId, `recurring_issue:${row.id}:${period}`);
    return { kind: 'settle', outcome: 'issued', documentId, dueStamped, generatedDocument: true, ...(byRun ? { issuedByRun: 'before' as const } : {}), note };
  }

  // N04 (D183, `recurring.auto_generate` = `draft`): the scheduler's unattended run never issues, whatever
  // the schedule's autoIssue; the draft is the product, exactly as in review mode.
  if (row.auto_issue !== 1 || issue === 'never') {
    // Review mode (the P8 default): the draft is the product. Drafting is not the financial event,
    // so this settles even inside a locked period.
    return { kind: 'settle', outcome: 'drafted', documentId, dueStamped, generatedDocument: true, note };
  }

  // D141 (non-author critics F1, F2 and R2, 28.09.2026): an auto-issue is the ONE step no human
  // confirms, so it issues only a draft the tick created and nobody has changed since. A caller's draft
  // squatted under the derivable key (F1) has no run row of this schedule naming it; a waiting draft
  // edited during a lock (F2) no longer matches the fingerprint recorded when the tick created it. The
  // fingerprint covers EVERY column of the draft and its lines except the lifecycle fields and the due
  // date, so no field is "open" (the R2 finding: a subset comparison let currency, tax code and text
  // through). Either way the draft is left for a human: `draft_diverged`, the cursor holds, and a human
  // issue or cancel settles the period through the two rules above. A legacy waiting draft recorded
  // before the fingerprint existed has none, and is left to a human the same way (fail closed).
  const current = draftFingerprint(ctx, documentId);
  if (replayed && (current === null || !fingerprintMatches(ctx, recordedFingerprint(ctx, row, period, documentId), current, documentId))) {
    insertRunRow(ctx, row, period, 'failed', documentId, DRAFT_DIVERGED, null, null, held);
    return { kind: 'open', outcome: 'failed', documentId, error: DRAFT_DIVERGED };
  }

  // THE DUE-DATE LAW, moment two: an AGED draft is re-asserted from the issue day ONLY while it
  // still carries the machine stamp; a date a human negotiated on the waiting draft differs from
  // the stamp and is KEPT (the F4 repair). The refusal of the draft-only patch is deliberately
  // ignored: the one refusal it can produce here is "not a draft", and the F3 probe pins that
  // `update_document` and `issue_invoice` resolve to the same capability, so the swallow can never
  // hide a rights failure.
  if (row.due_days !== null && dueStamped !== null && doc.due_date !== dueStamped) {
    const stamped = stampedDueDate(ctx, row, period, doc);
    if (doc.due_date === stamped) {
      invoke(
        'update_document',
        { workspaceId: ctx.workspaceId, documentId, patch: { dueDate: dueStamped } },
        author,
      );
    }
  }

  // The tick hands its ONE today to the issue (sales-book-day, closing the recurring brief's residual): the invoice
  // is dated on the day it was priced and its due date stamped, even when local midnight passes mid-tick. The day
  // rides the in-process `ISSUE_DAY` key, which no outside input can carry; `issue_invoice` stays a clock read for
  // every other caller.
  const issued = invoke(
    'issue_invoice',
    {
      workspaceId: ctx.workspaceId,
      invoiceId: documentId,
      idempotencyKey: `recurring_issue:${row.id}:${period}`,
      [ISSUE_DAY]: today,
      [UNATTENDED]: true,
    },
    author,
  );
  if (!issued.ok) {
    if (issued.error === 'period_locked') {
      // §H-PERIOD: the draft is kept (unnumbered, no ledger effect), the observation is recorded,
      // and the cursor does NOT advance past the lock: the period is retried once the lock lifts.
      insertRunRow(ctx, row, period, 'skipped_locked', documentId, null, dueStamped, draftFingerprint(ctx, documentId), held);
      return { kind: 'open', outcome: 'skipped_locked', documentId, error: null };
    }
    insertRunRow(ctx, row, period, 'failed', documentId, issued.error, dueStamped, draftFingerprint(ctx, documentId), held);
    return { kind: 'open', outcome: 'failed', documentId, error: issued.error };
  }
  // D270 critic F1: the issue's warnings (an uncoded line issued under `invoices.issue_without_tax_code = allow`, which
  // is missing from the MWST return) are kept on the run row's note, so an unattended issue does not swallow them.
  const issueWarnings = (issued as { warnings?: unknown }).warnings;
  if (Array.isArray(issueWarnings) && issueWarnings.length > 0) {
    // What the draft said about the customer already is not said twice.
    const said = new Set(told.map((w) => w.code));
    const warnings = [...told, ...(issueWarnings as { code?: unknown }[]).filter((w) => !said.has(String(w.code)))];
    return { kind: 'settle', outcome: 'issued', documentId, dueStamped, generatedDocument: true, issuedByRun: 'now', note: { ...(note ?? {}), warnings } };
  }
  return { kind: 'settle', outcome: 'issued', documentId, dueStamped, generatedDocument: true, issuedByRun: 'now', note };
}

/** US-A12.29: what the run notes of an invoice, so the next one can be compared with it. */
function sendBasisOf(ctx: WorkspaceContext, row: ScheduleRow, periods: string[], lines: readonly RecurringLineInput[], wordsMode: string): SendBasis {
  const shape = shapeOf(row);
  const lang = contactLangOf(ctx, row.contact_id);
  return {
    terms: termsInForce(ctx, row.contact_id, row.due_days, row.due_days_rule ?? null),
    rhythm: { interval: row.interval, customDays: row.custom_days, count: shape.count ?? 1, monthlyRule: shape.rule ?? null, timing: billingTimingOf(row) },
    lines: periods.flatMap((key) => lines.map((l) => basisLine(l.description, periodWords(row, key, lang, wordsMode), key, servicePeriod(ctx, row, key).supplyPeriodEnd ?? null))),
    periods,
    wording: [wordsMode, getSetting<string>(ctx, 'recurring.line_service_period')],
  };
}

/** A period that fell due longer ago than this is caught up, and a person looks at what is caught up. */
const MAILS_WITHIN_DAYS = 7;

/** US-A12.29: why this invoice waits for a person whatever it says, asked once its period is settled; null where the comparison decides. */
function sendHeldInRun(ctx: WorkspaceContext, row: ScheduleRow, step: Extract<OccurrenceStep, { kind: 'settle' }>, dueOn: string, today: string, issue: RecurringIssueMode): SendHeld | null {
  if (issue !== 'asked') return 'run_by_hand';
  if (step.issuedByRun === 'before') return 'broke_off';
  const next = readSchedule(ctx, row.id);
  const nextDue = next === undefined || next.status !== 'active' ? undefined : dueDayOf(next, next.next_run_date);
  if (dueOn < addDays(today, -MAILS_WITHIN_DAYS) || (nextDue !== undefined && nextDue <= today)) return 'catch_up';
  return carriesOneOffs(ctx, row.id, step.documentId) ? 'one_off' : null;
}

/** Whether the run row of this invoice counts one-off lines (`oneOff.ts` writes the number). */
function carriesOneOffs(ctx: WorkspaceContext, scheduleId: string, documentId: string | null): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND document_id = ? AND json_extract(note, '$.nextOnlyLines') > 0").get(ctx.workspaceId, scheduleId, documentId) !== undefined;
}

/**
 * N04 (D183): whether a run may issue. `schedule` (the verb): each schedule's autoIssue decides. `asked` (the scheduler under
 * `recurring.auto_generate` = `honour_auto_issue`): the same, and a Serie nobody said yes to makes drafts (`./personBehind.ts`).
 * `never` (the scheduler under `draft`): drafts only.
 * An ENGINE option: `run_due_recurring` takes no such input, so a caller of the verb always gets `schedule`.
 */
export type RecurringIssueMode = 'schedule' | 'asked' | 'never';

// --- D234 W2: the period's words, the price it bills, and the ONE decision per period --------------------

/** The contact's correspondence language (C00 `lang`), tenant-scoped. */
function contactLangOf(ctx: WorkspaceContext, contactId: string): MandateLang {
  const row = ctx.store.db.prepare('SELECT lang FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as
    | { lang: string | null }
    | undefined;
  return mandateLang(row?.lang ?? null);
}

const RANGE_WORD: Record<MandateLang, string> = { 'de-CH': 'bis', 'fr-CH': 'au', 'it-CH': 'al', en: 'to' };

function swissDate(iso: string): string {
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

/**
 * US-A12.6: the period in words. `month`: "November 2026", "1. Quartal 2027" or "2027" when the period is exactly
 * that calendar month, quarter or year, else the range; `range`: always "01.11.2026 bis 30.11.2026"; `off`: none.
 */
export function periodWords(row: ScheduleRow, period: string, lang: MandateLang, mode: string): string | null {
  if (mode === 'off') return null;
  const endExclusive = periodEndExclusive(row, period);
  if (endExclusive === undefined) return null;
  const last = addDays(endExclusive, -1);
  if (mode !== 'range' && period.slice(8, 10) === '01') {
    const year = period.slice(0, 4);
    const month = Number(period.slice(5, 7));
    if (last === lastDayOfMonth(period)) return periodLabel('monthly', period.slice(0, 7), lang);
    const quarterEnd = addMonths(period, 2);
    if ((month - 1) % 3 === 0 && last === lastDayOfMonth(quarterEnd)) return periodLabel('quarterly', `${year}-Q${(month - 1) / 3 + 1}`, lang);
    if (month === 1 && last === `${year}-12-31`) return year;
  }
  return `${swissDate(period)} ${RANGE_WORD[lang]} ${swissDate(last)}`;
}

/** D04.3a: the first line whose amount off is more than it costs at the price of the run, or null. Its run is refused by name. */
function discountAbove(lines: readonly RecurringLineInput[]): Result | null {
  for (const [index, l] of lines.entries()) {
    const refusal = aboveLineRefusal(l.quantityMilli ?? 1000, l.unitPriceMinor, discountFromSaid(l), index + 1);
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The net amount of a set of lines in Rappen (quantity in thousandths), for the dry run's list. */
export function netOf(lines: readonly RecurringLineInput[]): number {
  return lines.reduce((n, l) => n + netOfSaid(l), 0);
}

/**
 * US-A12.9: under `recurring.item_price` = `item_current` a line with an item bills the item's price of the run day,
 * read through Artikel's one line filler (never a second resolver). A line a pending change wrote keeps its price.
 * A refused fill (an archived or deleted item) keeps the stored price, and the note says so.
 */
function itemPricedLines(ctx: WorkspaceContext, row: ScheduleRow, lines: RecurringLineInput[], note: Record<string, unknown>, today: string): RecurringLineInput[] {
  if (getSetting<string>(ctx, 'recurring.item_price') !== 'item_current') return lines;
  const used: { position: number; unitPriceMinor: number }[] = [];
  const kept: { position: number; error: string; currency?: string }[] = [];
  const currency = row.currency ?? baseCurrencyOf(ctx);
  const out = lines.map((line, index) => {
    if (typeof line.itemId !== 'string' || line.itemId.length === 0 || line.pricePinned === true) return line;
    // D00 G1 v4.5 (E3c, r8 F2): the run reprices in the TEMPLATE's unit, THE refill decides it (`decideRefill`): units
    // on a stamped line names its unit (the live factor, US-D00.37), a STOCK line the stock unit at 1/1, a label line
    // the stock unit with its label (L1); units off a whole-stamped line is KEPT as stored (v4.6, the resolver prices
    // no unit while units are off), any other is today's.
    const decided = decideRefill(ctx, templateLineSource(ctx, line, currency, typeof line.id === 'string' && line.id.length > 0 ? line.id : 'template'), {
      ...(line.quantityMilli !== undefined ? { quantityMilli: line.quantityMilli } : {}),
      taxCode: line.taxCode ?? null,
      description: line.description ?? null,
      fillFromItem: true,
    }, { scope: { documentDate: today }, stockName: true });
    if (!decided.ok || decided.kept !== undefined) {
      // v4.8: a line kept while units are off names the currency its kept price is read in (the Serie's); a refused
      // refill keeps today's entry.
      kept.push(decided.ok ? { position: index + 1, error: decided.kept.error, currency } : { position: index + 1, error: (decided.result as unknown as { error: string }).error });
      return line;
    }
    const { fillFromItem: _fill, ...fillLine } = decided.line;
    void _fill;
    const filled = previewLineFill(
      ctx,
      fillLine as unknown as Parameters<typeof previewLineFill>[1],
      // D254 book's day (critic r1 blocker): the price of the run day is the price on the tick's OWN today, handed
      // down as the fill's date, never the filler's own clock read (which would be a second, possibly different day).
      { verb: 'document', legacyContactId: row.contact_id, contactId: row.contact_id, currency, documentDate: today, explain: true },
    );
    const got = filled.ok ? (filled as unknown as { line: FilledLine }).line : undefined;
    const price = got?.unitPriceMinor;
    if (!filled.ok || !Number.isInteger(price)) {
      kept.push({ position: index + 1, error: filled.ok ? 'no_price' : (filled as unknown as { error: string }).error });
      return line;
    }
    used.push({ position: index + 1, unitPriceMinor: price as number });
    // The repriced line takes the fill's decided keys (unit keys, `DECIDED`, `PRICED_IN`); an undecided fill (units
    // off) keeps the template's label and drops its factor, as today.
    const { unit: _u, unitNum: _n, unitDen: _d, ...rest } = line;
    void _n;
    void _d;
    const decision = got !== undefined ? decisionOf(got) : undefined;
    return {
      ...rest,
      ...(decision === undefined && typeof _u === 'string' ? { unit: _u } : {}),
      unitPriceMinor: price as number,
      ...(got !== undefined ? decidedKeysOf(decision === undefined ? { [PRICED_IN]: (got as Record<PropertyKey, unknown>)[PRICED_IN] ?? null } : got) : {}),
    } as RecurringLineInput;
  });
  if (used.length > 0) note.itemPrices = used;
  if (kept.length > 0) note.itemPriceKept = kept;
  return out;
}

/**
 * D00 G1 v4.1 (E2): the generated line of a template line is an engine copy of it through THE decider, so the
 * document write keeps the template's stamp and price (`DECIDED`); a line the run already decided (E3c) keeps its
 * decision. A text line, or units off with no whole stamp, goes as it is (D278).
 */
function engineStampedLine<T extends object>(ctx: WorkspaceContext, row: ScheduleRow, line: T): T {
  const l = line as unknown as RecurringLineInput;
  if (decisionOf(line) !== undefined || typeof l.itemId !== 'string' || l.itemId.length === 0) return line;
  const copied = copiedLine(ctx, line as unknown as Record<PropertyKey, unknown>, templateLineSource(ctx, l, row.currency));
  if (!copied.ok) throw new Error(`engineStampedLine: ${JSON.stringify(copied.result)}`);
  return copied.line as unknown as T;
}

/** US-A12.26: the Serie's own issued invoices overdue by more than `recurring.unpaid_days`. */
function overdueOwnInvoices(ctx: WorkspaceContext, row: ScheduleRow, today: string): string[] {
  const ids = new Set(
    (
      ctx.store.db
        .prepare('SELECT document_id AS id FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? AND document_id IS NOT NULL')
        .all(ctx.workspaceId, row.id) as { id: string }[]
    ).map((r) => r.id),
  );
  if (ids.size === 0) return [];
  const days = getSetting<number>(ctx, 'recurring.unpaid_days');
  // D254 (coordinator call after critic r2, 08.12.2026): the unpaid check reads A16 on the book's calendar day in its
  // own `time.zone` (D172), the day a Mahngebühr's reversal is dated on, never the UTC day: a fee reversed just after
  // local midnight no longer counts as open and pauses the Serie until UTC midnight. Since the owner's answer of
  // 09.12.2026 the tick's own today is the same day (`bookDay`), so this check and what the tick dates agree. It is the
  // tick's (or the preview's) ONE read, handed down (critic r2 minor 2), never a second clock read here.
  const open = listOpenItems(ctx, { customerId: row.contact_id, asOf: today });
  if (!open.ok) return [];
  const items = (open as unknown as { items: { kind: string; documentId: string | null; daysOverdue: number; openMinor: number }[] }).items;
  return items
    .filter((i) => i.kind === 'document' && i.documentId !== null && ids.has(i.documentId) && i.openMinor > 0 && i.daysOverdue > days)
    .map((i) => i.documentId as string);
}

type PeriodDecision =
  /** The Serie changed under the tick (stopped, or its cursor moved): look at it again from the start. */
  | { kind: 'again' }
  | { kind: 'converge' }
  | { kind: 'skip'; reason: string; source: 'request' | 'resume' }
  | { kind: 'pause_unpaid'; invoices: string[] }
  /** The period stands on a document made for an earlier one (US-A12.38), whose own run is past: it takes that document's fate. */
  | { kind: 'follow'; outcome: 'drafted' | 'issued' | 'discarded'; documentId: string | null; head: string }
  | { kind: 'made'; fate: 'discarded' | 'issued' | 'waiting'; documentId: string; amountMinor: number; ahead: string[] }
  /** `ahead`: the periods billed with this one (US-A12.38), those on its document where one was made, else as the Serie says. */
  | { kind: 'bill'; note: Record<string, unknown>; ahead: string[] };

/**
 * D234 W2: THE ONE PLACE a period's fate is decided, before anything is drafted. In order: a pending change whose
 * day has come is applied (US-A12.21, US-A12.22); a period already settled converges (I3); a period a person chose
 * to skip, or that a resume chose to skip, settles `skipped` (US-A12.19, US-A12.18); an unpaid Serie is paused or
 * flagged (US-A12.26); a period on a document made for an earlier one follows that document (US-A12.38); everything else bills. A dry run (US-A12.20) decides the same way and writes nothing; it also asks the
 * period's key (`madeAlready`), which the real run does as it invokes the create.
 */
function decidePeriod(ctx: WorkspaceContext, row: ScheduleRow, period: string, dueOn: string, dryRun: boolean, today: string): PeriodDecision {
  // US-A12.21: the pending change applies from the first period that starts on or after its day, catch-ups
  // included, and is cleared. A line it writes is pinned, so `item_current` never overrides an agreed price.
  const dueChange = (): PendingChange | null => {
    const change = pendingChangeOf(row);
    return change !== null && period >= change.effectiveFrom ? change : null;
  };
  const apply = (change: PendingChange): void => {
    // D00 G1 v4.1 (E7): the change's lines are engine copies of its stored lines (stamp and price kept).
    const lines =
      change.lines !== undefined
        ? copiedTemplateLines(ctx, change.lines, row.currency).map((l) => (typeof l.itemId === 'string' ? { ...l, pricePinned: true } : l))
        : undefined;
    if (change.dueDays !== undefined) row.due_days = change.dueDays;
    if (change.dueDaysRule !== undefined) row.due_days_rule = change.dueDaysRule;
    // A rule stands beside days or not at all: the days may have been taken off after the change was planned.
    if (row.due_days === null) row.due_days_rule = null;
    if (change.notes !== undefined) row.notes = change.notes;
    if (change.customerReference !== undefined) row.customer_reference = change.customerReference;
    if (change.name !== undefined) row.name = change.name;
    if (change.autoIssue !== undefined) row.auto_issue = change.autoIssue ? 1 : 0;
    // Without issuing there is nothing to send.
    const stopsSending = row.auto_issue !== 1 && row.auto_send === 1;
    if (stopsSending) Object.assign(row, { auto_send: 0, auto_send_by: null });
    row.pending_change = null;
    if (!dryRun)
      ctx.store.db
        .prepare('UPDATE recurring_schedule SET due_days = ?, due_days_rule = ?, notes = ?, customer_reference = ?, name = ?, auto_issue = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(row.due_days, row.due_days_rule ?? null, row.notes, row.customer_reference ?? null, row.name, row.auto_issue, ctx.clock.now(), ctx.workspaceId, row.id);
    if (!dryRun && stopsSending) writeSend(ctx, row.id, { on: false });
    const json = writeTemplateLines(ctx, row.id, { ...(lines !== undefined ? { lines } : {}), pending: null }, undefined, !dryRun);
    if (json.lines_json !== undefined) row.lines_json = json.lines_json;
  };
  const planned = dueChange();
  let moved = false;
  if (planned !== null && dryRun) apply(planned);
  else if (planned !== null) {
    ctx.store.tx(() => {
      // D346: the whole row again, under the write lock: a cost centre replaced meanwhile, a change moved, taken back or
      // applied by another process. What is billed is one row as it stands, never some fields of now on others of before.
      if (!rereadSchedule(ctx, row) || row.next_run_date !== period) {
        moved = true;
        return;
      }
      const change = dueChange();
      if (change === null) return;
      apply(change);
      ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_pending_change_applied', actor: ctx.actor, at: ctx.clock.now() });
    });
  }
  if (moved) return { kind: 'again' };
  if (settledRow(ctx, row.id, period) !== undefined) return { kind: 'converge' };
  const request = skipRequestsOf(row).find((r) => r.period === period);
  if (request !== undefined) return { kind: 'skip', reason: request.reason, source: 'request' };
  const through = readJson<{ through: string; reason: string }>(row.skip_through);
  if (through !== null && dueOn <= through.through) return { kind: 'skip', reason: through.reason, source: 'resume' };
  // US-A12.38: what a made document covers was written with it. The Serie may bill more or fewer periods ahead by now.
  const cover = coverOf(ctx, row, period);
  if (cover !== undefined && cover.head !== period) {
    // Never issued from here: its own period is skipped, settled, or left behind by a new rhythm. A person has the draft.
    const status = cover.documentId === null ? null : documentStatus(ctx, cover.documentId);
    const outcome = status === null ? 'discarded' : status === 'draft' ? 'drafted' : 'issued';
    return { kind: 'follow', outcome, documentId: status === null ? null : cover.documentId, head: cover.head };
  }
  const ahead = aheadOf(ctx, row, period, cover);
  const note: Record<string, unknown> = {};
  const policy = getSetting<string>(ctx, 'recurring.unpaid_policy');
  if (policy === 'flag' || policy === 'pause') {
    const overdue = overdueOwnInvoices(ctx, row, today);
    if (overdue.length > 0) {
      if (policy === 'pause') return { kind: 'pause_unpaid', invoices: overdue };
      note.unpaidInvoices = overdue;
    }
  }
  return (dryRun ? madeAlready(ctx, row, period, ahead) : null) ?? { kind: 'bill', note, ahead };
}

/** What a dry run foresees for a period whose document was made already: gone, issued by a person, or a draft that waits. */
function madeAlready(ctx: WorkspaceContext, row: ScheduleRow, period: string, ahead: string[]): Extract<PeriodDecision, { kind: 'made' }> | null {
  const documentId = periodDocument(ctx, row.id, period);
  // A draft discarded before a restore has its rows and no key.
  if (documentId === undefined) return keptCover(ctx, row.id, period) === undefined ? null : { kind: 'made', fate: 'discarded', documentId: '', amountMinor: 0, ahead };
  const doc = ctx.store.db.prepare('SELECT type, status, subtotal_minor AS net FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | { type: string; status: string; net: number }
    | undefined;
  if (doc === undefined) return { kind: 'made', fate: 'discarded', documentId, amountMinor: 0, ahead };
  // Somebody else's document under the key: the run refuses it (`draft_diverged`), and there is no fate to foresee.
  if (doc.type !== 'invoice') return null;
  return { kind: 'made', fate: doc.status === 'draft' ? 'waiting' : 'issued', documentId, amountMinor: doc.net, ahead };
}

/** The periods the row of a draft that waits says it was made for, each with the end it had then. */
export function waitsForOf(note: string | null): { period: string; periodEnd: string }[] {
  const said = readJson<{ waitsFor?: { period: string; periodEnd: string }[] }>(note)?.waitsFor;
  return Array.isArray(said) ? said : [];
}

/**
 * US-A12.37: the periods an invoice that waited stands for, its first one apart. A period is on it while a line carries
 * a day of that period. Until a run has settled it, those stand beside them that the run would settle with it today
 * though no line names them (a person merged the lines, or took them out): nothing is billed for them any more.
 * Undefined where nothing waited under this period.
 */
export function periodsWaitingWith(ctx: WorkspaceContext, scheduleId: string, period: string): { documentId: string; periods: { period: string; periodEnd: string }[] } | undefined {
  const row = readSchedule(ctx, scheduleId);
  if (row === undefined) return undefined;
  const settled = settledRow(ctx, scheduleId, period) !== undefined;
  const rows = ctx.store.db
    .prepare(
      `SELECT document_id, note FROM recurring_run_log
        WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? AND document_id IS NOT NULL ORDER BY rowid`,
    )
    .all(ctx.workspaceId, scheduleId, period) as { document_id: string; note: string | null }[];
  const documentId = rows[0]?.document_id;
  if (documentId === undefined) return undefined;
  let made = rows.map((r) => waitsForOf(r.note)).find((w) => w.length > 0);
  // Settled without having waited: its run rows name every period.
  if (settled && made === undefined) return undefined;
  const days = (
    ctx.store.db.prepare('SELECT DISTINCT supply_date AS day FROM document_line WHERE workspace_id = ? AND document_id = ?').all(ctx.workspaceId, documentId) as { day: string | null }[]
  ).flatMap((l) => l.day ?? []);
  // The row says which periods the draft was made for, each with the end it had then. A row from before it said so is
  // read by the days on the lines.
  if (made === undefined) {
    made = [];
    let key = billedPeriodEnd(ctx, scheduleId, period, rows[0]?.note ?? null);
    while (key !== undefined && days.includes(key)) {
      const end = periodEndExclusive(row, key);
      if (end !== undefined) made.push({ period: key, periodEnd: end });
      key = end;
    }
  }
  const periods = made.filter((p) => p.period !== period && days.some((day) => p.period <= day && day < p.periodEnd));
  // Only while the run still comes to this invoice: a new rhythm, a skip or the end of the Serie passes it by.
  if (!settled && row.next_run_date === period && unbilledOutlook(ctx, scheduleId, period) !== 'never') {
    const change = pendingChangeOf(row);
    // The run applies a planned change first where it holds from this period on.
    const asRun = change !== null && change.effectiveFrom <= period ? { ...row, pending_change: null } : row;
    for (const key of aheadOf(ctx, asRun, period)) {
      const end = periodEndExclusive(row, key);
      if (end !== undefined && !periods.some((p) => p.period === key)) periods.push({ period: key, periodEnd: end });
    }
  }
  return { documentId, periods };
}

/**
 * D234 W5 (US-A12.38, row cyc-prebill): the periods after `period` one invoice bills ahead. None unless the workspace
 * turned `recurring.prebill` on and the Serie bills in advance with `prebillPeriods` above 1. The run stops before
 * the Serie's end day or last occurrence, a period already settled or on a document, a period a person chose to skip, and the period a
 * pending change applies from (that period bills at its own new terms), so no period is ever billed twice.
 */
function prebillAhead(ctx: WorkspaceContext, row: ScheduleRow, period: string): string[] {
  const n = row.prebill_periods ?? 1;
  if (n <= 1 || billingTimingOf(row) !== 'advance') return [];
  if (getSetting<string>(ctx, 'recurring.prebill') !== 'on') return [];
  const change = pendingChangeOf(row);
  const skips = new Set(skipRequestsOf(row).map((r) => r.period));
  const keys: string[] = [];
  let key = period;
  let done = row.occurrences_done + 1;
  while (keys.length < n - 1) {
    const next = periodEndExclusive(row, key);
    if (next === undefined) break;
    if (row.end_date !== null && next > row.end_date) break;
    if (row.max_occurrences !== null && done >= row.max_occurrences) break;
    if (change !== null && next >= change.effectiveFrom) break;
    if (skips.has(next) || settledRow(ctx, row.id, next) !== undefined || keptCover(ctx, row.id, next) !== undefined) break;
    keys.push(next);
    key = next;
    done += 1;
  }
  return keys;
}

/** Settle a skipped period and advance, in one transaction; a request is removed as it settles. */
function settleSkipped(ctx: WorkspaceContext, row: ScheduleRow, period: string, decision: Extract<PeriodDecision, { kind: 'skip' }>): void {
  try {
    ctx.store.tx(() => {
      insertRunRow(ctx, row, period, 'skipped', null, null, null, null, { reason: decision.reason, source: decision.source });
      advancePast(ctx, row, period, cursorMoved(ctx, row));
      if (decision.source === 'request') {
        const left = skipRequestsOf(row).filter((r) => r.period !== period);
        row.skip_requests = left.length > 0 ? JSON.stringify(left) : null;
        ctx.store.db.prepare('UPDATE recurring_schedule SET skip_requests = ? WHERE workspace_id = ? AND id = ?').run(row.skip_requests, ctx.workspaceId, row.id);
      }
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    convergePast(ctx, row, period);
  }
}

/** The row as it is stored now, every column of it. False: it is gone or no longer active, so nothing more is billed on it. */
function rereadSchedule(ctx: WorkspaceContext, row: ScheduleRow): boolean {
  const stored = readSchedule(ctx, row.id);
  if (stored === undefined) return false;
  Object.assign(row, stored);
  return row.status === 'active';
}

/** One schedule's share of the tick. Returns how many documents it generated. */
function tickSchedule(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  schedule: ScheduleRow,
  asOfDay: string,
  today: string,
  results: OccurrenceResult[],
  issue: RecurringIssueMode = 'schedule',
  dryRun = false,
): number {
  const row = { ...schedule };
  if (dryRun) lookInMemory(ctx, row);
  else settleOneOffs(ctx, row);
  let generated = 0;
  let settles = 0;
  while (settles < CATCH_UP_CAP) {
    // D346: every period is billed on the Serie as it stands when its turn comes. The tick took its rows at its start, and
    // a person or another process may have changed one since: its customer, its currency, its lines, a plan, its cadence.
    if (!dryRun && !rereadSchedule(ctx, row)) break;
    const period = row.next_run_date;
    // US-A12.7: the day the period may be billed (its own first day in advance, the next one in arrears).
    const dueOn = dueDayOf(row, period);
    if (dueOn === undefined) {
      if (!dryRun) endAtBound(ctx, row);
      break;
    }
    // The cursor governs HOW FAR the catch-up reaches, and only that (R1/F1).
    if (dueOn > asOfDay) break;
    // The C4 repair: the bound excludes the CURRENT occurrence too, not only the advance. Ending
    // here writes no run row: the log records occurrences, never the absence of one (R8).
    if (row.end_date !== null && period > row.end_date) {
      if (!dryRun) endAtBound(ctx, row);
      break;
    }
    if (row.max_occurrences !== null && row.occurrences_done >= row.max_occurrences) {
      if (!dryRun) endAtBound(ctx, row);
      break;
    }
    const decision = decidePeriod(ctx, row, period, dueOn, dryRun, today);
    if (decision.kind === 'again') continue;
    if (decision.kind === 'converge') {
      // Settled elsewhere (a skip, a crash-rewound cursor): advance without a second row (I3).
      if (dryRun) advanceInMemory(row, period);
      else convergePast(ctx, row, period);
      if (row.status !== 'active') break;
      continue;
    }
    if (decision.kind === 'pause_unpaid') {
      // US-A12.26: nothing is drafted; the Serie pauses and a person resumes it once paid (US-A12.18).
      if (!dryRun) {
        // K6-H1 (R35): judged on the row as it is now; a Serie already stopped (paused or ended) is left as it is.
        const paused = ctx.store.tx(() => {
          const live = liveScheduleStatus(ctx, row);
          if (live !== 'active') return false;
          moveStatus(ctx, { family: 'recurring_schedule', id: row.id, from: live, to: 'paused', set: { updated_at: ctx.clock.now() } });
          return true;
        });
        // K6R2-L3: the audit row and the result say what this tick did; a Serie it did not pause earns neither.
        if (!paused) break;
        ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_paused_unpaid', actor: ctx.actor, at: ctx.clock.now() });
      }
      results.push({ scheduleId: row.id, periodKey: period, outcome: 'paused_unpaid', dueOn, error: 'unpaid', ...(decision.invoices[0] !== undefined ? { documentId: decision.invoices[0] } : {}) });
      break;
    }
    if (decision.kind === 'skip') {
      if (dryRun) advanceInMemory(row, period);
      else settleSkipped(ctx, row, period, decision);
      results.push({ scheduleId: row.id, periodKey: period, outcome: 'skipped', dueOn, reason: decision.reason });
      settles += 1;
      if (row.status !== 'active') break;
      continue;
    }
    if (decision.kind === 'follow') {
      const { outcome, documentId, head } = decision;
      if (dryRun) advanceInMemory(row, period);
      else settleAndAdvance(ctx, row, period, { kind: 'settle', outcome, documentId, dueStamped: null, generatedDocument: false, note: { prebilledWith: head } });
      results.push({ scheduleId: row.id, periodKey: period, outcome, dueOn, ...(documentId !== null ? { documentId } : {}) });
      settles += 1;
      if (row.status !== 'active') break;
      continue;
    }
    if (decision.kind === 'made') {
      // Only a dry run is answered so: what the tick will find under the period's key, and settle without another invoice.
      const covered = decision.ahead;
      const waits = decision.fate === 'waiting';
      for (const key of waits ? [period] : [period, ...covered]) {
        results.push({
          scheduleId: row.id,
          periodKey: key,
          outcome: decision.fate === 'waiting' ? 'due' : decision.fate,
          dueOn: key === period ? dueOn : dueDayOf(row, key) ?? key,
          ...(decision.fate !== 'discarded' ? { documentId: decision.documentId } : {}),
          ...(waits ? { waiting: true, amountMinor: decision.amountMinor } : {}),
          ...(waits && covered.length > 0 ? { prebilledPeriods: [period, ...covered] } : {}),
        });
      }
      for (const key of [period, ...covered]) if (row.status === 'active') advanceInMemory(row, key);
      settles += 1;
      if (row.status !== 'active') break;
      continue;
    }
    if (dryRun) {
      const lines = itemPricedLines(ctx, row, withoutTemplateIds(readTemplateLines(row.lines_json)), {}, today);
      // D234 W6 (US-A12.38): the dry run lists what the tick does, one invoice for every period it bills ahead.
      const ahead = decision.ahead;
      const refused = [period, ...ahead].reduce<Result | null>((found, key) => found ?? vatChangeRefusal(ctx, row, key, period) ?? rateChangeRefusal(ctx, row, lines, key), null);
      if (refused !== null) {
        results.push({ scheduleId: row.id, periodKey: period, outcome: 'failed', dueOn, error: (refused as unknown as { error: string }).error });
        break;
      }
      results.push({
        scheduleId: row.id,
        periodKey: period,
        outcome: 'due',
        dueOn,
        amountMinor: netOf([...lines, ...billedOneOffs(freeOneOff(ctx, row).free)]) + ahead.length * netOf(lines),
        ...(ahead.length > 0 ? { prebilledPeriods: [period, ...ahead] } : {}),
      });
      // The free one-off lines go with the first invoice only (US-A12.10).
      giveInMemory(ctx, row);
      advanceInMemory(row, period);
      for (const key of ahead) {
        if (row.status !== 'active') break;
        advanceInMemory(row, key);
      }
      settles += 1;
      if (row.status !== 'active') break;
      continue;
    }
    // D234 W5 (US-A12.38): the periods this invoice bills ahead (none unless `recurring.prebill` is on).
    const ahead = decision.ahead;
    const held = issue === 'asked' && row.auto_issue === 1 && !mayIssueAlone(ctx, row);
    const step = runOccurrence(ctx, invoke, row, period, today, held ? 'never' : issue, held ? { ...decision.note, held: 'nobody_asked' } : decision.note, ahead);
    if (step.kind === 'settle') {
      const toSend = settleAndAdvance(ctx, row, period, step, ahead);
      const mail =
        toSend && step.documentId !== null
          ? sendPlanned(ctx, invoke, row, { period, documentId: step.documentId, basis: (step.note as { sends: SendBasis }).sends, held: sendHeldInRun(ctx, row, step, dueOn, today, issue) })
          : null;
      for (const key of [period, ...ahead]) {
        results.push({
          scheduleId: row.id,
          periodKey: key,
          outcome: step.outcome,
          dueOn: key === period ? dueOn : dueDayOf(row, key) ?? key,
          ...(step.documentId !== null ? { documentId: step.documentId } : {}),
          ...(mail === null ? {} : mail.sent ? { sent: true } : { sent: false, sendError: mail.error }),
        });
      }
      settles += 1;
      if (step.generatedDocument) generated += 1;
      if (row.status !== 'active') break;
    } else {
      results.push({
        scheduleId: row.id,
        periodKey: period,
        outcome: step.outcome,
        dueOn,
        ...(step.documentId !== null ? { documentId: step.documentId } : {}),
        ...(step.error !== null ? { error: step.error } : {}),
      });
      // An open observation freezes THIS schedule's cursor for this tick, and nothing else (I3).
      break;
    }
  }
  return generated;
}

/**
 * US-A12.22: on its date the clause proposes the new price (a Pendenz to confirm); it never applies by itself.
 * `percent` proposes each line Rappen-rounded; `lik` waits for the person to type the two index values.
 */
function armIndexProposals(ctx: WorkspaceContext, today: string): void {
  const rows = ctx.store.db
    .prepare("SELECT * FROM recurring_schedule WHERE workspace_id = ? AND status = 'active' AND indexation IS NOT NULL AND index_proposal IS NULL")
    .all(ctx.workspaceId) as ScheduleRow[];
  for (const row of rows) {
    const clause = indexationOf(row);
    if (clause === null || clause.indexDate > today) continue;
    const proposal: Record<string, unknown> = { indexDate: clause.indexDate, kind: clause.kind };
    if (clause.kind === 'percent') {
      let num = 10000 + (clause.percentBp ?? 0);
      if (num < 10000 && clause.bothWays !== true) num = 10000;
      proposal.lines = readTemplateLines(row.lines_json).map((l) => ({ description: l.description ?? null, from: l.unitPriceMinor, to: indexedPrice(l.unitPriceMinor, num, 10000) }));
    } else {
      proposal.needsIndexValues = true;
    }
    ctx.store.db.prepare('UPDATE recurring_schedule SET index_proposal = ? WHERE workspace_id = ? AND id = ?').run(JSON.stringify(proposal), ctx.workspaceId, row.id);
  }
}

/** US-A12.18: a Serie paused until a day resumes by itself on it, with the workspace's choice (`ask` bills). */
function resumeDuePauses(ctx: WorkspaceContext, today: string): void {
  const rows = ctx.store.db
    .prepare("SELECT * FROM recurring_schedule WHERE workspace_id = ? AND status = 'paused' AND resume_on IS NOT NULL AND resume_on <= ?")
    .all(ctx.workspaceId, today) as ScheduleRow[];
  const missed: ResumeMissed = getSetting<string>(ctx, 'recurring.resume_missed') === 'skip' ? 'skip' : 'bill';
  for (const row of rows) applyResume(ctx, row, missed, missed === 'skip' ? 'resume_on_skip' : null, today);
}

/**
 * `runDueRecurring`: settle every due period of every active schedule at `asOf`.
 *
 * SELF-KEYED (the `run_due_automations` exemption): every occurrence derives its own key from
 * `(scheduleId, periodKey)` for the verbs it invokes, and the partial UNIQUE index refuses a second
 * settle of the same period, so a replayed tick produces nothing twice no matter what the caller
 * passes. An idempotencyKey would key the TICK, which is not the thing that must not repeat.
 *
 * D234 W2 (US-A12.20): `until` bills everything due up to a day (at most one month ahead of today), `dryRun` lists
 * it through the same code path and writes nothing, and an `until` run above `recurring.batch_warn_count` periods
 * asks `needs_confirmation` first unless `confirm` is set.
 */
export function runDueRecurring(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  input: { asOf?: string; issue?: RecurringIssueMode; until?: string; dryRun?: boolean; confirm?: boolean; scheduleIds?: string[] } = {},
): Result {
  const now = ctx.clock.now();
  // D254 book's day (owner, 09.12.2026): ONE today for the whole tick, cut in the book's `time.zone`. A caller's
  // `asOf` instant is cut in the same zone; a bare YYYY-MM-DD stays as given (`dayInZone` passes it through).
  const today = bookDay(ctx, now);
  const asOfRaw = typeof input.asOf === 'string' && input.asOf.length > 0 ? input.asOf : now;
  // Critic r1 minor 2: an instant without an offset ('2027-01-01T00:30') would be read in the HOST's zone by
  // Date.parse, neither UTC nor the book's; it is refused. A bare day, or an instant with Z or +hh:mm, is accepted.
  if (asOfRaw.length > 10 && !INSTANT_WITH_OFFSET.test(asOfRaw)) return err('invalid_input', { field: 'asOf', reason: 'instant_without_offset' });
  let asOfDay = bookDay(ctx, asOfRaw);
  if (!isIsoDate(asOfDay)) return err('invalid_input', { field: 'asOf' });
  // The injected clock decides what is due, never the caller (the G01 tick's rule): a past asOf is
  // legal (catch up only this far), a future one is refused rather than silently clamped.
  if (asOfDay > today) return err('as_of_in_future', { asOf: asOfRaw, now });
  const dryRun = input.dryRun === true;
  if (input.until !== undefined) {
    if (!isIsoDate(input.until)) return err('invalid_input', { field: 'until' });
    if (input.until > addMonths(today, 1)) return err('invalid_input', { field: 'until', reason: 'beyond_one_period' });
    asOfDay = input.until;
  }
  if (input.scheduleIds !== undefined && (!Array.isArray(input.scheduleIds) || input.scheduleIds.some((id) => typeof id !== 'string'))) {
    return err('invalid_input', { field: 'scheduleIds' });
  }
  const only = input.scheduleIds !== undefined ? new Set(input.scheduleIds) : null;

  if (input.until !== undefined && !dryRun && input.confirm !== true) {
    const preview = runDueRecurring(ctx, invoke, { ...input, dryRun: true });
    if (!preview.ok) return preview;
    const count = (preview as unknown as { results: OccurrenceResult[] }).results.filter((r) => r.outcome === 'due').length;
    const limit = getSetting<number>(ctx, 'recurring.batch_warn_count');
    if (count > limit) return err('needs_confirmation', { field: 'confirm', count, limit });
  }

  if (!dryRun) {
    resumeDuePauses(ctx, today);
    armIndexProposals(ctx, today);
  }

  const schedules = (
    ctx.store.db
      .prepare(
        `SELECT * FROM recurring_schedule
          WHERE workspace_id = ? AND status = 'active' AND next_run_date <= ?
          ORDER BY created_at, rowid`,
      )
      .all(ctx.workspaceId, asOfDay) as ScheduleRow[]
  ).filter((s) => only === null || only.has(s.id));

  const results: OccurrenceResult[] = [];
  let generated = 0;
  for (const schedule of schedules) {
    // INVARIANT I3: one poisoned schedule never stops a sibling or the verb. Anything thrown inside
    // becomes that schedule's own failed observation, and the loop keeps going.
    try {
      generated += tickSchedule(ctx, invoke, schedule, asOfDay, today, results, input.issue ?? 'schedule', dryRun);
    } catch (e) {
      // The throw path reports like every handled refusal does (critic X1b): a STABLE code, never
      // the exception's own message (`schema.ts`: "never a stack trace"), and a failed run row, so
      // the C5 list signal shows the poison instead of the last good outcome. The cursor is re-read
      // because the throw may have landed after earlier periods settled in this same tick.
      void e;
      const cursor = ctx.store.db
        .prepare('SELECT next_run_date FROM recurring_schedule WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, schedule.id) as { next_run_date: string } | undefined;
      const period = cursor?.next_run_date ?? schedule.next_run_date;
      if (!dryRun) {
        try {
          insertRunRow(ctx, schedule, period, 'failed', null, 'unexpected_error', null);
        } catch {
          // Even the observation failing must not take the sibling schedules with it (I3): the
          // results row below still carries the fact.
        }
      }
      results.push({
        scheduleId: schedule.id,
        periodKey: period,
        outcome: 'failed',
        error: 'unexpected_error',
      });
    }
  }
  return ok({ asOf: asOfDay, generated, results, ...(dryRun ? { dryRun: true, totalMinor: results.reduce((n, r) => n + (r.amountMinor ?? 0), 0) } : {}) });
}

/** D343: what the draft's answer says about its customer (late, over the limit), for the run row. */
function customerWarnings(created: unknown): { code: string }[] {
  const all = (created as { warnings?: unknown }).warnings;
  return Array.isArray(all) ? (all as { code: string }[]).filter((w) => String(w?.code).startsWith('customer_')) : [];
}
