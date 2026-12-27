/**
 * B04, the money-touching half: `generateInvoice`, `runDue` and the `burnDown` read model. This is
 * the bridge where a retainer period becomes an A11 invoice DRAFT, and every money-path law is
 * enforced HERE, stated where it bites:
 *
 *  - B04 OPENS NO POSTING PATH (§H-LEDGER, P3). `generateInvoice` delegates to A10 `createDocument`
 *    (type `invoice`, a DRAFT that posts nothing); A11 -> A02 own the only journal entry, at issue.
 *    B04 mints no `postEntry`, stores no total, and computes no VAT amount. The fee line and each
 *    overage line carry the A05 tax code resolved once (§H-VAT-TRACE); A11 resolves the amount.
 *
 *  - NO DOUBLE-INVOICE ON A PERIOD. The `(retainer_id, period_key, kind='fee')` uniqueness guard is
 *    the structural floor; `generateInvoice` PRE-CHECKS it before any write, and a period that already
 *    has a fee draw returns the EXISTING invoice with `{ ok:true, existing:true }`, writing nothing.
 *    `runDue` leans on the same guard, so re-running the tick at any cadence bills each period once.
 *
 *  - NO DOUBLE-BILLING OF TIME. An eligible entry is `approved AND billable AND invoice_line_id IS
 *    NULL` (B02's predicate, read tenant-scoped). A consumed entry flips to `billed` in the SAME
 *    transaction; B02's own eligibility (`status='approved'`) then excludes it, so an entry billed by
 *    B02 or by a retainer can never land on a second invoice.
 *
 *  - THE SINGLE ROUNDING POINT IS THE ENTRY (P2). Every value is `entryValueMinor(minutes, rate)`,
 *    B01's round-once helper, the SAME one B02 uses, so a covered/overage split is round-once on each
 *    portion and the invoiced overage line has exactly one rounding point. Rollover is conserved in
 *    MINUTES, never money, so no rounding compounds across periods.
 *
 *  - §H-TENANT. Every read and write scopes to `ctx.workspaceId`.
 *
 * THE TX-ATOMICITY DISCIPLINE (the C02/D03 bug this must not reintroduce): `ctx.store.tx` and
 * `rememberIdempotent` roll back ONLY on a throw. So every refusal (retainer_not_found,
 * retainer_not_active, invalid_period_key, period_not_closed, earlier_period_open, an already-invoiced
 * period) is a pure READ pre-checked before any write and returned directly; the one in-transaction
 * failure (a `createDocument` rejection) THROWS `RetainerAbort` to force the rollback and is
 * translated to an err outside the transaction (the B02 `BillingAbort` pattern).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { entryValueMinor } from '../time/index.js';
import { resolveTax } from '../vat/index.js';
import { createDocument, passWarnings } from '../sales/document.js';
import { getSetting } from '../settings/settings.js';
import { bookDayOf, bookToday, dayStartUtc, workDayOf } from '../time/day.js';
import type { DocumentLineInput } from '../sales/document.js';
import { isVatRegisteredBook, refuseMissingGeneratedTaxCode, vatCodeOfTheDay } from '../vat/generatedLineTax.js';
import { feeLineText, mandateLang, overageLineText, periodLabel } from './lineText.js';
import { settledPeriodKeys } from './coverage.js';
import { isRetainerPeriod } from './enums.js';
import type { RetainerPeriod } from './enums.js';
import {
  isPeriodKey,
  nextPeriodKey,
  periodHasEnded,
  periodKeyOf,
  periodStart as periodStartOf,
  periodEndExclusive as periodEndExclusiveOf,
  periodLastDay,
} from './periods.js';
import {
  capModeOf,
  feeIsDue,
  feePendingPeriods,
  feeTimingOf,
  includedMinutesOf,
  mandateAccountTaxCode,
  overuseOf,
  pendingPeriods,
  readRetainer,
  recordRetainerHistory,
  settlePendingChange,
  termsFor,
} from './retainers.js';
import type { RetainerRow } from './retainers.js';
import { claimTimeEntries, type TimeClaim } from '../time/claim.js';

/** The contact's correspondence language (C00 `lang`), tenant-scoped; null when unset. */
function contactLang(ctx: WorkspaceContext, contactId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { lang: string | null } | undefined;
  return row?.lang ?? null;
}

/** Abort the transaction so a partial write rolls back and nothing is memoised (B02's pattern). */
class RetainerAbort {
  constructor(public readonly result: Result) {}
}

function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

interface EligibleTimeRow {
  id: string;
  minutes: number;
  rate_minor: number;
  rate_currency: string;
  started_at: string;
  /** The work day of `started_at` in `time.zone` (critic 2511 finding 4); set by `entriesInWindow`. */
  day?: string;
}

/** An entry's work day: the stamped one (`workDayOf`), else (a hand-built row) the book's day of its start. */
function workDay(ctx: WorkspaceContext, e: EligibleTimeRow): string {
  return e.day ?? bookDayOf(ctx, e.started_at);
}

/**
 * The period's approved, billable, unbilled B01 entries for the retainer's project (when set) or its
 * contact's projects, cut to the period window on `started_at`. The one eligibility query, tenant
 * scoped, so a foreign entry resolves to nothing. Ordered deterministically so the coverage/cap split
 * lands on the same boundary entry every run.
 */
function eligibleEntries(
  ctx: WorkspaceContext,
  retainer: RetainerRow,
  period: RetainerPeriod,
  periodKey: string,
  settled: ReadonlySet<string> = settledPeriodKeys(ctx, retainer.id),
): EligibleTimeRow[] {
  // Critic 0424 round 4: ONE currency per Mandat. An entry at a rate in another currency is not the Mandat's: it
  // is left out here (and out of `mandateCoverage`, so B02 bills it by the hour) and named on the generate result
  // (`foreignCurrencyEntries`), so it never blocks the period.
  return scopeEntries(ctx, retainer, period, periodKey, settled).filter((e) => e.rate_currency === retainer.currency);
}

/** The period's approved, billable, unbilled entries of the Mandat's scope in any currency (see eligibleEntries). */
function scopeEntries(
  ctx: WorkspaceContext,
  retainer: RetainerRow,
  period: RetainerPeriod,
  periodKey: string,
  settled: ReadonlySet<string>,
): EligibleTimeRow[] {
  // US-B04.20: time after the Mandat's agreed last day is not its time (B02 bills it by the hour).
  const windowEnd = periodEndExclusiveOf(period, periodKey);
  const end = typeof retainer.ends_on === 'string' && nextDay(retainer.ends_on) < windowEnd ? nextDay(retainer.ends_on) : windowEnd;
  const own = entriesInWindow(ctx, retainer, periodStartOf(period, periodKey), end);
  if (lateTimeMode(ctx) !== 'next_period') return own;
  // US-B04.12: an entry approved after its own period was billed draws into this period as a Nachtrag.
  // Only entries of an earlier period whose TIME is settled qualify (D234 W1: an advance fee alone does
  // not settle it): an earlier period still open keeps its own time (it is settled first, in order), so
  // nothing is drawn twice or early.
  const firstStart = periodStartOf(period, periodKeyOf(period, retainer.starts_on));
  const thisStart = periodStartOf(period, periodKey);
  if (firstStart >= thisStart) return own;
  const late = entriesInWindow(ctx, retainer, firstStart, thisStart).filter((e) => settled.has(periodKeyOf(period, workDay(ctx, e))));
  return [...late, ...own];
}

/** The ISO day after `isoDay`. */
function nextDay(isoDay: string): string {
  const d = new Date(`${isoDay}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** US-B04.12: `retainers.late_time`, where time approved after its period was billed goes. */
export function lateTimeMode(ctx: WorkspaceContext): 'next_period' | 'hourly' {
  return getSetting<string>(ctx, 'retainers.late_time') === 'hourly' ? 'hourly' : 'next_period';
}

/** The periods of a retainer that have their fee draw (billed). */
function billedPeriodKeys(ctx: WorkspaceContext, retainerId: string): Set<string> {
  return new Set(
    (ctx.store.db
      .prepare("SELECT period_key FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee'")
      .all(ctx.workspaceId, retainerId) as { period_key: string }[]).map((r) => r.period_key),
  );
}

/**
 * The approved, billable, unbilled entries of the retainer's scope worked on a day in [start, end). Days are work
 * days in `time.zone` (critic 2511 finding 4, pj-te-timezone): the bounds are the UTC instants those local days
 * begin, the same cut B02 and `mandateCoverage` make, so an entry is the Mandat's exactly when coverage says so.
 */
function entriesInWindow(ctx: WorkspaceContext, retainer: RetainerRow, start: string, endExclusive: string): EligibleTimeRow[] {
  const clauses = [
    'te.workspace_id = ?',
    "te.status = 'approved'",
    'te.billable = 1',
    'te.invoice_line_id IS NULL',
    'te.minutes IS NOT NULL',
    'te.started_at >= ?',
    'te.started_at < ?',
  ];
  const params: (string | number)[] = [ctx.workspaceId, dayStartUtc(ctx, start), dayStartUtc(ctx, endExclusive)];
  if (retainer.project_id !== null) {
    clauses.push('te.project_id = ?');
    params.push(retainer.project_id);
  } else {
    clauses.push('p.contact_id = ?');
    params.push(retainer.contact_id);
  }
  return (ctx.store.db
    .prepare(
      `SELECT te.id, te.minutes, te.rate_minor, te.rate_currency, te.started_at
         FROM time_entry te
         JOIN project p ON p.id = te.project_id AND p.workspace_id = te.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY te.started_at, te.id`,
    )
    .all(...params) as EligibleTimeRow[]).map((e) => ({ ...e, day: workDayOf(ctx, e.started_at) }));
}

/** Σ of carryover_in minutes credited to this period (minted when the PREVIOUS period was generated). */
function carryoverInMinutes(ctx: WorkspaceContext, retainerId: string, periodKey: string): number {
  const row = ctx.store.db
    .prepare(
      "SELECT COALESCE(SUM(minutes), 0) AS m FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'carryover_in'",
    )
    .get(ctx.workspaceId, retainerId, periodKey) as { m: number };
  return row.m;
}

/** The existing fee draw for a period, or undefined. The no-double-invoice pre-check reads this. */
function feeDraw(ctx: WorkspaceContext, retainerId: string, periodKey: string): { invoice_id: string | null } | undefined {
  return ctx.store.db
    .prepare(
      "SELECT invoice_id FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'fee'",
    )
    .get(ctx.workspaceId, retainerId, periodKey) as { invoice_id: string | null } | undefined;
}

/** The largest k in [0, kMax] whose round-once value at `rate` fits `capRemaining`. Monotonic, so a
 *  binary search is exact; `entryValueMinor` is nondecreasing in minutes for a non-negative rate. */
function maxMinutesWithinValue(kMax: number, rate: number, capRemaining: number): number {
  if (kMax <= 0) return 0;
  if (entryValueMinor(kMax, rate) <= capRemaining) return kMax;
  let lo = 0;
  let hi = kMax;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (entryValueMinor(mid, rate) <= capRemaining) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface EntrySplit {
  entryId: string;
  rateMinor: number;
  coveredMinutes: number;
  coveredValue: number;
  overageMinutes: number;
  overageValue: number;
}

interface Coverage {
  splits: EntrySplit[];
  coverageMinutes: number;
  carryoverInMinutes: number;
  coveredMinutes: number;
  coveredValueRappen: number;
  overCapMinutes: number;
  overageValueRappen: number;
  consumedMinutes: number;
  unusedMinutes: number;
}

/**
 * THE COVERAGE COMPUTATION (§4, the correctness property B04 exists to guarantee). Coverage is a
 * MINUTE budget (`included + carryover_in`) additionally capped by a VALUE ceiling (`cap_rappen`).
 * Each entry consumes minutes from the budget and value from the cap; the first entry to breach either
 * splits at the exact minute, coverage-side vs overage-side. Pure: no store, no clock, no writes.
 */
export function computeCoverage(includedMinutes: number, carryIn: number, capRappen: number | null, entries: readonly EligibleTimeRow[]): Coverage {
  const coverageMinutes = includedMinutes + carryIn;
  let consumedCoveredMinutes = 0;
  let consumedCoveredValue = 0;
  let overCapMinutes = 0;
  let overageValueRappen = 0;
  const splits: EntrySplit[] = [];
  for (const e of entries) {
    const m = e.minutes;
    const r = e.rate_minor;
    const rmMin = Math.max(0, coverageMinutes - consumedCoveredMinutes);
    const kByMin = Math.min(m, rmMin);
    const covered = capRappen === null ? kByMin : maxMinutesWithinValue(kByMin, r, Math.max(0, capRappen - consumedCoveredValue));
    const overage = m - covered;
    const coveredValue = entryValueMinor(covered, r);
    const overageValue = entryValueMinor(overage, r);
    consumedCoveredMinutes += covered;
    consumedCoveredValue += coveredValue;
    overCapMinutes += overage;
    overageValueRappen += overageValue;
    splits.push({ entryId: e.id, rateMinor: r, coveredMinutes: covered, coveredValue, overageMinutes: overage, overageValue });
  }
  return {
    splits,
    coverageMinutes,
    carryoverInMinutes: carryIn,
    coveredMinutes: consumedCoveredMinutes,
    coveredValueRappen: consumedCoveredValue,
    overCapMinutes,
    overageValueRappen,
    consumedMinutes: consumedCoveredMinutes + overCapMinutes,
    // UNUSED = truly un-consumed budget minutes only. A minute pushed to OVERAGE by the VALUE cap
    // (`cap_rappen` binding below the included-hours value) still consumed real time, so it is NOT
    // unused and must NOT roll forward: subtract CONSUMED (covered + over-cap), never covered alone.
    // Billing that time as overage AND rolling it forward next period double-benefits the client.
    unusedMinutes: Math.max(0, coverageMinutes - (consumedCoveredMinutes + overCapMinutes)),
  };
}

export interface GenerateInvoiceInput {
  retainerId?: string;
  periodKey?: string;
  actor?: string;
  /** D343: why a blocked, paused or no longer active customer is billed (audited). */
  overrideReason?: string;
  idempotencyKey?: string;
}

/**
 * US-B04.2/4/5: turn one ended retainer period into an A11 invoice DRAFT (one fee line + one overage
 * line per excess entry), record the drawdown ledger, flip consumed entries to `billed`, and mint the
 * rollover carryover rows when the mandate says so, all in one transaction. Delegates to A10
 * `createDocument` (P3: no journal entry, no VAT amount, no total minted here). Every refusal is
 * pre-checked before any write; the only in-tx failure throws to roll back (TX-atomic).
 */
export function generateInvoice(ctx: WorkspaceContext, input: GenerateInvoiceInput): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'retainer_generate_invoice');
    if (replay !== undefined) return replay;
  }
  if (typeof input.retainerId !== 'string' || input.retainerId.length === 0) {
    return err('invalid_input', { field: 'retainerId' });
  }
  const retainer = readRetainer(ctx, input.retainerId);
  if (retainer === undefined) return err('retainer_not_found', { retainerId: input.retainerId });
  if (retainer.status !== 'active') return err('retainer_not_active', { retainerId: retainer.id, status: retainer.status });
  const period = retainer.period as RetainerPeriod;
  if (!isRetainerPeriod(period)) return err('invalid_input', { field: 'period' });
  if (!isPeriodKey(period, input.periodKey)) return err('invalid_period_key', { field: 'periodKey', period });
  const periodKey = input.periodKey;

  // ONE clock read for the act (critic EBD-3): the period gates, the due date and the draw rows all read `at`.
  const at = ctx.clock.now();
  const outcome = generateForPeriod(ctx, retainer, periodKey, bookToday(ctx, at), at, input.idempotencyKey, input.overrideReason);
  return outcome;
}

/**
 * The shared per-period generation, called by `generateInvoice` (with a caller key) and by `runDue`
 * (keyless, guarded by the fee-draw uniqueness). `asOf` is the reference day the period gates measure
 * against.
 *
 * D234 W1 splits a period into its two halves, each with its own once-only floor:
 *  - THE FEE of period P (`fee` draw, unique per period): due when P has ended (`arrears`, default) or from
 *    P's first day (`advance`, US-B04.19).
 *  - THE TIME of a period Q (covered, over-cap, carried, written-off draws and the rollover): settled once
 *    (an arrears fee draw of Q, or a `retainer_time_settlement` row, unique per period). This invoice settles
 *    every ENDED period Q <= P whose time is open and that is either P itself or already has its fee (an
 *    advance fee billed earlier), in order, so under `arrears` it is exactly today's "P with its own time",
 *    and under `advance` it is "P's fee with the time of the period just ended".
 * A call that finds P's fee drawn and no open time answers the existing invoice and writes nothing.
 */
function generateForPeriod(ctx: WorkspaceContext, outer: RetainerRow, periodKey: string, asOf: string, at: string, idempotencyKey?: string, overrideReason?: string): Result {
  // Critic 0424 (hole 6): every plan read runs INSIDE the IMMEDIATE write transaction, so what the plan read
  // (carry-ins, fee draws, settlements, eligible time) cannot move under it before the writes land. A refusal or
  // the existing-draft answer throws `RetainerAbort`, so the transaction rolls back and nothing is memoised.
  const attempt = (): Result => {
    const prepared = prepare();
    if (typeof prepared !== 'function') throw new RetainerAbort(prepared);
    return prepared();
  };
  const prepare = (): Result | (() => Result) => {
    // Critic 0424 round 4 (minor 2): the plan uses the in-transaction copy of the Mandat, never the caller's.
    const retainer = readRetainer(ctx, outer.id);
    if (retainer === undefined) return err('retainer_not_found', { retainerId: outer.id });
    if (retainer.status !== 'active') return err('retainer_not_active', { retainerId: retainer.id, status: retainer.status });
    const period = retainer.period as RetainerPeriod;
    const existing = feeDraw(ctx, retainer.id, periodKey);
    const feeKeys = billedPeriodKeys(ctx, retainer.id);
    const settled = settledPeriodKeys(ctx, retainer.id);
    const firstKey = periodKeyOf(period, retainer.starts_on);
    const timeKeys: string[] = [];
    // Keys of one period type compare as strings (`2026-06` < `2026-07`, `2026-Q1` < `2026-Q2`).
    for (let k = firstKey, guard = 0; k <= periodKey && guard < 600; k = nextPeriodKey(period, k), guard += 1) {
      if (periodHasEnded(period, k, asOf) && !settled.has(k) && (k === periodKey || feeKeys.has(k))) timeKeys.push(k);
    }

    if (existing === undefined) {
      // period_not_closed: the fee is not due yet (arrears: the period still runs; advance: not started).
      if (!feeIsDue(retainer, periodKey, asOf)) return err('period_not_closed', { retainerId: retainer.id, periodKey });
    } else if (timeKeys.length === 0) {
      // NO DOUBLE-INVOICE: the fee is drawn and no time is open, so return the existing invoice, no write.
      return ok({ invoiceId: existing.invoice_id, retainerId: retainer.id, periodKey, existing: true, overCapRef: null });
    }
    // Critic 0424 (hole 7): periods bill in order. While an EARLIER period of this Mandat has no fee draw, or ended
    // time this invoice does not settle, generating this one would strand its carry (the carry-in an earlier
    // period mints later would land on a period already billed). runDue walks in order; this guards the call.
    const open: string[] = [];
    for (let k = firstKey, guard = 0; k < periodKey && guard < 600; k = nextPeriodKey(period, k), guard += 1) {
      if (!feeKeys.has(k) || (periodHasEnded(period, k, asOf) && !settled.has(k) && !timeKeys.includes(k))) open.push(k);
    }
    if (open.length > 0) {
      return err('earlier_period_open', {
        retainerId: retainer.id,
        periodKey,
        openPeriodKeys: open,
        message: `Zuerst die frühere Periode abrechnen: ${open.join(', ')}.`,
      });
    }
    const billFee = existing === undefined;

    // ONE currency per Mandat (critic 0424 round 4): time at a rate in another currency is left out of every
    // period this invoice settles and named in a warning; B02 bills it by the hour. The period still bills.
    const plans: PeriodPlan[] = [];
    const foreign: string[] = [];
    let carryForward = 0;
    for (const q of timeKeys) {
      const all = scopeEntries(ctx, retainer, period, q, settled);
      const entries = all.filter((e) => e.rate_currency === retainer.currency);
      for (const e of all) if (e.rate_currency !== retainer.currency) foreign.push(e.id);
      const carryIn = carryoverInMinutes(ctx, retainer.id, q) + carryForward;
      // US-B04.18: each period at its own terms (a pending change applies from its key on).
      const plan = planPeriod(ctx, termsFor(retainer, q), q, entries, carryIn);
      plans.push(plan);
      // The next period settled in this same invoice sees the carry minted here (it is written in the tx).
      carryForward = plan.carryOut;
    }

    // US-B04.6 (D234 W0): the fee and overage lines carry the MANDAT's own code. In a VAT-registered book
    // a Mandat without one is refused here, before any write, through the one generated-line chokepoint
    // (A12 US-A12.5 shares it): the period stays unbilled, nothing drafts at 0%. A book that is not
    // registered keeps today's behaviour: the revenue account's default code, else none.
    // Each line by its own day: the fee by the period's last one, an hour by the day it was worked.
    const codeOn = (day: string): string | null =>
      vatCodeOfTheDay(ctx, retainer.tax_code ?? (isVatRegisteredBook(ctx, day) ? null : mandateAccountTaxCode(ctx)), day);
    const feeDay = periodLastDay(period, periodKey);
    const lineDays = [feeDay, ...plans.flatMap((plan) => plan.portions.filter((p) => p.billedMinutes > 0).map((p) => p.day))];
    const missingCode = refuseMissingGeneratedTaxCode(ctx, lineDays.map((day) => ({ taxCode: codeOn(day), supplyDate: day })), () => 'taxCode');
    if (missingCode !== null) {
      const detail = missingCode as unknown as { reason: string; detail: string };
      return err('invalid_input', { field: 'taxCode', reason: detail.reason, detail: detail.detail, retainerId: retainer.id, periodKey });
    }
    // US-B04.8: the Leistungsdatum. The fee line takes the period's LAST day (D72's per-line law); the
    // pre-check resolves the code on that same day, so a December period billed in January is priced at
    // December's rate. Resolved ONCE (P6, §H-VAT-TRACE); A11 resolves the amount.
    const taxCode = codeOn(feeDay);
    if (taxCode !== null) {
      const resolved = resolveTax(ctx, { taxCode, supplyDate: feeDay });
      if (!resolved.ok) return resolved;
    }

    const lang = mandateLang(contactLang(ctx, retainer.contact_id));
    // US-B04.18: the fee of THIS period, at the pending change's fee from its key on.
    const feeRappen = termsFor(retainer, periodKey).fee_rappen;
    const feeItemId = retainer.fee_item_id ?? null;
    const itemPart = feeItemId !== null ? { itemId: feeItemId } : {};
    const lines: DocumentLineInput[] = [];
    if (billFee) {
      lines.push({
        ...itemPart,
        // US-B04.9: customer-facing words in the contact's language; US-B04.15: the Mandat's own text.
        description: mandateFeeText(retainer, period, periodKey, lang),
        quantityMilli: 1000,
        unitPriceMinor: feeRappen,
        taxCode,
        supplyDate: feeDay,
      });
    }
    // One line per billed over-cap portion, in plan order; `lineOf` maps the portion to its line index.
    const lineOf = new Map<string, number>();
    for (const plan of plans) {
      for (const p of plan.portions) {
        if (p.billedMinutes <= 0) continue;
        lineOf.set(`${plan.key}|${p.entryId}`, lines.length);
        lines.push({
          ...itemPart,
          // One unit at the round-once value (P2): the hours and the rate are named, never re-multiplied.
          description: overageLineText(period, periodKeyOf(period, p.day), p.billedMinutes, retainer.currency, p.rateMinor, lang),
          quantityMilli: 1000,
          unitPriceMinor: p.billedValue,
          taxCode: codeOn(p.day),
          // US-B04.8: each overage line carries its time entry's own day.
          supplyDate: p.day,
        });
      }
    }

    const run = (): Result => {
      let invoiceId: string | null = null;
      let invoiceLines: { id: string }[] = [];
      let created: Result | null = null;
      if (lines.length > 0) {
        // K2 integration critic 23.11.2026: a period of a running mandate continues it; an archived client is
        // recorded as an audited override, never a stop (warn, don't block).
        created = createDocument(ctx, {
          type: 'invoice',
          contactId: retainer.contact_id,
          currency: retainer.currency,
          lines,
          // US-B04.15: the Mandat's own payment terms (the clock day plus dueDays); else A11's law at issue.
          ...(typeof retainer.due_days === 'number' ? { dueDate: addDays(bookToday(ctx, at), retainer.due_days) } : {}),
          // US-B04.9: no machine note on the customer's invoice.
          ...(overrideReason !== undefined ? { overrideReason } : {}),
          // D343: a blocked customer's period fails and stays on the run log until somebody decides; the rest is told.
        }, { continuation: `Fortsetzung: Mandat ${periodKey}`, tellOnly: true });
        if (!created.ok) throw new RetainerAbort(created);
        const invoice = created as unknown as { document: { id: string }; lines: { id: string }[] };
        invoiceId = invoice.document.id;
        invoiceLines = invoice.lines;
        if (invoiceLines.length !== lines.length) throw new RetainerAbort(err('invoice_line_missing', { position: invoiceLines.length + 1 }));
      }
      const now = at;

      const insertDraw = ctx.store.db.prepare(
        `INSERT INTO retainer_draws (id, workspace_id, retainer_id, period_key, kind, time_entry_id, minutes,
                                     amount_rappen, currency, invoice_id, invoice_line_id, created_at, worked_period_key, fee_timing, draft_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const draw = (key: string, kind: string, entryId: string | null, minutes: number, value: number, lineId: string | null, worked: string | null, timing: string | null = null): void => {
        // Critic 0424: a fee draw carries its period's draft sequence (0 first, +1 per voided draft before it).
        const seq = kind === 'fee' ? voidedCount(ctx, 'fee', retainer.id, key) : null;
        insertDraw.run(ctx.ids.next('retainer_draw'), ctx.workspaceId, retainer.id, key, kind, entryId, minutes, value, retainer.currency, invoiceId, lineId, now, worked, timing, seq);
      };
      const claims: TimeClaim[] = [];

      // The fee draw is the period's §H-IDEMPOTENT anchor; the unique index refuses a second one. An
      // advance fee is stamped so its period's time stays open until it is settled (US-B04.19).
      if (billFee) {
        const timing = feeTimingOf(retainer) === 'advance' && !timeKeys.includes(periodKey) ? 'advance' : null;
        draw(periodKey, 'fee', null, 0, feeRappen, null, null, timing);
      }

      let overageValue = 0;
      let overCapMinutes = 0;
      let writtenOffMinutes = 0;
      let carriedOver = 0;
      const insertSettled = ctx.store.db.prepare(
        'INSERT INTO retainer_time_settlement (id, workspace_id, retainer_id, period_key, invoice_id, created_at, draft_seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      for (const plan of plans) {
        for (const p of plan.portions) {
          const worked = periodKeyOf(period, p.day);
          const workedKey = worked !== plan.key ? worked : null;
          let lineId: string | null = null;
          if (p.billedMinutes > 0) {
            const idx = lineOf.get(`${plan.key}|${p.entryId}`) as number;
            lineId = invoiceLines[idx]?.id ?? null;
            if (lineId === null) throw new RetainerAbort(err('invoice_line_missing', { position: idx + 1 }));
            // The overage portion: its own draw carries the invoice line (B02's billed-flip semantics).
            draw(plan.key, 'time', p.entryId, p.billedMinutes, p.billedValue, lineId, workedKey);
            overageValue += p.billedValue;
            overCapMinutes += p.billedMinutes;
          }
          // The covered portion rides the fee: a draw with invoice_line_id NULL, traceable in the ledger.
          if (p.coveredMinutes > 0) draw(plan.key, 'time', p.entryId, p.coveredMinutes, p.coveredValue, null, workedKey);
          // US-B04.21: an over-cap portion carried into the next period instead of billed (value 0, never billed).
          if (p.carriedMinutes > 0) draw(plan.key, 'time', p.entryId, p.carriedMinutes, 0, null, workedKey);
          // US-B04.22: time beyond the Kostendach, recorded and billed nowhere.
          if (p.writtenOffMinutes > 0) {
            draw(plan.key, 'written_off', p.entryId, p.writtenOffMinutes, p.writtenOffValue, null, workedKey);
            writtenOffMinutes += p.writtenOffMinutes;
          }
          // The entry is consumed exactly once: billed, pointing at its overage line when it has one, else
          // NULL. B02's approved-eligibility then excludes it forever (no double-billing).
          claims.push({ entryId: p.entryId, invoiceLineId: lineId });
        }
        // Rollover (US-B04.5, US-B04.21): the carry closes this period and opens the next, conserved in
        // MINUTES (a negative carry is overuse taken from the next period).
        if (plan.carryOut !== 0) {
          draw(plan.key, 'carryover_out', null, plan.carryOut, 0, null, null);
          // Critic 0424: the carry-in names the invoice that minted it, so a voided draft takes it back too.
          insertDraw.run(ctx.ids.next('retainer_draw'), ctx.workspaceId, retainer.id, nextPeriodKey(period, plan.key), 'carryover_in', null, plan.carryOut, 0, retainer.currency, invoiceId, null, now, null, null, null);
        }
        carriedOver = plan.carryOut;
        // The time half's once-only floor (an arrears fee draw of this very period settles it already).
        if (!(billFee && plan.key === periodKey && feeTimingOf(retainer) === 'arrears')) {
          insertSettled.run(ctx.ids.next('retainer_settle'), ctx.workspaceId, retainer.id, plan.key, invoiceId, now, voidedCount(ctx, 'settlement', retainer.id, plan.key));
        }
      }
      // D234 W3 (pj-bill-race): the one conditional claim, shared with hourly billing; a lost race rolls back.
      const lost = claimTimeEntries(ctx, claims);
      if (lost !== null) throw new RetainerAbort(lost);
      // US-B04.14: the run log of this period now reads drafted (a failure before settles here).
      recordRun(ctx, retainer.id, periodKey, 'drafted', null, invoiceId);
      // US-B04.18: a pending change reached by this fee becomes the record's terms (once nothing earlier waits).
      settlePendingChange(ctx, retainer.id, asOf);

      return ok({
        invoiceId,
        retainerId: retainer.id,
        periodKey,
        existing: false,
        feeRappen: billFee ? feeRappen : 0,
        settledPeriods: timeKeys,
        overageValueRappen: overageValue,
        overCapMinutes,
        writtenOffMinutes,
        carriedOverMinutes: carriedOver,
        // The over_cap automation event's entity id: the retainer when there is overage, else null so
        // the dispatch's null-collapse emits no occurrence for a within-cap period.
        overCapRef: overCapMinutes > 0 ? retainer.id : null,
        ...passWarnings(
          created ?? ok({}),
          foreign.length > 0 ? [{ code: 'foreign_currency_time', entryIds: foreign, currency: retainer.currency, billedBy: 'billing_generate_invoice' }] : [],
        ),
      });
    };

    return run;
  };

  try {
    if (typeof idempotencyKey === 'string' && idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, 'retainer_generate_invoice', attempt);
    }
    return ctx.store.tx(attempt);
  } catch (e) {
    if (e instanceof RetainerAbort) return e.result;
    // Critic 0424 (finding 6): a concurrent run on another connection drafted this period between the
    // pre-check and the write. The fee-once index refused the second fee draw and the tx rolled back, so
    // nothing of this attempt landed: answer the period's existing draft and let the run continue.
    if (isUniqueViolation(e)) {
      const winner = feeDraw(ctx, outer.id, periodKey);
      if (winner !== undefined) {
        return ok({ invoiceId: winner.invoice_id, retainerId: outer.id, periodKey, existing: true, overCapRef: null });
      }
    }
    throw e;
  }
}

/** A SQLite UNIQUE constraint failure (better-sqlite3 code SQLITE_CONSTRAINT_UNIQUE). */
function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || (e instanceof Error && e.message.includes('UNIQUE constraint failed'));
}

/**
 * Critic 0424 (finding 1): how many of a period's fee draws (or time settlements) belong to a VOIDED draft.
 * The next one takes this as its draft_seq, so the once-only index admits exactly one live row per period.
 * Tenant-scoped.
 */
function voidedCount(ctx: WorkspaceContext, what: 'fee' | 'settlement', retainerId: string, periodKey: string): number {
  const sql =
    what === 'fee'
      ? `SELECT COUNT(*) AS n FROM retainer_draws d WHERE d.workspace_id = ? AND d.retainer_id = ? AND d.period_key = ? AND d.kind = 'fee'
           AND EXISTS (SELECT 1 FROM retainer_draws v WHERE v.kind = 'void' AND v.workspace_id = d.workspace_id AND v.invoice_id = d.invoice_id)`
      : `SELECT COUNT(*) AS n FROM retainer_time_settlement d WHERE d.workspace_id = ? AND d.retainer_id = ? AND d.period_key = ?
           AND EXISTS (SELECT 1 FROM retainer_draws v WHERE v.kind = 'void' AND v.workspace_id = d.workspace_id AND v.invoice_id = d.invoice_id)`;
  return (ctx.store.db.prepare(sql).get(ctx.workspaceId, retainerId, periodKey) as { n: number }).n;
}


/** ISO day plus n days (UTC calendar). */
function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * US-B04.15: the fee line's words. The Mandat's own `feeText` with its `{Periode}` placeholder replaced by
 * the period in the contact's language; a text without the placeholder gets the period appended once; no
 * text is US-B04.9's default ("Pauschale Juni 2026").
 */
export function mandateFeeText(retainer: Pick<RetainerRow, 'fee_text'>, period: RetainerPeriod, periodKey: string, lang: ReturnType<typeof mandateLang>): string {
  const text = typeof retainer.fee_text === 'string' ? retainer.fee_text.trim() : '';
  if (text.length === 0) return feeLineText(period, periodKey, lang);
  const label = periodLabel(period, periodKey, lang);
  return text.includes('{Periode}') ? text.split('{Periode}').join(label) : `${text}, ${label}`;
}

/** One entry's portions in a settled period (minutes and round-once values). */
interface Portion {
  entryId: string;
  day: string;
  rateMinor: number;
  coveredMinutes: number;
  coveredValue: number;
  billedMinutes: number;
  billedValue: number;
  carriedMinutes: number;
  writtenOffMinutes: number;
  writtenOffValue: number;
}

interface PeriodPlan {
  key: string;
  portions: Portion[];
  /** The carry this period hands the next (negative: overuse taken from it, US-B04.21). */
  carryOut: number;
}

/**
 * THE PLAN OF ONE PERIOD'S TIME (pure). The coverage computation (§4, unchanged) splits each entry into a
 * covered and an over-cap portion; W1 then decides what the over-cap portion does:
 *  - `overuse` = `carry` (US-B04.21): it is carried into the next period as a negative rollover, never
 *    billed; the last period before the Mandat's agreed end bills it instead (no next period exists);
 *  - `capMode` = `ceiling` (US-B04.22, "Kostendach"): the period bills at most `cap_rappen` in all (the fee
 *    plus over-cap lines); what lies beyond is `written_off`. The cap does not limit the covered time here;
 *  - otherwise (default) it is billed, as today.
 * The positive rollover is capped at `rollover_max_minutes` (US-B04.21; empty: no limit).
 */
export function planPeriod(ctx: WorkspaceContext, retainer: RetainerRow, key: string, entries: readonly EligibleTimeRow[], carryIn: number): PeriodPlan {
  const period = retainer.period as RetainerPeriod;
  const ceiling = capModeOf(retainer) === 'ceiling' && retainer.cap_rappen !== null;
  const final = typeof retainer.ends_on === 'string' && retainer.ends_on < periodEndExclusiveOf(period, key);
  const carry = overuseOf(retainer) === 'carry' && !final;
  const coverage = computeCoverage(includedMinutesOf(retainer), carryIn, ceiling ? null : retainer.cap_rappen, entries);
  let budget = ceiling ? Math.max(0, (retainer.cap_rappen as number) - retainer.fee_rappen) : Number.POSITIVE_INFINITY;
  const day = new Map(entries.map((e) => [e.id, workDay(ctx, e)]));
  let carried = 0;
  const portions: Portion[] = coverage.splits.map((s) => {
    const p: Portion = {
      entryId: s.entryId,
      day: day.get(s.entryId) as string,
      rateMinor: s.rateMinor,
      coveredMinutes: s.coveredMinutes,
      coveredValue: s.coveredValue,
      billedMinutes: 0,
      billedValue: 0,
      carriedMinutes: 0,
      writtenOffMinutes: 0,
      writtenOffValue: 0,
    };
    if (s.overageMinutes <= 0) return p;
    if (carry) {
      p.carriedMinutes = s.overageMinutes;
      carried += s.overageMinutes;
    } else if (ceiling) {
      const billed = budget === Number.POSITIVE_INFINITY ? s.overageMinutes : maxMinutesWithinValue(s.overageMinutes, s.rateMinor, budget);
      p.billedMinutes = billed;
      p.billedValue = entryValueMinor(billed, s.rateMinor);
      budget -= p.billedValue;
      p.writtenOffMinutes = s.overageMinutes - billed;
      p.writtenOffValue = entryValueMinor(p.writtenOffMinutes, s.rateMinor);
    } else {
      p.billedMinutes = s.overageMinutes;
      p.billedValue = s.overageValue;
    }
    return p;
  });
  const limit = retainer.rollover_max_minutes ?? null;
  const positive = retainer.rollover === 1 && coverage.unusedMinutes > 0 ? (limit === null ? coverage.unusedMinutes : Math.min(coverage.unusedMinutes, limit)) : 0;
  // Under `carry` the deficit moves on: the carried over-cap minutes, plus a coverage that was already
  // negative (an earlier overuse larger than this period's hours) and was not used up by entries.
  const carryOut = carry ? positive - carried + Math.min(0, coverage.coverageMinutes) : positive;
  return { key, portions, carryOut };
}

/** US-B04.14: upsert the run log row of (retainer, period). Tenant-scoped; a status read model, not money. */
function recordRun(ctx: WorkspaceContext, retainerId: string, periodKey: string, outcome: 'drafted' | 'failed', errorCode: string | null, invoiceId: string | null): void {
  const now = ctx.clock.now();
  const row = ctx.store.db
    .prepare('SELECT id FROM retainer_run WHERE workspace_id = ? AND retainer_id = ? AND period_key = ?')
    .get(ctx.workspaceId, retainerId, periodKey) as { id: string } | undefined;
  if (row === undefined) {
    ctx.store.db
      .prepare('INSERT INTO retainer_run (id, workspace_id, retainer_id, period_key, outcome, error_code, invoice_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('retainer_run'), ctx.workspaceId, retainerId, periodKey, outcome, errorCode, invoiceId, now, now);
  } else {
    ctx.store.db
      .prepare('UPDATE retainer_run SET outcome = ?, error_code = ?, invoice_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(outcome, errorCode, invoiceId, now, ctx.workspaceId, row.id);
  }
}

/** US-B04.14: the open failures of the book (or of one Mandat), oldest first: what still needs a person. */
export function failedRuns(ctx: WorkspaceContext, retainerId?: string): { retainerId: string; periodKey: string; error: string; at: string }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT retainer_id, period_key, error_code, updated_at FROM retainer_run
        WHERE workspace_id = ? AND outcome = 'failed' ${retainerId !== undefined ? 'AND retainer_id = ?' : ''}
        ORDER BY retainer_id, period_key`,
    )
    .all(...(retainerId !== undefined ? [ctx.workspaceId, retainerId] : [ctx.workspaceId])) as { retainer_id: string; period_key: string; error_code: string | null; updated_at: string }[];
  return rows.map((r) => ({ retainerId: r.retainer_id, periodKey: r.period_key, error: r.error_code ?? 'unknown', at: r.updated_at }));
}

/** D234 W1 (US-B04.13): the most periods one Mandat drafts in one run (A12's catch-up cap). */
export const RETAINER_CATCH_UP_CAP = 24;

export interface RunDueInput {
  asOf?: string;
  actor?: string;
  idempotencyKey?: string;
}

/**
 * US-B04.2: bill every active retainer's due-but-unbilled periods as of `asOf`. Iterates the
 * `retainer` table directly (never an A12 `recurring_schedule`, §3) and calls the shared per-period
 * generation, which is idempotent per period via the fee-draw guard, so re-running the tick at any
 * cadence bills each period exactly once. SELF-KEYED: the per-period guard is the discriminator, not a
 * caller key. Each period is its own transaction, so one retainer's failure never rolls back another's.
 *
 * D234 W1: at most `RETAINER_CATCH_UP_CAP` periods per Mandat per run (US-B04.13: 30 missed periods draft
 * 24, then 6 on the next run); a failure is recorded on the run log and retried next run (US-B04.14), and
 * never stops the other Mandate. Under `arrears` an ended period whose fee was billed in advance gets its
 * time settled on its own; a Mandat past its agreed end settles its last time and ends (US-B04.20).
 */
export function runDue(ctx: WorkspaceContext, input: RunDueInput = {}): Result {
  const at = ctx.clock.now(); // the run's one clock read (critic EBD-3)
  const asOf = typeof input.asOf === 'string' && input.asOf.length >= 10 ? input.asOf.slice(0, 10) : bookToday(ctx, at);
  const retainers = ctx.store.db
    .prepare("SELECT * FROM retainer WHERE workspace_id = ? AND status = 'active' ORDER BY created_at, id")
    .all(ctx.workspaceId) as RetainerRow[];

  const generated: { retainerId: string; periodKey: string; invoiceId: string | null }[] = [];
  const existing: { retainerId: string; periodKey: string; invoiceId: string | null }[] = [];
  const failed: { retainerId: string; periodKey: string; error: string }[] = [];
  const ended: string[] = [];

  for (const retainer of retainers) {
    const feePending = new Set(feePendingPeriods(ctx, retainer, asOf));
    const advance = feeTimingOf(retainer) === 'advance';
    const pastEnd = typeof retainer.ends_on === 'string' && asOf > retainer.ends_on;
    // Fee periods in order; an ended period with open time only where no later fee will carry it.
    const todo = pendingPeriods(ctx, retainer, asOf).filter((k) => feePending.has(k) || !advance || pastEnd);
    let budget = RETAINER_CATCH_UP_CAP;
    let stopped = false;
    for (const periodKey of todo) {
      if (budget <= 0) {
        stopped = true;
        break;
      }
      budget -= 1;
      const res = generateForPeriod(ctx, retainer, periodKey, asOf, at);
      if (res.ok) {
        const r = res as unknown as { invoiceId: string | null; existing?: boolean };
        if (r.existing === true) existing.push({ retainerId: retainer.id, periodKey, invoiceId: r.invoiceId });
        else generated.push({ retainerId: retainer.id, periodKey, invoiceId: r.invoiceId });
      } else {
        const code = (res as unknown as { error: string }).error;
        failed.push({ retainerId: retainer.id, periodKey, error: code });
        ctx.store.tx(() => recordRun(ctx, retainer.id, periodKey, 'failed', code, null));
      }
    }
    // US-B04.20: past its agreed end with nothing left to bill, the Mandat ends.
    if (pastEnd && !stopped && pendingPeriods(ctx, retainer, asOf).length === 0) {
      ctx.store.tx(() => {
        ctx.store.db.prepare("UPDATE retainer SET status = 'ended', updated_at = ? WHERE workspace_id = ? AND id = ?").run(ctx.clock.now(), ctx.workspaceId, retainer.id);
        // D234 W5 (US-A12.23): the tick's own end is in the Mandat's history, under the tick's actor.
        recordRetainerHistory(ctx, retainer.id, 'retainer_closed');
      });
      ended.push(retainer.id);
    }
  }
  return ok({ generated, existing, failed, ended, failedRef: failed[0]?.retainerId ?? null });
}

export interface BurnDownInput {
  retainerId?: string;
  periodKey?: string;
}

/**
 * US-B04.3: the drawdown/burn-down read model (P5), computed live, never a cached counter. For a
 * GENERATED period it reads the frozen draw ledger; for the CURRENT in-flight period it simulates the
 * coverage split over live approved time, so the bar is honest before and after generation. An empty
 * period reads consumed 0 and remaining = included + carryover, and the period still bills the full
 * fee (a retainer bills availability, OR 394 ff.).
 */
export function burnDown(ctx: WorkspaceContext, input: BurnDownInput): Result {
  if (typeof input.retainerId !== 'string' || input.retainerId.length === 0) {
    return err('invalid_input', { field: 'retainerId' });
  }
  const retainer = readRetainer(ctx, input.retainerId);
  if (retainer === undefined) return err('retainer_not_found', { retainerId: input.retainerId });
  const period = retainer.period as RetainerPeriod;
  const periodKey = isPeriodKey(period, input.periodKey) ? input.periodKey : periodKeyOf(period, today(ctx));

  const includedMinutes = includedMinutesOf(retainer);
  const carryIn = carryoverInMinutes(ctx, retainer.id, periodKey);
  const coverageMinutes = includedMinutes + carryIn;
  const generated = feeDraw(ctx, retainer.id, periodKey) !== undefined;

  let coveredMinutes: number;
  let coveredValueRappen: number;
  let overCapMinutes: number;
  // US-B04.22: minutes beyond a Kostendach ("über Kostendach, nicht verrechnet"), read from the ledger.
  let writtenOffMinutes = 0;
  if (generated) {
    // Read the frozen ledger: covered = time draws with no invoice line, overage = time draws with one.
    const covered = ctx.store.db
      .prepare(
        "SELECT COALESCE(SUM(minutes),0) AS m, COALESCE(SUM(amount_rappen),0) AS v FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'time' AND invoice_line_id IS NULL",
      )
      .get(ctx.workspaceId, retainer.id, periodKey) as { m: number; v: number };
    const over = ctx.store.db
      .prepare(
        "SELECT COALESCE(SUM(minutes),0) AS m FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'time' AND invoice_line_id IS NOT NULL",
      )
      .get(ctx.workspaceId, retainer.id, periodKey) as { m: number };
    coveredMinutes = covered.m;
    coveredValueRappen = covered.v;
    overCapMinutes = over.m;
    writtenOffMinutes = (ctx.store.db
      .prepare("SELECT COALESCE(SUM(minutes),0) AS m FROM retainer_draws_live WHERE workspace_id = ? AND retainer_id = ? AND period_key = ? AND kind = 'written_off'")
      .get(ctx.workspaceId, retainer.id, periodKey) as { m: number }).m;
  } else {
    // US-B04.22: under a Kostendach the cap bounds the bill, not the covered time.
    const coverageCap = capModeOf(retainer) === 'ceiling' ? null : retainer.cap_rappen;
    const coverage = computeCoverage(includedMinutes, carryIn, coverageCap, eligibleEntries(ctx, retainer, period, periodKey));
    coveredMinutes = coverage.coveredMinutes;
    coveredValueRappen = coverage.coveredValueRappen;
    overCapMinutes = coverage.overCapMinutes;
  }

  return ok({
    retainerId: retainer.id,
    periodKey,
    generated,
    includedMinutes,
    carryoverInMinutes: carryIn,
    coverageMinutes,
    consumedMinutes: coveredMinutes + overCapMinutes,
    coveredMinutes,
    remainingMinutes: Math.max(0, coverageMinutes - coveredMinutes),
    coverageValueRappen: coveredValueRappen,
    capRappen: retainer.cap_rappen,
    capMode: capModeOf(retainer),
    overCapMinutes,
    writtenOffMinutes,
  });
}
