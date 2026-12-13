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

import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { ActionInvoker } from '../automation/fire.js';
import { applySavedView } from '../customization/views.js';
// D232 S3a, US-A10.7: the one sales-line direction rule, applied to the template before it is stored.
import { refuseWrongVatDirection } from '../sales/lineGuards.js';
import { contactPrefillTaxCode, fillGeneratedLineTaxCodes, hasTaxCode, lineSupplyKind, refuseMissingGeneratedTaxCode } from '../vat/generatedLineTax.js';
import { getSetting } from '../settings/settings.js';
import { previewLineFill } from '../sales/lineFill.js';
import { ISSUE_DAY } from '../sales/document.js';
import { computeLineTax } from '../vat/applyVat.js';
import { listOpenItems } from '../debtors/openItems.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { mandateLang, periodLabel, type MandateLang } from '../retainers/lineText.js';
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
  nextOccurrenceAfter,
  type SeriesShape,
} from './dates.js';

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
  interval: string;
  custom_days: number | null;
  anchor_date: string;
  next_run_date: string;
  end_date: string | null;
  max_occurrences: number | null;
  occurrences_done: number;
  auto_issue: number;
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
  itemId?: string | null;
  description?: string | null;
  quantityMilli?: number;
  unitPriceMinor: number;
  taxCode?: string | null;
  /**
   * D234 W2 (US-A12.9): set by the tick on a line a pending change wrote, so `recurring.item_price` =
   * `item_current` never overrides an agreed price. Never taken from a caller (the whitelist drops it there).
   */
  pricePinned?: boolean;
  /** D234 W3 (US-A12.12): the line's unit ("Monat"), Verkauf's line unit name; the item's unit when filled. */
  unit?: string | null;
  /**
   * D234 W3 (US-A12.12): the caller's explicit fill act (the Studio item picker). Read once at save through
   * Artikel's one filler (preview mode, no stamp) and never stored: the template keeps the filled values.
   */
  fillFromItem?: boolean;
}

export interface CreateRecurringScheduleInput {
  name?: string;
  contactId?: string;
  lines?: RecurringLineInput[];
  templateDocumentId?: string;
  currency?: string;
  notes?: string;
  dueDays?: number;
  interval: string;
  customDays?: number;
  anchorDate: string;
  endDate?: string;
  maxOccurrences?: number;
  autoIssue?: boolean;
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
  dueDays?: number | null;
  interval?: string;
  customDays?: number | null;
  anchorDate?: string;
  endDate?: string | null;
  maxOccurrences?: number | null;
  autoIssue?: boolean;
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
  notes?: string | null;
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
function nextOnlyOf(row: Pick<ScheduleRow, 'next_only'>): RecurringLineInput[] {
  const list = readJson<RecurringLineInput[]>(row.next_only);
  return Array.isArray(list) ? list : [];
}

/** The first day after `period` (its exclusive end), or undefined past the walk's bound. */
function periodEndExclusive(row: ScheduleRow, period: string): string | undefined {
  return nextOccurrenceAfter(row.anchor_date, row.interval as RecurringInterval, row.custom_days, period, shapeOf(row));
}

/**
 * D234 W3: a Serie's period, first day and exclusive end, read for the year-end proposal (US-A12.37) and the
 * preview (US-A12.27). Undefined for a Serie not in this workspace (§H-TENANT) or past its walk's bound.
 */
export function schedulePeriodEnd(ctx: WorkspaceContext, scheduleId: string, period: string): string | undefined {
  const row = readSchedule(ctx, scheduleId);
  return row === undefined ? undefined : periodEndExclusive(row, period);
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

function mapSchedule(row: ScheduleRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    contactId: row.contact_id,
    lines: readTemplateLines(row.lines_json),
    currency: row.currency,
    notes: row.notes,
    dueDays: row.due_days,
    interval: row.interval,
    customDays: row.custom_days,
    anchorDate: row.anchor_date,
    nextRunDate: row.next_run_date,
    endDate: row.end_date,
    maxOccurrences: row.max_occurrences,
    occurrencesDone: row.occurrences_done,
    autoIssue: row.auto_issue === 1,
    status: row.status,
    billingTiming: billingTimingOf(row),
    intervalCount: shapeOf(row).count,
    monthlyRule: shapeOf(row).rule,
    pendingChange: pendingChangeOf(row),
    resumeOn: row.resume_on ?? null,
    skipRequests: skipRequestsOf(row).map((r) => ({ period: r.period, reason: r.reason })),
    nextOnly: nextOnlyOf(row),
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
    for (const field of ['itemId', 'description', 'taxCode'] as const) {
      if (line[field] !== undefined && line[field] !== null && typeof line[field] !== 'string') {
        return { ok: false, result: err('invalid_input', { field, position }) };
      }
    }
    const normalized: RecurringLineInput = { unitPriceMinor: priceAbsent ? (undefined as unknown as number) : (line.unitPriceMinor as number) };
    if (typeof line.itemId === 'string') normalized.itemId = line.itemId;
    if (typeof line.description === 'string') normalized.description = line.description;
    if (typeof line.quantityMilli === 'number') normalized.quantityMilli = line.quantityMilli;
    if (typeof line.taxCode === 'string') normalized.taxCode = line.taxCode;
    if (typeof line.unit === 'string' && line.unit.trim().length > 0) normalized.unit = line.unit.trim();
    if (fill) normalized.fillFromItem = true;
    if (keepPin && line.pricePinned === true) normalized.pricePinned = true;
    lines.push(normalized);
  }
  return { ok: true, lines };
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

export function createRecurringSchedule(
  ctx: WorkspaceContext,
  input: CreateRecurringScheduleInput,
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
  let currency: string | null = typeof input.currency === 'string' ? input.currency : null;
  let notes: string | null = typeof input.notes === 'string' ? input.notes : null;

  if (typeof input.templateDocumentId === 'string') {
    // §H-TENANT: a foreign and a nonexistent template document earn the SAME rejection, so an id
    // can never be probed across tenants (critic probe C12).
    const doc = ctx.store.db
      .prepare('SELECT id, type, contact_id, currency, notes FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.templateDocumentId) as
      | { id: string; type: string; contact_id: string | null; currency: string; notes: string | null }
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
    notes = notes ?? doc.notes;
    if (rawLines === undefined) {
      // The snapshot copies the whitelist keys ONLY. A real document line may carry a
      // `supply_date`; the template must not (critic probe R2: three invoices for three service
      // months must never claim one frozen Leistungsdatum).
      rawLines = (
        ctx.store.db
          .prepare(
            'SELECT item_id, description, quantity_milli, unit_price_minor, tax_code FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position',
          )
          .all(ctx.workspaceId, doc.id) as {
          item_id: string | null;
          description: string | null;
          quantity_milli: number;
          unit_price_minor: number;
          tax_code: string | null;
        }[]
      ).map((l) => ({
        ...(l.item_id !== null ? { itemId: l.item_id } : {}),
        ...(l.description !== null ? { description: l.description } : {}),
        quantityMilli: l.quantity_milli,
        unitPriceMinor: l.unit_price_minor,
        ...(l.tax_code !== null ? { taxCode: l.tax_code } : {}),
      }));
    }
  }

  if (contactId === null || !contactExists(ctx, contactId)) return err('needs_customer');
  // D234 W3 (US-A12.13): only a currency the workspace keeps.
  const currencyRefused = refuseUnkeptCurrency(ctx, currency);
  if (currencyRefused !== null) return currencyRefused;
  const normalized = normalizeTemplateLines(rawLines, false, false, true);
  if (!normalized.ok) return normalized.result;
  // D234 W3 (US-A12.11, US-A12.12): the customer's prefill, the item checked and, when asked, filled.
  const prepared = preparedLines(ctx, normalized.lines, { contactId, currency }, 'lines');
  if (!prepared.ok) return prepared.result;
  // D234 W0 (US-A12.5): the one generated-line chokepoint. In a VAT-registered book a line with an
  // item and no code takes the item's code, and a line still without one is refused here, at save.
  const templateLines = fillGeneratedLineTaxCodes(ctx, prepared.lines);
  const missingCode = refuseMissingGeneratedTaxCode(ctx, templateLines, (n) => `lines[${n}].taxCode`);
  if (missingCode !== null) return missingCode;
  const direction = refuseWrongVatDirection(ctx, templateLines);
  if (direction !== null) return direction;
  const resolvedContactId = contactId;

  const run = (): Result => {
    const id = ctx.ids.next('rsched');
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO recurring_schedule
           (id, workspace_id, name, contact_id, lines_json, currency, notes, due_days, interval,
            custom_days, anchor_date, next_run_date, end_date, max_occurrences, occurrences_done,
            auto_issue, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        typeof input.name === 'string' ? input.name : null,
        resolvedContactId,
        JSON.stringify(templateLines),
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
        at,
        at,
      );
    ctx.store.db
      .prepare('UPDATE recurring_schedule SET billing_timing = ?, interval_count = ?, monthly_rule = ? WHERE workspace_id = ? AND id = ?')
      .run(billingTiming, cadence.cadence.intervalCount, cadence.cadence.monthlyRule, ctx.workspaceId, id);
    writeContract(ctx, id, contract.value);
    writePrebill(ctx, id, prebill.value);
    recordHistory(ctx, id, 'recurring_schedule_created');
    return ok({ schedule: mapSchedule(readSchedule(ctx, id) as ScheduleRow) });
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'create_recurring_schedule', run);
  }
  return ctx.store.tx(run);
}

// --- updateRecurringSchedule -------------------------------------------------------------------

/** The patch keys a pending change (US-A12.21) may carry: positions and terms, never the cadence. */
const PENDING_CHANGE_KEYS: ReadonlySet<string> = new Set(['lines', 'dueDays', 'notes', 'name', 'autoIssue']);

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
        const filled = previewLineFill(
          ctx,
          {
            itemId: line.itemId,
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
        if ((typeof line.unit !== 'string' || line.unit.length === 0) && typeof item.unit === 'string' && item.unit.length > 0) line.unit = item.unit;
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

/** Validate positions through the whitelist and the one generated-line chokepoint (US-A12.5). */
function checkedLines(
  ctx: WorkspaceContext,
  raw: unknown,
  field: string,
  allowEmpty = false,
  scope: LineScope = { contactId: null, currency: null },
): { ok: true; lines: RecurringLineInput[] } | { ok: false; result: Result } {
  const normalized = normalizeTemplateLines(raw, false, allowEmpty, true);
  if (!normalized.ok) return normalized;
  const prepared = preparedLines(ctx, normalized.lines, scope, field);
  if (!prepared.ok) return prepared;
  const filled = fillGeneratedLineTaxCodes(ctx, prepared.lines);
  const missingCode = refuseMissingGeneratedTaxCode(ctx, filled, (n) => `${field}[${n}].taxCode`);
  if (missingCode !== null) return { ok: false, result: missingCode };
  const direction = refuseWrongVatDirection(ctx, filled);
  if (direction !== null) return { ok: false, result: direction };
  return { ok: true, lines: filled };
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
  /** D234 W2 (US-A12.22): confirm the waiting index adjustment; with `lik` the two index values. */
  confirmIndex?: { likFrom?: unknown; likTo?: unknown };
}

export function updateRecurringSchedule(ctx: WorkspaceContext, input: UpdateRecurringScheduleInput): Result {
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
      const checked = checkedLines(ctx, patch.lines, 'lines', false, lineScope);
      if (!checked.ok) return checked.result;
      change.lines = checked.lines;
    }
    if (patch.dueDays !== undefined) {
      if (patch.dueDays !== null && (!Number.isInteger(patch.dueDays) || (patch.dueDays as number) < 0)) return err('invalid_input', { field: 'dueDays' });
      change.dueDays = patch.dueDays;
    }
    if (patch.notes !== undefined) change.notes = patch.notes;
    if (patch.name !== undefined) change.name = patch.name;
    if (patch.autoIssue !== undefined) change.autoIssue = patch.autoIssue === true;
    return ctx.store.tx(() => {
      ctx.store.db
        .prepare('UPDATE recurring_schedule SET pending_change = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(JSON.stringify(change), ctx.clock.now(), ctx.workspaceId, row.id);
      recordHistory(ctx, row.id, 'recurring_change_planned');
      return ok({ schedule: mapSchedule(readSchedule(ctx, row.id) as ScheduleRow), pendingChange: change });
    });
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
  let linesJson: string | undefined;
  if (patch.lines !== undefined) {
    // D234 W0 (US-A12.5): the same chokepoint as create.
    const checked = checkedLines(ctx, patch.lines, 'lines', false, lineScope);
    if (!checked.ok) return checked.result;
    linesJson = JSON.stringify(checked.lines);
  }

  // D234 W2 (US-A12.21): an introductory price. The given lines bill now, and the stored lines (the full price)
  // come back as the one pending change after `periods` periods.
  let pendingJson: string | null | undefined;
  if (input.introductory !== undefined) {
    if (patch.lines !== undefined) return err('invalid_input', { field: 'introductory', reason: 'lines_twice' });
    const periods = input.introductory?.periods;
    if (!Number.isInteger(periods) || (periods as number) < 1 || (periods as number) > 120) {
      return err('invalid_input', { field: 'introductory.periods' });
    }
    if (pendingChangeOf(row) !== null) return err('invalid_state', { field: 'introductory', reason: 'pending_change_exists' });
    const checked = checkedLines(ctx, input.introductory?.lines, 'introductory.lines', false, lineScope);
    if (!checked.ok) return checked.result;
    const from = occurrenceFrom(row, row.next_run_date, periods as number);
    if (from === undefined) return err('invalid_input', { field: 'introductory.periods' });
    linesJson = JSON.stringify(checked.lines);
    pendingJson = JSON.stringify({ effectiveFrom: from, lines: readTemplateLines(row.lines_json) } satisfies PendingChange);
  }
  if (input.cancelPendingChange === true) {
    if (pendingJson !== undefined) return err('invalid_input', { field: 'cancelPendingChange' });
    pendingJson = null;
  }

  // D234 W2 (US-A12.10): the one-off lines of the next billed period.
  let nextOnlyJson: string | null | undefined;
  if (input.nextOnly !== undefined) {
    const checked = checkedLines(ctx, input.nextOnly, 'nextOnly', true, lineScope);
    if (!checked.ok) return checked.result;
    nextOnlyJson = checked.lines.length === 0 ? null : JSON.stringify(checked.lines);
  }

  // D234 W2 (US-A12.22): confirming the waiting index adjustment writes the pending change from the next period
  // and moves the clause on by one year. Nothing applies unconfirmed.
  let indexJson: string | null | undefined = indexation.value === undefined ? undefined : indexation.value === null ? null : JSON.stringify(indexation.value);
  let proposalJson: string | null | undefined;
  if (input.confirmIndex !== undefined) {
    const clause = indexationOf(row);
    const proposal = readJson<{ indexDate: string; kind: string }>(row.index_proposal);
    if (clause === null || proposal === null) return err('invalid_state', { field: 'confirmIndex', reason: 'no_index_due' });
    if (pendingChangeOf(row) !== null || pendingJson !== undefined) return err('invalid_state', { field: 'confirmIndex', reason: 'pending_change_exists' });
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
      const lines = readTemplateLines(row.lines_json).map((l) => ({ ...l, unitPriceMinor: indexedPrice(l.unitPriceMinor, num, den), pricePinned: true }));
      pendingJson = JSON.stringify({ effectiveFrom: base, lines } satisfies PendingChange);
    }
    indexJson = JSON.stringify({ ...clause, indexDate: addMonths(clause.indexDate, 12) } satisfies Indexation);
    proposalJson = null;
  }

  // A cadence change restarts the series from the new anchor at the next occurrence on or after
  // TODAY (the injected clock, never the caller's word). Settled periods stay settled: the run log
  // and the memos remember them whatever the cursor does.
  const cadenceChanged =
    patch.interval !== undefined ||
    patch.customDays !== undefined ||
    patch.anchorDate !== undefined ||
    patch.intervalCount !== undefined ||
    patch.monthlyRule !== undefined;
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

  return ctx.store.tx(() => {
    ctx.store.db
      .prepare(
        `UPDATE recurring_schedule
            SET name = ?, contact_id = ?, lines_json = ?, currency = ?, notes = ?, due_days = ?,
                interval = ?, custom_days = ?, anchor_date = ?, next_run_date = ?, end_date = ?,
                max_occurrences = ?, auto_issue = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        patch.name !== undefined ? patch.name : row.name,
        patch.contactId !== undefined ? patch.contactId : row.contact_id,
        linesJson !== undefined ? linesJson : row.lines_json,
        patch.currency !== undefined ? patch.currency : row.currency,
        patch.notes !== undefined ? patch.notes : row.notes,
        cadence.cadence.dueDays,
        cadence.cadence.interval,
        cadence.cadence.customDays,
        cadence.cadence.anchorDate,
        nextRunDate,
        cadence.cadence.endDate,
        cadence.cadence.maxOccurrences,
        patch.autoIssue !== undefined ? (patch.autoIssue === true ? 1 : 0) : row.auto_issue,
        ctx.clock.now(),
        ctx.workspaceId,
        input.scheduleId,
      );
    // D234 W2: the additive columns, each written only when the call names it.
    ctx.store.db
      .prepare(
        `UPDATE recurring_schedule
            SET billing_timing = ?, interval_count = ?, monthly_rule = ?, pending_change = ?, next_only = ?,
                indexation = ?, index_proposal = ?
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(
        patch.billingTiming !== undefined ? patch.billingTiming : row.billing_timing ?? null,
        cadence.cadence.intervalCount,
        cadence.cadence.monthlyRule,
        pendingJson !== undefined ? pendingJson : row.pending_change ?? null,
        nextOnlyJson !== undefined ? nextOnlyJson : row.next_only ?? null,
        indexJson !== undefined ? indexJson : row.indexation ?? null,
        proposalJson !== undefined ? proposalJson : indexJson === null ? null : row.index_proposal ?? null,
        ctx.workspaceId,
        input.scheduleId,
      );
    writeContract(ctx, input.scheduleId, contract.value);
    writePrebill(ctx, input.scheduleId, prebill.value);
    // D234 W4 (US-A12.23): who changed the Serie and when, the kind of change named by the action.
    recordHistory(
      ctx,
      input.scheduleId,
      input.confirmIndex !== undefined ? 'recurring_index_confirmed' : input.introductory !== undefined ? 'recurring_change_planned' : 'recurring_schedule_updated',
    );
    return ok({ schedule: mapSchedule(readSchedule(ctx, input.scheduleId) as ScheduleRow) });
  });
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
      ctx.store.db
        .prepare('UPDATE recurring_schedule SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(status, ctx.clock.now(), ctx.workspaceId, scheduleId);
      recordHistory(ctx, scheduleId, status === 'paused' ? 'recurring_schedule_paused' : status === 'ended' ? 'recurring_schedule_ended' : 'recurring_schedule_resumed');
    });
  }
  return ok({ schedule: mapSchedule(readSchedule(ctx, scheduleId) as ScheduleRow) });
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
  return ok({ schedule: mapSchedule(readSchedule(ctx, input.scheduleId) as ScheduleRow) });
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
  ctx.store.db
    .prepare("UPDATE recurring_schedule SET status = 'active', resume_on = NULL, skip_through = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
    .run(missed === 'skip' ? JSON.stringify({ through: today, reason: reason ?? 'resume_skip' }) : null, ctx.clock.now(), ctx.workspaceId, row.id);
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
      applyResume(ctx, row, missed, reason.length > 0 ? reason : null, today);
      recordHistory(ctx, row.id, 'recurring_schedule_resumed');
      if (differs) {
        ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_resume_missed_override', actor: ctx.actor, at: ctx.clock.now() });
      }
    });
  }
  return ok({
    schedule: mapSchedule(readSchedule(ctx, input.scheduleId) as ScheduleRow),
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
      return ok({ schedule: mapSchedule(readSchedule(ctx, input.scheduleId) as ScheduleRow) });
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
    // A period with a waiting draft is skipped by cancelling that draft (A12 §4b), never by a second row.
    const waiting = ctx.store.db
      .prepare(
        `SELECT r.document_id AS id FROM recurring_run_log r JOIN document d ON d.id = r.document_id AND d.workspace_id = r.workspace_id
          WHERE r.workspace_id = ? AND r.schedule_id = ? AND r.period_key = ? AND d.status = 'draft' LIMIT 1`,
      )
      .get(ctx.workspaceId, row.id, period) as { id: string } | undefined;
    if (waiting !== undefined) return err('invalid_state', { field: 'period', reason: 'draft_waiting', documentId: waiting.id, wayOut: 'cancel_document' });
    const next = [...requests, { period, reason, by: ctx.actor, at: ctx.clock.now() }].sort((a, b) => (a.period < b.period ? -1 : 1));
    ctx.store.db
      .prepare('UPDATE recurring_schedule SET skip_requests = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(JSON.stringify(next), ctx.clock.now(), ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_period_skipped', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ schedule: mapSchedule(readSchedule(ctx, row.id) as ScheduleRow), skip: { period, reason } });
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
  return ok({ schedules: kept.map(mapSchedule) });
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
  return ok({
    schedule: mapSchedule(row),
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
    lines: readTemplateLines(source.lines_json).map(({ pricePinned: _pin, ...l }) => l),
    ...(source.currency !== null ? { currency: source.currency } : {}),
    ...(source.notes !== null ? { notes: source.notes } : {}),
    ...(source.due_days !== null ? { dueDays: source.due_days } : {}),
    interval: source.interval,
    ...(source.custom_days !== null ? { customDays: source.custom_days } : {}),
    anchorDate,
    autoIssue: false,
    billingTiming: billingTimingOf(source),
    ...(source.interval_count !== null && source.interval_count !== undefined ? { intervalCount: source.interval_count } : {}),
    ...(source.monthly_rule !== null && source.monthly_rule !== undefined ? { monthlyRule: source.monthly_rule } : {}),
    idempotencyKey: input.idempotencyKey as string,
  });
  if (!created.ok) return created;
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
  const ran = ctx.store.db.prepare('SELECT 1 AS one FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ? LIMIT 1').get(ctx.workspaceId, row.id);
  if (ran !== undefined) return err('invalid_state', { scheduleId: row.id, reason: 'has_runs', wayOut: 'end_recurring_schedule' });
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delete_recurring_schedule', () => {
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
  outcome: 'due' | 'skipped' | 'refused' | 'paused_unpaid';
  amountMinor?: number;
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

interface WalkedRun extends UpcomingRun {
  lines?: (RecurringLineInput & { supplyDate?: string })[];
}

/**
 * Walk the next `count` periods of a Serie the way the tick decides them, on a COPY of the row and with no write
 * (`decidePeriod` in its dry-run mode): a pending change, a skip request, a resume skip, the unpaid pause and the
 * item price apply in the run they affect; a line without its VAT code in a registered book is the tick's refusal.
 */
function walkRuns(ctx: WorkspaceContext, schedule: ScheduleRow, count: number, today: string): WalkedRun[] {
  const row = { ...schedule };
  const out: WalkedRun[] = [];
  if (row.status === 'ended') return out;
  const wordsMode = getSetting<string>(ctx, 'recurring.line_period_text');
  const lang = contactLangOf(ctx, row.contact_id);
  for (let guard = 0; out.length < count && guard < count * 4 + 8; guard += 1) {
    const period = row.next_run_date;
    const dueOn = dueDayOf(row, period);
    if (dueOn === undefined) break;
    if (row.end_date !== null && period > row.end_date) break;
    if (row.max_occurrences !== null && row.occurrences_done >= row.max_occurrences) break;
    const changeBefore = row.pending_change ?? null;
    const decision = decidePeriod(ctx, row, period, dueOn, true, today);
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
    const words = wordsMode === 'off' ? null : periodWords(row, period, lang, wordsMode);
    const priced = itemPricedLines(ctx, row, readTemplateLines(row.lines_json), {}, today);
    const lines: (RecurringLineInput & { supplyDate?: string })[] = [
      ...priced.map((l) => ({ ...l, description: withPeriod(l.description, words) ?? null, supplyDate: period })),
      ...nextOnlyOf(row).map((l) => ({ ...l, supplyDate: period })),
    ].map(({ pricePinned: _pin, fillFromItem: _fill, ...l }) => l);
    const missing = refuseMissingGeneratedTaxCode(ctx, lines, (n) => `lines[${n}].taxCode`);
    if (missing !== null) {
      out.push({ periodKey: period, dueOn, outcome: 'refused', error: (missing as unknown as { error: string }).error, periodText: words, ...changeApplies });
      row.next_only = null;
      advanceInMemory(row, period);
      if (row.status === 'ended') break;
      continue;
    }
    // D234 W6 (US-A12.38): the periods this invoice bills ahead, through the tick's own `prebillAhead` (a read): each
    // adds its template lines with its own period words and Leistungsdatum, and the walk steps past it.
    const ahead = prebillAhead(ctx, row, period);
    for (const key of ahead) {
      const aheadWords = wordsMode === 'off' ? null : periodWords(row, key, lang, wordsMode);
      for (const { pricePinned: _pin, fillFromItem: _fill, ...l } of priced) lines.push({ ...l, description: withPeriod(l.description, aheadWords) ?? null, supplyDate: key });
    }
    out.push({
      periodKey: period,
      dueOn,
      outcome: 'due',
      amountMinor: netOf(lines),
      periodText: words,
      lines,
      ...changeApplies,
      ...(ahead.length > 0 ? { prebilledPeriods: [period, ...ahead] } : {}),
    });
    row.next_only = null;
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
  return walkRuns(ctx, row, count, bookDay(ctx)).map(({ lines: _lines, ...r }) => r);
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
  const next = runs.find((r) => r.outcome === 'due' || r.outcome === 'refused' || r.outcome === 'paused_unpaid');
  if (next === undefined) return err('invalid_state', { scheduleId: row.id, reason: 'no_coming_run' });
  if (next.outcome === 'refused') {
    const lines = readTemplateLines(row.lines_json);
    const refusal = refuseMissingGeneratedTaxCode(ctx, lines, (n) => `lines[${n}].taxCode`);
    return refusal ?? err('invalid_input', { periodKey: next.periodKey });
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
    netMinor: number;
    taxMinor: number;
  }[] = [];
  for (const [index, line] of (next.lines ?? []).entries()) {
    const quantityMilli = line.quantityMilli ?? 1000;
    const scaled = quantityMilli * line.unitPriceMinor;
    const net = scaled < 0 ? -Math.round(-scaled / 1000) : Math.round(scaled / 1000);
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
    dueDate: row.due_days !== null ? addDays(runDay, row.due_days) : null,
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
  /** D234 W2 (US-A12.19): a skip's reason. */
  reason?: string;
  /** D234 W6 (US-A12.38): on a dry run, every period the one invoice covers while `recurring.prebill` is on. */
  prebilledPeriods?: string[];
}

type OccurrenceStep =
  | {
      kind: 'settle';
      outcome: 'drafted' | 'issued' | 'discarded';
      documentId: string | null;
      dueStamped: string | null;
      generatedDocument: boolean;
      /** D234 W2: facts about the run (the run row's `note`). */
      note?: Record<string, unknown> | null;
      /** D234 W2 (US-A12.10): the one-off lines this occurrence carried, consumed when it settles billed. */
      nextOnlyJson?: string | null;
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
  note: Record<string, unknown> | null = null,
): void {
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
function advanceInMemory(row: ScheduleRow, period: string): void {
  const next = periodEndExclusive(row, period);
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

/** Advance the cursor past `period`, ending the schedule at its bounds. Mutates `row` to match. */
function advancePast(ctx: WorkspaceContext, row: ScheduleRow, period: string): void {
  const next = periodEndExclusive(row, period);
  const done = row.occurrences_done + 1;
  let status = row.status;
  const nextRun = next ?? period;
  if (next === undefined) {
    // Pathological (the 100'000-step bound): a series whose next occurrence cannot be computed is
    // ended rather than looped over forever. Reaching this needs a custom cadence and centuries.
    status = 'ended';
  } else {
    if (row.end_date !== null && next > row.end_date) status = 'ended';
    if (row.max_occurrences !== null && done >= row.max_occurrences) status = 'ended';
  }
  ctx.store.db
    .prepare(
      'UPDATE recurring_schedule SET next_run_date = ?, occurrences_done = ?, status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?',
    )
    .run(nextRun, done, status, ctx.clock.now(), row.workspace_id, row.id);
  row.next_run_date = nextRun;
  row.occurrences_done = done;
  row.status = status;
}

/** End a schedule whose bound excludes the CURRENT pending occurrence: no advance, no run row. */
function endAtBound(ctx: WorkspaceContext, row: ScheduleRow): void {
  ctx.store.db
    .prepare("UPDATE recurring_schedule SET status = 'ended', updated_at = ? WHERE workspace_id = ? AND id = ?")
    .run(ctx.clock.now(), row.workspace_id, row.id);
  row.status = 'ended';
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
): void {
  try {
    ctx.store.tx(() => {
      insertRunRow(ctx, row, period, step.outcome, step.documentId, null, step.dueStamped, null, step.note ?? null);
      advancePast(ctx, row, period);
      // D234 W5 (US-A12.38): every period the invoice billed ahead settles once, here, on the same document and in
      // the same transaction; the settled-once index refuses a second settle of any of them.
      for (const key of ahead) {
        insertRunRow(ctx, row, key, step.outcome, step.documentId, null, step.dueStamped, null, { prebilledWith: period });
        advancePast(ctx, row, key);
      }
      // US-A12.10: one-off lines ride the first BILLED period only; a discarded period leaves them waiting. Only
      // the set this occurrence carried is cleared, so lines added since are kept for the next one.
      if (step.outcome !== 'discarded' && typeof step.nextOnlyJson === 'string') {
        ctx.store.db
          .prepare('UPDATE recurring_schedule SET next_only = NULL WHERE workspace_id = ? AND id = ? AND next_only = ?')
          .run(ctx.workspaceId, row.id, step.nextOnlyJson);
        row.next_only = null;
      }
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    ctx.store.tx(() => advancePast(ctx, row, period));
  }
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
  return addDays(bookDay(ctx, doc.created_at), row.due_days);
}

/**
 * The run-log error of an occurrence whose draft is not the schedule's own (D141, critic F1/F2). Its row
 * records NO due stamp (critic R3-1): the tick writes nothing onto a diverged draft, so a stamp on that
 * row would later read back as the date the draft carries and pass a stale machine date off as a
 * negotiated one.
 */
export const DRAFT_DIVERGED = 'draft_diverged';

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
 */
const FINGERPRINT_EXCLUDED_DOCUMENT_COLUMNS: ReadonlySet<string> = new Set(['status', 'number', 'posted_entry_id', 'issue_date', 'due_date', 'sent_to_email']);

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
function fingerprintOf(doc: Record<string, unknown>, lines: Record<string, unknown>[], drop: (k: string, v: unknown, table: 'document' | 'document_line') => boolean): string {
  const canonical = (o: Record<string, unknown>, table: 'document' | 'document_line', always: (k: string) => boolean): [string, unknown][] =>
    Object.keys(o)
      .filter((k) => !always(k) && !drop(k, o[k], table))
      .sort()
      .map((k) => [k, o[k]]);
  const payload = JSON.stringify({
    document: canonical(doc, 'document', (k) => FINGERPRINT_EXCLUDED_DOCUMENT_COLUMNS.has(k)),
    lines: lines.map((l) => canonical(l, 'document_line', (k) => k === 'id')),
  });
  return createHash('sha256').update(payload).digest('hex');
}

function readDraft(ctx: WorkspaceContext, documentId: string): { doc: Record<string, unknown>; lines: Record<string, unknown>[] } | null {
  const doc = ctx.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | Record<string, unknown>
    | undefined;
  if (doc === undefined) return null;
  const lines = ctx.store.db
    .prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid')
    .all(ctx.workspaceId, documentId) as Record<string, unknown>[];
  return { doc, lines };
}

/**
 * A canonical, order-stable digest of the draft and its lines (D141, critic R2), over the NON-NULL keys only
 * (D00 S1): a NULL column states nothing the tick would issue, so an additive nullable column (U4) never moves
 * the fingerprint of a draft waiting across the migration. A value set, changed or cleared still moves it.
 */
function draftFingerprint(ctx: WorkspaceContext, documentId: string): string | null {
  const draft = readDraft(ctx, documentId);
  if (draft === null) return null;
  return fingerprintOf(draft.doc, draft.lines, (_k, v) => v === null);
}

/**
 * The forms a fingerprint recorded before D00 S1 may have (every key, NULLs included, over the columns that
 * existed then): the full form today, and the full form without each later column while it is still NULL on
 * every line. A match on any of them means the same non-null content, so the tick accepts it (the upgrade path).
 */
function legacyDraftFingerprints(ctx: WorkspaceContext, documentId: string): string[] {
  const draft = readDraft(ctx, documentId);
  if (draft === null) return [];
  const forms: string[] = [fingerprintOf(draft.doc, draft.lines, () => false)];
  const dropped = new Set<string>();
  const key = (table: string, column: string): string => `${table}.${column}`;
  for (const late of [...FINGERPRINT_LATE_COLUMNS].reverse()) {
    const rows = late.table === 'document' ? [draft.doc] : draft.lines;
    if (!rows.every((r) => !(late.column in r) || r[late.column] === late.empty)) break;
    dropped.add(key(late.table, late.column));
    forms.push(fingerprintOf(draft.doc, draft.lines, (k, _v, table) => dropped.has(key(table, k))));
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
  const nextOnly = templateLines.ok && templateLines.lines.length > 0 ? nextOnlyOf(row) : [];
  const nextOnlyJson = nextOnly.length > 0 ? (row.next_only ?? null) : null;
  if (nextOnly.length > 0) note.nextOnlyLines = nextOnly.length;
  // Defence in depth (R2b): even a lines_json poisoned behind the whitelist's back is re-filtered
  // here, and the stamp is then ADDED to whitelisted keys, so the period always wins.
  const lines = [
    ...priced.map((l) => ({ ...l, description: withPeriod(l.description, words) })),
    ...nextOnly,
  ].map(({ pricePinned: _pin, ...l }) => ({
    ...l,
    // THE SUPPLY-DATE LAW (C1/C2): the occurrence's own period is the Leistungsdatum, per line,
    // stamped by the tick, which is that field's single writer. This is what makes a catch-up bill
    // each period at ITS OWN VAT era, and what answers A11's era-ambiguity refusal before it fires.
    // In arrears (US-A12.7) the period is the one just ended, so its own era prices it.
    supplyDate: period,
  }));
  // D234 W5 (US-A12.38): a period billed ahead adds its own template lines, with its own period words and its own
  // Leistungsdatum (the supply-date law per period, D72), so each line takes the VAT of its own day.
  for (const key of ahead) {
    const aheadWords = wordsMode === 'off' ? null : periodWords(row, key, contactLangOf(ctx, row.contact_id), wordsMode);
    for (const { pricePinned: _pin, ...l } of priced) lines.push({ ...l, description: withPeriod(l.description, aheadWords), supplyDate: key });
  }
  if (ahead.length > 0) note.prebilledPeriods = [period, ...ahead];
  if (lines.length === 0) {
    insertRunRow(ctx, row, period, 'failed', null, 'needs_positions', null);
    return { kind: 'open', outcome: 'failed', documentId: null, error: 'needs_positions' };
  }
  // D234 W0 (US-A12.5): a stored Serie whose line has no VAT code in a registered book drafts NOTHING
  // (never a silent 0% invoice). The period settles `failed` with the refusal's code on its run row and
  // the cursor stays, so the next tick retries once the Serie is corrected.
  const missingCode = refuseMissingGeneratedTaxCode(ctx, lines, (n) => `lines[${n}].taxCode`);
  if (missingCode !== null) {
    const code = (missingCode as unknown as { error: string }).error;
    insertRunRow(ctx, row, period, 'failed', null, code, null);
    return { kind: 'open', outcome: 'failed', documentId: null, error: code };
  }
  // THE DUE-DATE LAW, moment one: the book's day (`bookDay`) + dueDays. Never the asOf cursor (R1/F1/F7).
  const dueStamped = row.due_days !== null ? addDays(today, row.due_days) : null;

  // D141 (non-author critic F1/R2): the key is derivable, so a caller can claim it first. Whether the
  // memo ALREADY existed decides provenance: a fresh create is the tick's own; a replayed one is the
  // tick's only when one of this schedule's run rows names that document with a fingerprint.
  const tickKey = `recurring:${row.id}:${period}`;
  // A known, accepted gap (critic R3-3, D141.6): the read below and the create are two steps, so under
  // D12's second writer a squat committed in the sub-millisecond between them would read as a fresh
  // create. Wrapping both in one transaction would close it but also stop the store-write chokepoint's
  // mid-tick refusal from landing between occurrences (the R4-2 guard in
  // test/core/store-write-chokepoint.test.mjs). The recurring rebuild (D141.6) removes the class.
  const replayed = ctx.store.recallIdempotent(ctx.workspaceId, tickKey, 'create_document') !== undefined;
  const created = invoke(
    'create_document',
    {
      workspaceId: ctx.workspaceId,
      type: 'invoice',
      contactId: row.contact_id,
      lines,
      ...(row.currency !== null ? { currency: row.currency } : {}),
      ...(dueStamped !== null ? { dueDate: dueStamped } : {}),
      ...(row.notes !== null ? { notes: row.notes } : {}),
      idempotencyKey: tickKey,
    },
    author,
  );
  if (!created.ok) {
    insertRunRow(ctx, row, period, 'failed', null, created.error, dueStamped);
    return { kind: 'open', outcome: 'failed', documentId: null, error: created.error };
  }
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
    insertRunRow(ctx, row, period, 'failed', documentId, DRAFT_DIVERGED, null);
    return { kind: 'open', outcome: 'failed', documentId, error: DRAFT_DIVERGED };
  }
  if (doc.status !== 'draft') {
    // Issued: by a human hand-issuing the waiting draft (F5), or by a crash replay whose settle row
    // was lost (C14/F2). One rule for both: the period IS billed; settle `issued` and advance. A
    // post-issue cancel also lands here on purpose: the billing happened and its reversal is a
    // human's correction in A10's history, which a re-bill would undo.
    return { kind: 'settle', outcome: 'issued', documentId, dueStamped, generatedDocument: true, note, nextOnlyJson };
  }

  // N04 (D183, `recurring.auto_generate` = `draft`): the scheduler's unattended run never issues, whatever
  // the schedule's autoIssue; the draft is the product, exactly as in review mode.
  if (row.auto_issue !== 1 || issue === 'never') {
    // Review mode (the P8 default): the draft is the product. Drafting is not the financial event,
    // so this settles even inside a locked period.
    return { kind: 'settle', outcome: 'drafted', documentId, dueStamped, generatedDocument: true, note, nextOnlyJson };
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
    insertRunRow(ctx, row, period, 'failed', documentId, DRAFT_DIVERGED, null);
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
    },
    author,
  );
  if (!issued.ok) {
    if (issued.error === 'period_locked') {
      // §H-PERIOD: the draft is kept (unnumbered, no ledger effect), the observation is recorded,
      // and the cursor does NOT advance past the lock: the period is retried once the lock lifts.
      insertRunRow(ctx, row, period, 'skipped_locked', documentId, null, dueStamped, draftFingerprint(ctx, documentId));
      return { kind: 'open', outcome: 'skipped_locked', documentId, error: null };
    }
    insertRunRow(ctx, row, period, 'failed', documentId, issued.error, dueStamped, draftFingerprint(ctx, documentId));
    return { kind: 'open', outcome: 'failed', documentId, error: issued.error };
  }
  // D270 critic F1: the issue's warnings (an uncoded line issued under `invoices.issue_without_tax_code = allow`, which
  // is missing from the MWST return) are kept on the run row's note, so an unattended issue does not swallow them.
  const issueWarnings = (issued as { warnings?: unknown }).warnings;
  if (Array.isArray(issueWarnings) && issueWarnings.length > 0) {
    return { kind: 'settle', outcome: 'issued', documentId, dueStamped, generatedDocument: true, note: { ...(note ?? {}), warnings: issueWarnings }, nextOnlyJson };
  }
  return { kind: 'settle', outcome: 'issued', documentId, dueStamped, generatedDocument: true, note, nextOnlyJson };
}

/**
 * N04 (D183): whether a run may issue. `schedule` (the verb, and `recurring.auto_generate` =
 * `honour_auto_issue`): each schedule's autoIssue decides. `never` (the scheduler under `draft`): drafts only.
 * An ENGINE option: `run_due_recurring` takes no such input, so a caller of the verb always gets `schedule`.
 */
export type RecurringIssueMode = 'schedule' | 'never';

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

/** The line text with its period: the Serie's own `{Periode}` placeholder filled in place, else appended. */
function withPeriod(description: string | null | undefined, words: string | null): string | null | undefined {
  if (words === null) return description;
  if (typeof description !== 'string' || description.trim().length === 0) return words;
  if (description.includes('{Periode}')) return description.split('{Periode}').join(words);
  return `${description}, ${words}`;
}

/** The net amount of a set of lines in Rappen (quantity in thousandths), for the dry run's list. */
function netOf(lines: readonly RecurringLineInput[]): number {
  return lines.reduce((n, l) => n + Math.round(((l.quantityMilli ?? 1000) * l.unitPriceMinor) / 1000), 0);
}

/**
 * US-A12.9: under `recurring.item_price` = `item_current` a line with an item bills the item's price of the run day,
 * read through Artikel's one line filler (never a second resolver). A line a pending change wrote keeps its price.
 * A refused fill (an archived or deleted item) keeps the stored price, and the note says so.
 */
function itemPricedLines(ctx: WorkspaceContext, row: ScheduleRow, lines: RecurringLineInput[], note: Record<string, unknown>, today: string): RecurringLineInput[] {
  if (getSetting<string>(ctx, 'recurring.item_price') !== 'item_current') return lines;
  const used: { position: number; unitPriceMinor: number }[] = [];
  const kept: { position: number; error: string }[] = [];
  const currency = row.currency ?? baseCurrencyOf(ctx);
  const out = lines.map((line, index) => {
    if (typeof line.itemId !== 'string' || line.itemId.length === 0 || line.pricePinned === true) return line;
    const filled = previewLineFill(
      ctx,
      { itemId: line.itemId, ...(line.quantityMilli !== undefined ? { quantityMilli: line.quantityMilli } : {}), taxCode: line.taxCode ?? null, description: line.description ?? null },
      // D254 book's day (critic r1 blocker): the price of the run day is the price on the tick's OWN today, handed
      // down as the fill's date, never the filler's own clock read (which would be a second, possibly different day).
      { verb: 'document', legacyContactId: row.contact_id, contactId: row.contact_id, currency, documentDate: today },
    );
    const price = filled.ok ? (filled as unknown as { line: { unitPriceMinor?: number } }).line.unitPriceMinor : undefined;
    if (!filled.ok || !Number.isInteger(price)) {
      kept.push({ position: index + 1, error: filled.ok ? 'no_price' : (filled as unknown as { error: string }).error });
      return line;
    }
    used.push({ position: index + 1, unitPriceMinor: price as number });
    return { ...line, unitPriceMinor: price as number };
  });
  if (used.length > 0) note.itemPrices = used;
  if (kept.length > 0) note.itemPriceKept = kept;
  return out;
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
  | { kind: 'converge' }
  | { kind: 'skip'; reason: string; source: 'request' | 'resume' }
  | { kind: 'pause_unpaid'; invoices: string[] }
  | { kind: 'bill'; note: Record<string, unknown> };

/**
 * D234 W2: THE ONE PLACE a period's fate is decided, before anything is drafted. In order: a pending change whose
 * day has come is applied (US-A12.21, US-A12.22); a period already settled converges (I3); a period a person chose
 * to skip, or that a resume chose to skip, settles `skipped` (US-A12.19, US-A12.18); an unpaid Serie is paused or
 * flagged (US-A12.26); everything else bills. A dry run (US-A12.20) decides the same way and writes nothing.
 */
function decidePeriod(ctx: WorkspaceContext, row: ScheduleRow, period: string, dueOn: string, dryRun: boolean, today: string): PeriodDecision {
  // US-A12.21: the pending change applies from the first period that starts on or after its day, catch-ups
  // included, and is cleared. A line it writes is pinned, so `item_current` never overrides an agreed price.
  const change = pendingChangeOf(row);
  if (change !== null && period >= change.effectiveFrom) {
    const lines = change.lines !== undefined ? change.lines.map((l) => (typeof l.itemId === 'string' ? { ...l, pricePinned: true } : l)) : undefined;
    if (lines !== undefined) row.lines_json = JSON.stringify(lines);
    if (change.dueDays !== undefined) row.due_days = change.dueDays;
    if (change.notes !== undefined) row.notes = change.notes;
    if (change.name !== undefined) row.name = change.name;
    if (change.autoIssue !== undefined) row.auto_issue = change.autoIssue ? 1 : 0;
    row.pending_change = null;
    if (!dryRun) {
      ctx.store.tx(() => {
        ctx.store.db
          .prepare(
            'UPDATE recurring_schedule SET lines_json = ?, due_days = ?, notes = ?, name = ?, auto_issue = ?, pending_change = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?',
          )
          .run(row.lines_json, row.due_days, row.notes, row.name, row.auto_issue, ctx.clock.now(), ctx.workspaceId, row.id);
        ctx.audit.record({ entityKind: 'recurring_schedule', entityId: row.id, action: 'recurring_pending_change_applied', actor: ctx.actor, at: ctx.clock.now() });
      });
    }
  }
  if (settledRow(ctx, row.id, period) !== undefined) return { kind: 'converge' };
  const request = skipRequestsOf(row).find((r) => r.period === period);
  if (request !== undefined) return { kind: 'skip', reason: request.reason, source: 'request' };
  const through = readJson<{ through: string; reason: string }>(row.skip_through);
  if (through !== null && dueOn <= through.through) return { kind: 'skip', reason: through.reason, source: 'resume' };
  const note: Record<string, unknown> = {};
  const policy = getSetting<string>(ctx, 'recurring.unpaid_policy');
  if (policy === 'flag' || policy === 'pause') {
    const overdue = overdueOwnInvoices(ctx, row, today);
    if (overdue.length > 0) {
      if (policy === 'pause') return { kind: 'pause_unpaid', invoices: overdue };
      note.unpaidInvoices = overdue;
    }
  }
  return { kind: 'bill', note };
}

/**
 * D234 W5 (US-A12.38, row cyc-prebill): the periods after `period` one invoice bills ahead. None unless the workspace
 * turned `recurring.prebill` on and the Serie bills in advance with `prebillPeriods` above 1. The run stops before
 * the Serie's end day or last occurrence, a period already settled, a period a person chose to skip, and the period a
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
    if (skips.has(next) || settledRow(ctx, row.id, next) !== undefined) break;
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
      advancePast(ctx, row, period);
      if (decision.source === 'request') {
        const left = skipRequestsOf(row).filter((r) => r.period !== period);
        row.skip_requests = left.length > 0 ? JSON.stringify(left) : null;
        ctx.store.db.prepare('UPDATE recurring_schedule SET skip_requests = ? WHERE workspace_id = ? AND id = ?').run(row.skip_requests, ctx.workspaceId, row.id);
      }
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    ctx.store.tx(() => advancePast(ctx, row, period));
  }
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
  let generated = 0;
  let settles = 0;
  while (settles < CATCH_UP_CAP) {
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
    if (decision.kind === 'converge') {
      // Settled elsewhere (a skip, a crash-rewound cursor): advance without a second row (I3).
      if (dryRun) advanceInMemory(row, period);
      else ctx.store.tx(() => advancePast(ctx, row, period));
      if (row.status !== 'active') break;
      continue;
    }
    if (decision.kind === 'pause_unpaid') {
      // US-A12.26: nothing is drafted; the Serie pauses and a person resumes it once paid (US-A12.18).
      if (!dryRun) {
        ctx.store.db
          .prepare("UPDATE recurring_schedule SET status = 'paused', updated_at = ? WHERE workspace_id = ? AND id = ?")
          .run(ctx.clock.now(), ctx.workspaceId, row.id);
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
    if (dryRun) {
      const lines = itemPricedLines(ctx, row, readTemplateLines(row.lines_json), {}, today);
      // D234 W6 (US-A12.38): the dry run lists what the tick does, one invoice for every period it bills ahead.
      const ahead = prebillAhead(ctx, row, period);
      results.push({
        scheduleId: row.id,
        periodKey: period,
        outcome: 'due',
        dueOn,
        amountMinor: netOf([...lines, ...nextOnlyOf(row)]) + ahead.length * netOf(lines),
        ...(ahead.length > 0 ? { prebilledPeriods: [period, ...ahead] } : {}),
      });
      // The one-off lines ride the first drafted period only (US-A12.10).
      row.next_only = null;
      advanceInMemory(row, period);
      for (const key of ahead) {
        if (row.status !== 'active') break;
        advanceInMemory(row, key);
      }
      settles += 1;
      if (row.status !== 'active') break;
      continue;
    }
    // D234 W5 (US-A12.38): the periods this invoice bills ahead, decided here (none unless `recurring.prebill` is on).
    const ahead = prebillAhead(ctx, row, period);
    const step = runOccurrence(ctx, invoke, row, period, today, issue, decision.note, ahead);
    if (step.kind === 'settle') {
      settleAndAdvance(ctx, row, period, step, ahead);
      for (const key of [period, ...ahead]) {
        results.push({
          scheduleId: row.id,
          periodKey: key,
          outcome: step.outcome,
          dueOn: key === period ? dueOn : dueDayOf(row, key) ?? key,
          ...(step.documentId !== null ? { documentId: step.documentId } : {}),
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
      generated += tickSchedule(ctx, invoke, schedule, asOfDay, today, results, input.issue === 'never' ? 'never' : 'schedule', dryRun);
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
