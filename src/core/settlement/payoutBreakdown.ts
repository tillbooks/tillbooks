/**
 * D212 phase B (D216 W3), THE PAYOUT BOOKED WITH ALL ITS PARTS.
 *
 * A processor pays its balance out to the bank in one transfer; behind it are the sales, refunds, fees,
 * transfers to third parties and holds the settlement feed states (`payoutLink.ts`, the exact composition). The
 * owner's answer of 19.11.2026: the payout's bank line is booked as ONE entry with that real content (the sale
 * with its output VAT, the transfer, the processor's fees with their input VAT, the reserve that stays on the
 * clearing account), never as a bank-to-clearing transfer with the turnover imported apart. This module PLANS
 * that booking; `bankBooking.ts` (a bank line) and `bookSettlementPayout` below (a payout of 0.00, which never
 * reaches a bank line) post it, and both mark the members they booked so the import can never book them twice.
 *
 * WHICH EVENTS ARE BOOKED (the owner's answer of 19.11.2026): every OPEN event of the source up to the entry's
 * day (the bank line's booking date, or the payout day of a 0.00 payout), the payout's own composition and every
 * other event the payout did not name (a sale behind an earlier payout of 0.00, a service fee charged in between),
 * so the books follow the processor balance once a payout books. "Open" is exactly what the import would book now, by the import's own steps in its own
 * order (`importSettlement.ts`): an event already booked by an import (`settlement_event`) stays out (its
 * clearing leg is on the books), so does one a person keeps off the import (`handled_outside`, `ignored`), one
 * before the source's from-date, a test event the test settings skip, a kind the template skips or leaves to a
 * person, a zero event, and one whose VAT the template cannot book exactly (`linesFor` refuses). Every member
 * that stays out stays ON THE CLEARING ACCOUNT, and the plan names why (`members[].outcome`).
 *
 * THE LINES ARE THE IMPORT'S: each booked member contributes the lines `linesFor` gives it (the contra account
 * with the STATED VAT to the Rappen, the VAT on 2200 / 1170 / 1171), less its clearing line. One taxed fee is one
 * line with its own VAT, so the input VAT is the sum of the stated VAT, never a VAT recomputed over a sum. The
 * entry then carries ONE clearing line: whatever the booked members do not explain (a reserve held, a member on
 * the clearing account, a residual the feed does not explain), so the clearing account keeps following the
 * processor balance. A bank line adds its bank leg; a 0.00 payout has none.
 *
 * THE RIGHT RETURN: a member is booked in the MWST period of its own day. Members in the period of the entry's
 * date (the bank line's booking date, or the payout day) ride in the ONE entry; members of ANY other period (earlier,
 * or later: a fee charged after the bank line in the next quarter) get one entry per period, dated on that period's
 * last member day, against the clearing account, so a sale behind a
 * payout that reaches the bank in the next quarter is still declared in its own quarter.
 *
 * THE SETTINGS (D172), read at plan time:
 *  - `settlement.book_with_bank_line`: `breakdown` (the default, the above), `members_via_clearing` (each booked
 *    member its own entry on its own day against the clearing account, and the bank line bank against clearing),
 *    `transfer_only` (the bank line moves the clearing account only; the import books the members; no plan).
 *  - `settlement.payout_residual`: `leave_on_clearing` (the default: a residual the members do not explain stays
 *    on the clearing account and the plan says how much) or `block` (no plan while a residual is unexplained).
 *
 * `planSha256` digests everything the booking would post and mark; the booking re-plans and refuses
 * `payout_breakdown_changed` when it differs, so what the person saw is what is booked.
 *
 * Pure reads, §H-TENANT on every query. Nothing here writes; `markBookedMembers` is the one writer, and it runs
 * inside the caller's transaction.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import type { LineInput } from '../ledger/postEntry.js';
import { postEntry } from '../ledger/postEntry.js';
import { getSetting } from '../settings/settings.js';
import { filingPeriodLabelOf } from '../vat/abrechnung.js';
import { checkTemplate, readSource, readStoredTemplate } from './template.js';
import type { KindRule, SettlementTemplate } from './template.js';
import type { SettlementEvent, SettlementKind } from './format.js';
import { linesFor } from './importSettlement.js';
import { compositionOf, payoutHasOpenBankLine, payoutsMatching, statedPayoutRefsOf } from './payoutLink.js';
import { swissTodayOf } from './dayMode.js';
import type { FeedEventRow } from './payoutLink.js';
import { activeOverridesOf } from './overrides.js';
import { isTestEvent, testEventsModeOf, testFeesModeOf, testSkips } from './flags.js';
import { latestStatedOf, restatementsOf } from './restated.js';

/** `settlement.book_with_bank_line` (the registry entry is the schema). */
export const PAYOUT_BOOKING_MODES = ['breakdown', 'transfer_only', 'members_via_clearing'] as const;
export type PayoutBookingMode = (typeof PAYOUT_BOOKING_MODES)[number];
/** `settlement.payout_residual`. */
export const PAYOUT_RESIDUAL_MODES = ['leave_on_clearing', 'block'] as const;
export type PayoutResidualMode = (typeof PAYOUT_RESIDUAL_MODES)[number];

/** Why a member is (or is not) booked by the plan. */
export const PAYOUT_MEMBER_OUTCOMES = [
  'booked',
  'already_imported',
  'handled_outside',
  'ignored',
  'before_from_date',
  'test_event',
  'template_skip',
  'needs_attention',
  'zero_amount',
  'refused',
] as const;
export type PayoutMemberOutcome = (typeof PAYOUT_MEMBER_OUTCOMES)[number];

export function payoutBookingModeOf(ctx: WorkspaceContext): PayoutBookingMode {
  const v = getSetting<string>(ctx, 'settlement.book_with_bank_line');
  return v === 'transfer_only' || v === 'members_via_clearing' ? v : 'breakdown';
}

export function payoutResidualModeOf(ctx: WorkspaceContext): PayoutResidualMode {
  return getSetting<string>(ctx, 'settlement.payout_residual') === 'block' ? 'block' : 'leave_on_clearing';
}

export interface PayoutMemberView {
  eventId: string;
  kind: string;
  day: string;
  amountMinor: number;
  netMinor: number;
  vatMinor: number | null;
  /**
   * The processor's words for the member (the feed's `description`, first sighting), or null. Display only: it is
   * outside the digest (`planSha256` hashes the entries and the legs, never the members) and books nothing.
   */
  description: string | null;
  test: boolean;
  /** True for an event that states this payout's id (its composition); false for another open event up to the day. */
  inPayout: boolean;
  outcome: PayoutMemberOutcome;
  /** For `refused`: the import's refusal code. */
  code?: string;
  /** For `booked`: the index in `entries` of the entry that books it. */
  entryIndex?: number;
}

export interface PlannedEntry {
  /** `line`: the bank line's entry (or, for a 0.00 payout, the payout day's); `period`: an earlier MWST period's; `member`: one member (`members_via_clearing`). */
  role: 'line' | 'period' | 'member';
  date: string;
  /** The MWST filing period of `date`. */
  period: string;
  lines: LineInput[];
  /** The members this entry books. */
  eventIds: string[];
}

/** One leg of the line entry as a bank booking reads it: `amountMinor` in the line's direction, the stated VAT beside it. */
export interface PayoutLeg {
  accountId: string;
  amountMinor: number;
  taxCode?: string;
  taxAmountMinor?: number;
  /** The member it books, absent on the clearing leg. */
  eventId?: string;
}

/**
 * UI pilot unit 2 (per-leg overrides, `payoutLegOverrides.ts`): the line OBJECTS a member's leg put into the line
 * entry (its net line and, when it carries VAT, its VAT line, in `linesFor`'s order) and the member's day, recorded
 * where `assemblePlan` pushes them. Keyed by the leg object itself, so it is never part of the digest, of the
 * plan's JSON or of any answer; the clearing leg has no slot. Only a plan this module assembled has slots.
 */
const LEG_SLOTS = new WeakMap<PayoutLeg, { lines: readonly LineInput[]; day: string }>();

/** The line entry's lines of one member leg of a plan `planPayout` assembled, or undefined (the clearing leg). */
export function legSlotOf(leg: PayoutLeg): { lines: readonly LineInput[]; day: string } | undefined {
  return LEG_SLOTS.get(leg);
}

export type PayoutPlan = {
  system: string;
  processor: string;
  /** The payout, or null for the plan of a source's open events with no bank line (`planOpenEvents`). */
  payoutEventId: string | null;
  /** For the open-events plan: the last day it books. */
  throughDay?: string;
  payoutId: string | null;
  payoutDay: string;
  /** The payout as the feed states it (negative: it leaves the processor balance). */
  payoutAmountMinor: number;
  mode: Exclude<PayoutBookingMode, 'transfer_only'>;
  residualMode: PayoutResidualMode;
  basis: 'refs' | 'partial' | 'none';
  residualMinor: number;
  clearingAccountId: string;
  /** What stays on the clearing account from this booking, signed debit-positive (a reserve held is positive). */
  clearingMinor: number;
  members: PayoutMemberView[];
  /** `entries[0]` is always the line entry. */
  entries: PlannedEntry[];
  /** The line entry's legs (bank line only; empty for a 0.00 payout). They sum to the line amount. */
  legs: PayoutLeg[];
  planSha256: string;
};

/** The refusals, one sentence each, for an agent or a person reading the answer. */
export const PAYOUT_PLAN_REFUSALS: Readonly<Record<string, string>> = {
  payout_not_found: 'the settlement feed never showed TILL a payout with this id',
  payout_not_this_line: 'the bank line is not this payout: a payout matches a line coming in of its amount within three days of its arrival',
  settlement_template_missing: 'the source has no booking template: set_settlement_template first',
  payout_residual: 'the payout\'s members do not explain it (settlement.payout_residual = block): the residual is not booked',
  payout_transfer_only: 'settlement.book_with_bank_line is transfer_only: the bank line moves the clearing account only and the import books the members',
  payout_not_zero: 'a payout that is not 0.00 reaches the bank: book it with its bank line',
  payout_nothing_to_book: 'no member of this payout is left to book',
  payout_breakdown_changed: 'what the payout would book differs from the plan you saw (planSha256): read it again',
  open_events_within_grace: 'an open event waits for its payout\'s bank line for settlement.open_event_grace_days: book it through a day at least that long ago',
};

function refuse(code: string, extra: Record<string, unknown> = {}): Err {
  return err(code, { ...extra, reason: PAYOUT_PLAN_REFUSALS[code] ?? code }) as Err;
}

function sided(account: string, signedMinor: number): LineInput {
  return signedMinor > 0 ? { account, debit: signedMinor } : { account, credit: 0 - signedMinor };
}

function signedOf(l: LineInput): number {
  return (l.debit ?? 0) - (l.credit ?? 0);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function readPayoutRow(ctx: WorkspaceContext, system: string, processor: string, payoutEventId: string): FeedEventRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT rowid, source_system, source_processor, event_id, kind, day, amount_minor, net_minor, vat_minor, payout_ref, test, refs_json
         FROM settlement_feed_event
        WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ? AND kind IN ('bank_payout', 'bank_payout_summary')`,
    )
    .get(ctx.workspaceId, system, processor, payoutEventId) as FeedEventRow | undefined;
}

/**
 * D216 critic F2: an event as the producer states it NOW. `settlement_feed_event` keeps the first sighting and is
 * immutable; a later sighting with other figures is a `restated` row (`restated.ts`). The plan books the latest
 * stated figures (as the pre-filing check reads them), never the first ones, so the mark it writes, which records
 * every restatement it saw, is true.
 */
function latestFigures<T extends { eventId: string; kind: string; day: string; amountMinor: number; netMinor: number; vatMinor: number | null }>(
  ctx: WorkspaceContext,
  system: string,
  processor: string,
  e: T,
): T {
  const latest = latestStatedOf(ctx, system, processor, e.eventId);
  if (latest === undefined || latest.restatements === 0) return e;
  const f = latest.figures;
  return { ...e, kind: f.kind, day: f.day, amountMinor: f.amountMinor, netMinor: f.netMinor, vatMinor: f.vatMinor };
}

/** The import's decision for one member, in the import's own order (module header). */
function memberOutcome(
  ctx: WorkspaceContext,
  src: { system: string; processor: string },
  template: SettlementTemplate,
  fromDate: string | null,
  modes: { events: 'skip' | 'book'; fees: 'book' | 'skip' },
  e: { eventId: string; kind: string; day: string; amountMinor: number; netMinor: number; vatMinor: number | null },
): { outcome: PayoutMemberOutcome; code?: string; lines?: LineInput[] } {
  const stored = ctx.store.db
    .prepare('SELECT 1 AS s FROM settlement_event WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND event_id = ?')
    .get(ctx.workspaceId, src.system, src.processor, e.eventId);
  if (stored !== undefined) return { outcome: 'already_imported' };
  const kept = activeOverridesOf(ctx, src.system, src.processor, e.eventId).get(e.eventId);
  if (kept !== undefined) return { outcome: kept.source === 'ignored' ? 'ignored' : 'handled_outside' };
  if (fromDate !== null && e.day < fromDate) return { outcome: 'before_from_date' };
  if (testSkips(e.kind, modes) && isTestEvent(ctx, src.system, src.processor, e.eventId)) return { outcome: 'test_event' };
  const rule = template.kinds[e.kind as SettlementKind] as KindRule | undefined;
  if (rule === undefined || rule.action === 'attention') return { outcome: 'needs_attention' };
  if (rule.action === 'skip') return { outcome: 'template_skip' };
  if (e.amountMinor === 0 && e.netMinor === 0 && (e.vatMinor ?? 0) === 0) return { outcome: 'zero_amount' };
  const asEvent = { id: e.eventId, kind: e.kind, day: e.day, amountMinor: e.amountMinor, netMinor: e.netMinor, vatMinor: e.vatMinor } as unknown as SettlementEvent;
  const built = linesFor(ctx, template, rule, asEvent);
  if ('code' in built) return { outcome: 'refused', code: built.code };
  return { outcome: 'booked', lines: built.lines };
}

/** The input of a plan: the payout, and the bank line that carries it (absent for a 0.00 payout). */
export interface PlanPayoutInput {
  system: string;
  processor: string;
  payoutEventId: string;
  /** The bank line: its ledger account, its booking date and its amount (positive, money in). */
  line?: { bankTxnId: string; ledgerAccountId: string; date: string; amountMinor: number };
}

/** Plan the booking of one payout (module header). Answers the plan or the refusal; writes nothing. */
export function planPayout(ctx: WorkspaceContext, input: PlanPayoutInput): Result<PayoutPlan> {
  const { system, processor, payoutEventId, line } = input;
  const payout = readPayoutRow(ctx, system, processor, payoutEventId);
  if (payout === undefined) return refuse('payout_not_found', { system, processor, payoutEventId });
  const mode = payoutBookingModeOf(ctx);
  if (mode === 'transfer_only') return refuse('payout_transfer_only', { setting: 'settlement.book_with_bank_line' });
  if (line !== undefined) {
    const matches = payoutsMatching(ctx, { amountMinor: line.amountMinor, day: line.date }, null);
    if (!matches.some((m) => m.row.source_system === system && m.row.source_processor === processor && m.row.event_id === payoutEventId)) {
      return refuse('payout_not_this_line', { bankTxnId: line.bankTxnId, payoutEventId });
    }
  } else if (payout.amount_minor !== 0) {
    return refuse('payout_not_zero', { payoutEventId, amountMinor: payout.amount_minor });
  }
  const stored = readStoredTemplate(ctx, system, processor);
  if (stored === null) return refuse('settlement_template_missing', { system, processor });
  const checked = checkTemplate(ctx, stored.template);
  if (checked !== null) return checked as Err;
  const template = stored.template;
  const composition = compositionOf(ctx, payout);
  const residualMode = payoutResidualModeOf(ctx);
  // D216 critic N11: the composition names WHICH events are the payout's (by their stated payout id), but its
  // figures are the first sightings. The residual is judged on the LATEST stated figures, the ones the plan books
  // (critic F2), so a restatement that breaks the composition blocks under `block` and is shown under
  // `leave_on_clearing`, never hidden behind a first-sighting residual of 0.
  const latestSum = composition.events.reduce((sum, ev) => sum + latestFigures(ctx, system, processor, ev).amountMinor, 0);
  const residualMinor = composition.events.length === 0 ? composition.residualMinor : latestSum + payout.amount_minor;
  const basis: PayoutPlan['basis'] = composition.events.length === 0 ? 'none' : residualMinor === 0 ? 'refs' : 'partial';
  if (residualMode === 'block' && basis !== 'refs' && residualMinor !== 0) {
    return refuse('payout_residual', { residualMinor, setting: 'settlement.payout_residual' });
  }
  const fromDate =
    (ctx.store.db
      .prepare('SELECT from_date FROM settlement_source WHERE workspace_id = ? AND source_system = ? AND source_processor = ?')
      .get(ctx.workspaceId, system, processor) as { from_date: string } | undefined)?.from_date ?? null;
  const modes = { events: testEventsModeOf(ctx), fees: testFeesModeOf(ctx) };

  const lineDate = line?.date ?? payout.day;
  const members: PayoutMemberView[] = [];
  const bookedLines = new Map<string, LineInput[]>();
  for (const first of composition.events) {
    const e = latestFigures(ctx, system, processor, first);
    const decided = memberOutcome(ctx, { system, processor }, template, fromDate, modes, e);
    const view: PayoutMemberView = {
      eventId: e.eventId,
      kind: e.kind,
      day: e.day,
      amountMinor: e.amountMinor,
      netMinor: e.netMinor,
      vatMinor: e.vatMinor,
      description: first.description,
      test: e.test,
      inPayout: true,
      outcome: decided.outcome,
      ...(decided.code !== undefined ? { code: decided.code } : {}),
    };
    if (decided.lines !== undefined) bookedLines.set(e.eventId, decided.lines);
    members.push(view);
  }
  // The owner's answer of 19.11.2026 (D216 W3 brief): the booking takes EVERY open event of the source up to its
  // day, not only the payout's composition: a sale behind an earlier payout of 0.00 and every service fee the
  // processor charged in between are on the books once a payout books. "Open" is what the import would book now
  // (or refuses, so a person sees it); an event the import booked, a person kept off, a test, a template skip
  // stays where it is and is not listed again.
  const listed = new Set(members.map((m) => m.eventId));
  const others = ctx.store.db
    .prepare(
      `SELECT event_id, kind, day, amount_minor, net_minor, vat_minor, description FROM settlement_feed_event
        WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND kind NOT IN ('bank_payout', 'bank_payout_summary') AND day <= ?
        ORDER BY day, rowid`,
    )
    .all(ctx.workspaceId, system, processor, lineDate) as { event_id: string; kind: string; day: string; amount_minor: number; net_minor: number; vat_minor: number | null; description: string | null }[];
  for (const o of others) {
    if (listed.has(o.event_id)) continue;
    const e = latestFigures(ctx, system, processor, { eventId: o.event_id, kind: o.kind, day: o.day, amountMinor: o.amount_minor, netMinor: o.net_minor, vatMinor: o.vat_minor });
    if (e.day > lineDate) continue;
    const decided = memberOutcome(ctx, { system, processor }, template, fromDate, modes, e);
    if (decided.outcome !== 'booked' && decided.outcome !== 'refused') continue;
    members.push({
      ...e,
      description: o.description,
      test: isTestEvent(ctx, system, processor, o.event_id),
      inPayout: false,
      outcome: decided.outcome,
      ...(decided.code !== undefined ? { code: decided.code } : {}),
    });
    if (decided.lines !== undefined) bookedLines.set(o.event_id, decided.lines);
  }

  return ok<PayoutPlan>(
    assemblePlan(ctx, {
      system,
      processor,
      payoutEventId,
      payoutId: payout.payout_ref,
      payoutDay: payout.day,
      payoutAmountMinor: payout.amount_minor,
      mode,
      residualMode,
      basis,
      residualMinor,
      template,
      members,
      bookedLines,
      lineDate,
      ...(line !== undefined ? { line } : {}),
    }),
  );
}

interface AssembleInput {
  system: string;
  processor: string;
  payoutEventId: string | null;
  payoutId: string | null;
  payoutDay: string;
  payoutAmountMinor: number;
  mode: Exclude<PayoutBookingMode, 'transfer_only'>;
  residualMode: PayoutResidualMode;
  basis: PayoutPlan['basis'];
  residualMinor: number;
  template: SettlementTemplate;
  members: PayoutMemberView[];
  bookedLines: Map<string, LineInput[]>;
  lineDate: string;
  line?: { bankTxnId: string; ledgerAccountId: string; date: string; amountMinor: number };
  throughDay?: string;
}

/** The entries, legs and digest of a plan from its decided events (module header). Shared by both plans. */
function assemblePlan(ctx: WorkspaceContext, a: AssembleInput): PayoutPlan {
  const { template, members, bookedLines, lineDate, line, mode } = a;
  const clearing = template.clearingAccountId;
  const linePeriod = filingPeriodLabelOf(ctx, lineDate);
  // The line entry first; then, by mode, one entry per earlier MWST period or one per member.
  const lineEntry: PlannedEntry = { role: 'line', date: lineDate, period: linePeriod, lines: [], eventIds: [] };
  const entries: PlannedEntry[] = [lineEntry];
  const legs: PayoutLeg[] = [];
  const contraOf = (lines: readonly LineInput[]): LineInput[] => lines.filter((l) => l.account !== clearing);
  let lineMembersSum = 0;
  const byPeriod = new Map<string, PlannedEntry>();
  for (const m of members) {
    const lines = bookedLines.get(m.eventId);
    if (lines === undefined) continue;
    if (mode === 'members_via_clearing') {
      m.entryIndex = entries.length;
      entries.push({ role: 'member', date: m.day, period: filingPeriodLabelOf(ctx, m.day), lines: [...lines], eventIds: [m.eventId] });
      continue;
    }
    const period = filingPeriodLabelOf(ctx, m.day);
    // D216 critic F3: ONLY a member of the line's own MWST period rides in the line entry. A member of any other
    // period, earlier or later (a fee the processor charges after the bank line, in the next quarter), gets the
    // entry of its own period, dated on that period's last member day, so its VAT is declared where it belongs.
    if (period === linePeriod) {
      m.entryIndex = 0;
      lineEntry.eventIds.push(m.eventId);
      const own = contraOf(lines);
      lineEntry.lines.push(...own);
      lineMembersSum += m.amountMinor;
      const rule = template.kinds[m.kind as SettlementKind] as Extract<KindRule, { action: 'book' }>;
      const taxed = lines.find((l) => l.account === rule.accountId && l.taxCode !== undefined);
      const leg: PayoutLeg = {
        accountId: rule.accountId,
        amountMinor: m.amountMinor,
        ...(taxed !== undefined && taxed.taxCode !== undefined ? { taxCode: taxed.taxCode, taxAmountMinor: taxed.taxAmount ?? 0 } : {}),
        eventId: m.eventId,
      };
      legs.push(leg);
      // UI pilot unit 2: the very line objects this leg put into the line entry, for a per-leg override.
      LEG_SLOTS.set(leg, { lines: own, day: m.day });
      continue;
    }
    let group = byPeriod.get(period);
    if (group === undefined) {
      group = { role: 'period', date: m.day, period, lines: [], eventIds: [] };
      byPeriod.set(period, group);
    }
    if (m.day > group.date) group.date = m.day;
    group.eventIds.push(m.eventId);
    group.lines.push(...contraOf(lines));
  }
  for (const group of [...byPeriod.values()].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))) {
    const contra = group.lines.reduce((sum, l) => sum + signedOf(l), 0);
    if (contra !== 0) group.lines.push(sided(clearing, 0 - contra));
    for (const m of members) if (group.eventIds.includes(m.eventId)) m.entryIndex = entries.length;
    entries.push(group);
  }

  // The line entry's bank leg and its ONE clearing line (module header).
  const bankMinor = line?.amountMinor ?? 0;
  if (line !== undefined) lineEntry.lines.unshift({ account: line.ledgerAccountId, debit: bankMinor });
  const rest = lineEntry.lines.reduce((sum, l) => sum + signedOf(l), 0);
  if (rest !== 0) lineEntry.lines.push(sided(clearing, 0 - rest));
  const clearingMinor = entries.reduce((sum, en) => sum + en.lines.filter((l) => l.account === clearing).reduce((x, l) => x + signedOf(l), 0), 0);
  if (line !== undefined) {
    const clearingLeg = bankMinor - lineMembersSum;
    if (clearingLeg !== 0) legs.push({ accountId: clearing, amountMinor: clearingLeg });
  }

  const digest = createHash('sha256')
    .update(
      canonicalJson({
        system: a.system,
        processor: a.processor,
        payoutEventId: a.payoutEventId,
        throughDay: a.throughDay ?? null,
        mode,
        bankTxnId: line?.bankTxnId ?? null,
        entries: entries.map((en) => ({ date: en.date, eventIds: en.eventIds, lines: en.lines })),
        legs,
      }),
    )
    .digest('hex');

  return {
    system: a.system,
    processor: a.processor,
    payoutEventId: a.payoutEventId,
    payoutId: a.payoutId,
    payoutDay: a.payoutDay,
    payoutAmountMinor: a.payoutAmountMinor,
    mode,
    residualMode: a.residualMode,
    basis: a.basis,
    residualMinor: a.residualMinor,
    clearingAccountId: clearing,
    clearingMinor,
    members,
    entries,
    legs,
    planSha256: digest,
    ...(a.throughDay !== undefined ? { throughDay: a.throughDay } : {}),
  };
}

// --- open events with no bank line (D216 W3, the orchestrator's answer 1) ------------------------------------

/** `settlement.open_event_grace_days`: how long an open event may wait for its payout's bank line (default 7). */
export function openEventGraceDaysOf(ctx: WorkspaceContext): number {
  const v = getSetting<number>(ctx, 'settlement.open_event_grace_days');
  return Number.isSafeInteger(v) && v >= 0 ? v : 7;
}

/** The last day an open event may have to be booked without a bank line: today (Switzerland) less the grace. */
export function openEventCutoffOf(ctx: WorkspaceContext): string {
  const today = swissTodayOf(ctx);
  const d = new Date(`${today}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() - openEventGraceDaysOf(ctx));
  return d.toISOString().slice(0, 10);
}

/**
 * Does an open event wait for a bank line (so it is NOT booked as an open event)? It does while it states a
 * payout that is 0.00 (that payout's own Pendenz books it), or a payout that pays out money and either has a bank
 * line still OPEN (that line's breakdown books it) or arrived after the cutoff (its bank line may still come). An
 * event that states no payout, a payout the feed never showed, or a payout whose bank line was booked another way
 * (a plain transfer, a rule, an autobook: D216 critic F4, "warn, don't block"), waits for nothing once it is older
 * than the cutoff, so it reaches the open-events Pendenz instead of being stranded between the import and the line.
 */
function waitsForBankLine(ctx: WorkspaceContext, system: string, processor: string, eventId: string, cutoff: string): boolean {
  const refs = statedPayoutRefsOf(ctx, system, processor, eventId);
  for (const ref of refs) {
    const payouts = ctx.store.db
      .prepare(
        `SELECT amount_minor, day FROM settlement_feed_event
          WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND payout_ref = ? AND kind IN ('bank_payout', 'bank_payout_summary')`,
      )
      .all(ctx.workspaceId, system, processor, ref) as { amount_minor: number; day: string }[];
    for (const p of payouts) {
      if (p.amount_minor === 0) return true;
      if (p.day > cutoff || payoutHasOpenBankLine(ctx, p)) return true;
    }
  }
  return false;
}

/**
 * The plan of a source's OPEN EVENTS WITH NO BANK LINE through `throughDay` (at most the cutoff): every event the
 * import would book now (or refuses), dated on or before that day, that waits for no bank line (`waitsForBankLine`).
 * The entry is dated on the latest such event's day; an earlier MWST period's events have their own entry, as in a
 * payout's plan. Refuses `payout_transfer_only`, `settlement_template_missing`, `open_events_within_grace` (a day
 * after the cutoff) and `payout_nothing_to_book`.
 */
export function planOpenEvents(ctx: WorkspaceContext, input: { system: string; processor: string; throughDay: string }): Result<PayoutPlan> {
  const { system, processor, throughDay } = input;
  const mode = payoutBookingModeOf(ctx);
  if (mode === 'transfer_only') return refuse('payout_transfer_only', { setting: 'settlement.book_with_bank_line' });
  const cutoff = openEventCutoffOf(ctx);
  if (throughDay > cutoff) return refuse('open_events_within_grace', { throughDay, cutoff, setting: 'settlement.open_event_grace_days' });
  const stored = readStoredTemplate(ctx, system, processor);
  if (stored === null) return refuse('settlement_template_missing', { system, processor });
  const checked = checkTemplate(ctx, stored.template);
  if (checked !== null) return checked as Err;
  const template = stored.template;
  const fromDate =
    (ctx.store.db
      .prepare('SELECT from_date FROM settlement_source WHERE workspace_id = ? AND source_system = ? AND source_processor = ?')
      .get(ctx.workspaceId, system, processor) as { from_date: string } | undefined)?.from_date ?? null;
  const modes = { events: testEventsModeOf(ctx), fees: testFeesModeOf(ctx) };
  const rows = ctx.store.db
    .prepare(
      `SELECT event_id, kind, day, amount_minor, net_minor, vat_minor, description FROM settlement_feed_event
        WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND kind NOT IN ('bank_payout', 'bank_payout_summary') AND day <= ?
        ORDER BY day, rowid`,
    )
    .all(ctx.workspaceId, system, processor, throughDay) as { event_id: string; kind: string; day: string; amount_minor: number; net_minor: number; vat_minor: number | null; description: string | null }[];
  const members: PayoutMemberView[] = [];
  const bookedLines = new Map<string, LineInput[]>();
  for (const o of rows) {
    const e = latestFigures(ctx, system, processor, { eventId: o.event_id, kind: o.kind, day: o.day, amountMinor: o.amount_minor, netMinor: o.net_minor, vatMinor: o.vat_minor });
    if (e.day > throughDay) continue;
    const decided = memberOutcome(ctx, { system, processor }, template, fromDate, modes, e);
    if (decided.outcome !== 'booked' && decided.outcome !== 'refused') continue;
    if (waitsForBankLine(ctx, system, processor, o.event_id, cutoff)) continue;
    members.push({ ...e, description: o.description, test: isTestEvent(ctx, system, processor, o.event_id), inPayout: false, outcome: decided.outcome, ...(decided.code !== undefined ? { code: decided.code } : {}) });
    if (decided.lines !== undefined) bookedLines.set(o.event_id, decided.lines);
  }
  if (bookedLines.size === 0) return refuse('payout_nothing_to_book', { system, processor, throughDay });
  const lineDate = members.filter((m) => bookedLines.has(m.eventId)).reduce((d, m) => (m.day > d ? m.day : d), '0000-00-00');
  return ok<PayoutPlan>(
    assemblePlan(ctx, {
      system,
      processor,
      payoutEventId: null,
      payoutId: null,
      payoutDay: lineDate,
      payoutAmountMinor: 0,
      mode,
      residualMode: payoutResidualModeOf(ctx),
      basis: 'none',
      residualMinor: 0,
      template,
      members,
      bookedLines,
      lineDate,
      throughDay,
    }),
  );
}

/**
 * Mark every member a plan booked `handled_outside`, naming the entry that booked it (`settlement_event_override`
 * with `entry_id`), so the import skips it and the pre-filing check does not list it missing, for as long as that
 * entry stands. INSIDE the caller's transaction: the entries and these rows commit together or not at all.
 */
export function markBookedMembers(ctx: WorkspaceContext, plan: PayoutPlan, entryIds: readonly string[], reason: string): void {
  const insert = ctx.store.db.prepare(
    `INSERT INTO settlement_event_override (id, workspace_id, source_system, source_processor, event_id, resolution, amendments_seen, reason, actor, at, entry_id)
     VALUES (?, ?, ?, ?, ?, 'handled_outside', ?, ?, ?, ?, ?)`,
  );
  const now = ctx.clock.now();
  for (const m of plan.members) {
    if (m.outcome !== 'booked' || m.entryIndex === undefined) continue;
    const entryId = entryIds[m.entryIndex];
    if (entryId === undefined) throw new Error(`payout plan: member ${m.eventId} names entry ${m.entryIndex}, which was not posted`);
    const seen = restatementsOf(ctx, plan.system, plan.processor, m.eventId).get(m.eventId)?.length ?? 0;
    const id = ctx.ids.next('stlres');
    insert.run(id, ctx.workspaceId, plan.system, plan.processor, m.eventId, seen, reason.slice(0, 500), ctx.actor, now, entryId);
    ctx.audit.record({ entityKind: 'settlement_event_override', entityId: id, action: 'create', actor: ctx.actor, at: now });
  }
}

/**
 * Post the plan's entries OTHER than the line entry (the earlier periods, or the members), in order, with minted
 * keys (the bank booking's rule against a squattable key). Answers their ids by plan index (index 0 left to the
 * caller), or throws the refusal as `PayoutAbort`. Inside the caller's transaction.
 */
export class PayoutAbort extends Error {
  constructor(readonly result: Err) {
    super(result.error);
  }
}

export function postPlanSideEntries(
  ctx: WorkspaceContext,
  plan: PayoutPlan,
  textOf: (entry: PlannedEntry) => string,
  keyBase: string,
  source: 'camt' | 'import' = 'import',
): (string | undefined)[] {
  const ids: (string | undefined)[] = [undefined];
  for (let i = 1; i < plan.entries.length; i += 1) {
    const en = plan.entries[i]!;
    const posted = postEntry(ctx, {
      date: en.date,
      source,
      description: textOf(en),
      lines: en.lines,
      idempotencyKey: `${keyBase}-${ctx.ids.next('pyo')}`,
    });
    if (!posted.ok) throw new PayoutAbort(posted as Err);
    ids.push(posted.entryId);
  }
  return ids;
}

/** The text of a plan's entry: the source and the payout, and for a member entry its kind and id. */
export function payoutEntryText(plan: PayoutPlan, entry: PlannedEntry): string {
  const head =
    plan.payoutEventId === null
      ? `${plan.system} ${plan.processor}, offene Ereignisse bis ${plan.throughDay ?? plan.payoutDay}`
      : `${plan.system} ${plan.processor}, Auszahlung ${plan.payoutId ?? plan.payoutEventId}`;
  if (entry.role === 'member') return `${head}, ${entry.eventIds[0] ?? ''}`.slice(0, 500);
  if (entry.role === 'period') return `${head}, ${entry.period}`.slice(0, 500);
  return head.slice(0, 500);
}

// --- book_settlement_payout: a payout of 0.00 (the Pendenz) ------------------------------------------------------

export interface BookSettlementPayoutInput {
  system?: unknown;
  processor?: unknown;
  /** A payout of 0.00 (its Pendenz), or */
  payoutEventId?: unknown;
  /** the source's open events with no bank line, through this day (YYYY-MM-DD). Exactly one of the two. */
  throughDay?: unknown;
  planSha256?: unknown;
  idempotencyKey?: unknown;
}

export type BookSettlementPayoutOk = {
  system: string;
  processor: string;
  payoutEventId: string | null;
  throughDay: string | null;
  entryIds: string[];
  bookedEventIds: string[];
  planSha256: string;
};

type PayoutTarget = { system: string; processor: string; payoutEventId: string; throughDay?: undefined } | { system: string; processor: string; throughDay: string; payoutEventId?: undefined };

function readPayoutInput(input: BookSettlementPayoutInput): PayoutTarget | Err {
  const source = readSource(input);
  if ((source as { ok?: unknown }).ok === false) return source as Err;
  const s = source as { system: string; processor: string };
  const hasPayout = input.payoutEventId !== undefined && input.payoutEventId !== null;
  const hasDay = input.throughDay !== undefined && input.throughDay !== null;
  if (hasPayout === hasDay) {
    return err('invalid_input', { field: 'payoutEventId', reason: 'name a payout of 0.00 (payoutEventId) or the last day of the open events (throughDay), one of the two' }) as Err;
  }
  if (hasDay) {
    if (typeof input.throughDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.throughDay) || Number.isNaN(Date.parse(`${input.throughDay}T00:00:00Z`))) {
      return err('invalid_input', { field: 'throughDay', reason: 'a day, YYYY-MM-DD' }) as Err;
    }
    return { system: s.system, processor: s.processor, throughDay: input.throughDay };
  }
  if (typeof input.payoutEventId !== 'string' || input.payoutEventId.trim() === '' || input.payoutEventId.length > 200) {
    return err('invalid_input', { field: 'payoutEventId', reason: 'the payout\'s event id as the feed states it' }) as Err;
  }
  return { system: s.system, processor: s.processor, payoutEventId: input.payoutEventId.trim() };
}

function planOf(ctx: WorkspaceContext, target: PayoutTarget): Result<PayoutPlan> {
  return target.throughDay !== undefined
    ? planOpenEvents(ctx, { system: target.system, processor: target.processor, throughDay: target.throughDay })
    : planPayout(ctx, { system: target.system, processor: target.processor, payoutEventId: target.payoutEventId });
}

function isErr<T>(x: T | Err): x is Err {
  return (x as { ok?: unknown }).ok === false;
}

/**
 * `book_settlement_payout`: book, with all its parts (module header), either a payout of 0.00 (`payoutEventId`) or
 * a source's open events that no bank line will carry (`throughDay`, at most today less
 * `settlement.open_event_grace_days`): the two Pendenzen of D212. The entry is dated on the payout day (or the last
 * open event's day), earlier MWST periods on their own; every booked event is marked handled outside the import with
 * the entry that booked it, in ONE transaction. Needs `post`. Refuses `payout_not_zero`, `open_events_within_grace`,
 * `payout_nothing_to_book`, and `payout_breakdown_changed` when `planSha256` is not the plan of now. Undo: reverse
 * the entries (`reverse_entry`), which returns the events to the import.
 */
export function bookSettlementPayout(ctx: WorkspaceContext, input: BookSettlementPayoutInput): Result<BookSettlementPayoutOk> {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.planSha256)) {
    return err('invalid_input', { field: 'planSha256', reason: 'the planSha256 of the plan you saw (settlement_open_payouts)' });
  }
  const read = readPayoutInput(input);
  if (isErr(read)) return read;
  const what = read.payoutEventId ?? `open:${read.throughDay}`;
  const scopedKey = JSON.stringify(['book_settlement_payout', read.system, read.processor, what, input.idempotencyKey]);
  const replay = ctx.store.recallIdempotent<Result<BookSettlementPayoutOk>>(ctx.workspaceId, scopedKey, 'book_settlement_payout');
  if (replay !== undefined) return replay;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'book_settlement_payout', () => {
      // Planned INSIDE the write lock, so the plan the digest is checked against is the one that is posted.
      const planned = planOf(ctx, read);
      if (!planned.ok) throw new PayoutAbort(planned as Err);
      const plan = planned as unknown as PayoutPlan;
      if (plan.planSha256 !== input.planSha256) throw new PayoutAbort(refuse('payout_breakdown_changed', { planSha256: plan.planSha256 }));
      if (!plan.members.some((m) => m.outcome === 'booked')) throw new PayoutAbort(refuse('payout_nothing_to_book', { payoutEventId: plan.payoutEventId }));
      const keyBase = `payout-entry-${what}`;
      const ids = postPlanSideEntries(ctx, plan, (en) => payoutEntryText(plan, en), keyBase);
      const head = plan.entries[0]!;
      if (head.lines.length > 0) {
        const posted = postEntry(ctx, {
          date: head.date,
          source: 'import',
          description: payoutEntryText(plan, head),
          lines: head.lines,
          idempotencyKey: `${keyBase}-${ctx.ids.next('pyo')}`,
        });
        if (!posted.ok) throw new PayoutAbort(posted as Err);
        ids[0] = posted.entryId;
      }
      const entryIds = ids.filter((x): x is string => x !== undefined);
      markBookedMembers(ctx, plan, ids as string[], plan.payoutEventId === null ? `booked as open events through ${plan.throughDay ?? ''}` : `booked with payout ${plan.payoutId ?? plan.payoutEventId}`);
      return ok<BookSettlementPayoutOk>({
        system: plan.system,
        processor: plan.processor,
        payoutEventId: plan.payoutEventId,
        throughDay: plan.throughDay ?? null,
        entryIds,
        bookedEventIds: plan.members.filter((m) => m.outcome === 'booked').map((m) => m.eventId),
        planSha256: plan.planSha256,
      });
    });
  } catch (x) {
    if (x instanceof PayoutAbort) return x.result as Result<BookSettlementPayoutOk>;
    throw x;
  }
}

/** D158: the verb's own validation, nothing written. */
export function prevalidateBookSettlementPayout(ctx: WorkspaceContext, input: BookSettlementPayoutInput): Result | undefined {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const read = readPayoutInput(input);
  if (isErr(read)) return read;
  const planned = planOf(ctx, read);
  if (!planned.ok) return planned;
  if ((planned as unknown as PayoutPlan).planSha256 !== input.planSha256) return refuse('payout_breakdown_changed', { planSha256: (planned as unknown as PayoutPlan).planSha256 });
  return undefined;
}

// --- settlement_open_payouts: the payouts of 0.00 with members left to book (the Pendenzen) -------------------

export type OpenPayoutView = {
  system: string;
  processor: string;
  payoutEventId: string;
  payoutId: string | null;
  day: string;
  /** What the booking would put on the books: the members it books and their gross. */
  bookedCount: number;
  bookedMinor: number;
  plan: PayoutPlan;
};

/** Every payout of 0.00 whose plan would book at least one member, oldest first. */
export function openZeroPayouts(ctx: WorkspaceContext): OpenPayoutView[] {
  if (payoutBookingModeOf(ctx) === 'transfer_only') return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT f.source_system, f.source_processor, f.event_id FROM settlement_feed_event f
         JOIN settlement_template t ON t.workspace_id = f.workspace_id AND t.source_system = f.source_system AND t.source_processor = f.source_processor
        WHERE f.workspace_id = ? AND f.kind IN ('bank_payout', 'bank_payout_summary') AND f.amount_minor = 0
        ORDER BY f.day, f.rowid`,
    )
    .all(ctx.workspaceId) as { source_system: string; source_processor: string; event_id: string }[];
  const out: OpenPayoutView[] = [];
  const previousDay = ctx.store.db.prepare(
    `SELECT MAX(day) AS d FROM settlement_feed_event
      WHERE workspace_id = ? AND source_system = ? AND source_processor = ? AND kind IN ('bank_payout', 'bank_payout_summary') AND day < ?`,
  );
  for (const r of rows) {
    const planned = planPayout(ctx, { system: r.source_system, processor: r.source_processor, payoutEventId: r.event_id });
    if (!planned.ok) continue;
    const plan = planned as unknown as PayoutPlan;
    const booked = plan.members.filter((m) => m.outcome === 'booked');
    // One Pendenz per payout of 0.00 that has an open event of its OWN window (after the source's previous payout,
    // up to its day): an older open event is the earlier payout's Pendenz, and booking either books it.
    const since = (previousDay.get(ctx.workspaceId, plan.system, plan.processor, plan.payoutDay) as { d: string | null }).d;
    if (!booked.some((m) => m.inPayout || since === null || m.day > since)) continue;
    out.push({
      system: plan.system,
      processor: plan.processor,
      payoutEventId: plan.payoutEventId as string,
      payoutId: plan.payoutId,
      day: plan.payoutDay,
      bookedCount: booked.length,
      bookedMinor: booked.reduce((s, m) => s + m.amountMinor, 0),
      plan,
    });
  }
  return out;
}

export type OpenEventsView = {
  system: string;
  processor: string;
  /** Book with `book_settlement_payout { throughDay }`: the cutoff (today less the grace). */
  throughDay: string;
  bookedCount: number;
  bookedMinor: number;
  plan: PayoutPlan;
};

/**
 * Per source with a template: its open events that no bank line will carry, older than the grace (`planOpenEvents`
 * through the cutoff), when there is at least one. The second Pendenz of D212 ("open events with no bank line").
 */
export function openEventsWithoutBankLine(ctx: WorkspaceContext): OpenEventsView[] {
  if (payoutBookingModeOf(ctx) === 'transfer_only') return [];
  const cutoff = openEventCutoffOf(ctx);
  const sources = ctx.store.db
    .prepare('SELECT source_system, source_processor FROM settlement_template WHERE workspace_id = ? ORDER BY source_system, source_processor')
    .all(ctx.workspaceId) as { source_system: string; source_processor: string }[];
  const out: OpenEventsView[] = [];
  for (const src of sources) {
    const planned = planOpenEvents(ctx, { system: src.source_system, processor: src.source_processor, throughDay: cutoff });
    if (!planned.ok) continue;
    const plan = planned as unknown as PayoutPlan;
    const booked = plan.members.filter((m) => m.outcome === 'booked');
    out.push({ system: plan.system, processor: plan.processor, throughDay: cutoff, bookedCount: booked.length, bookedMinor: booked.reduce((sum, m) => sum + m.amountMinor, 0), plan });
  }
  return out;
}

/** `settlement_open_payouts`: the reads behind both Pendenzen (and an agent's view of them). Needs `read_books`. */
export function settlementOpenPayouts(ctx: WorkspaceContext): Result<{ payouts: OpenPayoutView[]; openEvents: OpenEventsView[]; mode: PayoutBookingMode; graceDays: number }> {
  const capable = ctx.capabilities.assert('read_books');
  if (!capable.ok) return capable;
  return ok({ payouts: openZeroPayouts(ctx), openEvents: openEventsWithoutBankLine(ctx), mode: payoutBookingModeOf(ctx), graceDays: openEventGraceDaysOf(ctx) });
}
