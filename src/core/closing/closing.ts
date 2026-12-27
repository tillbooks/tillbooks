/**
 * The closing of a month or a fiscal year as ONE read (spec G22 §11, closing-3, D311 pick A).
 *
 * NOTHING HERE LOCKS OR POSTS, and the one write (`closing_assign`) only plans who does a step. The two reads compose what the engine already answers: A03's locks, the
 * `month_close` and `year_close` derivations of G22 (stored run, or the same derivation over rows that are not stored),
 * A22's revaluation and A38's drafts through that derivation, A05's MWST periods and A25's review coverage. The acts
 * stay those capabilities' own verbs, so a page built on this read cannot open a second way around a lock.
 *
 * WHO SETTLED A STEP IS PART OF THE ANSWER (`by`): `books` when a live check, a probe or an empty position settled it,
 * and then `at` is null, because the books keep no day on which a condition became true; otherwise the person or the
 * agent who acted, with the moment the act was recorded.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import {
  addDays,
  booksStartOf,
  deriveRun,
  deriveUnstored,
  describeActor,
  evaluateProbe,
  fiscalYearBounds,
  fiscalYearStartOf,
  monthBounds,
  bookMonthsBetween,
  monthsBetween,
  periodPredatesBooks,
  runRowFor,
  todayOf,
  yearCloseRunOverLastMonth,
  yearDraftsOf,
  yearMissingRates,
  yearPayoutSales,
  yearSealedOf,
  MONTH_CLOSE_TEMPLATE_ID,
  YEAR_CLOSE_TEMPLATE_ID,
  type BooksStart,
  type ChecklistItemView,
  type ChecklistPeriod,
  type ChecklistRunView,
} from '../checklists/index.js';
import { receiptCoverage } from '../banking/bankInbox.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isBooked, type FxPosition } from '../fx/revaluation.js';
import { fiscalYearOf, listPeriodLocks } from '../ledger/index.js';
import type { OwnPeriodLock } from '../ledger/periods.js';
import { claimsWaitingUpTo } from '../hr/claimViews.js';
import { reviewStatus } from '../review/index.js';
import { getSetting } from '../settings/settings.js';
import { listVatPeriods } from '../vat/index.js';
import { assignmentOf, assignStep, memberLookup, type AssignablePeriod, type ClosingAssignInput, type ClosingAssignment } from './assign.js';

/** The steps of a month, in the order the page shows them. */
export const CLOSING_STEP_IDS = ['bank', 'receipts', 'entries', 'debtors', 'creditors', 'accruals', 'fx', 'vat', 'review'] as const;
export type ClosingStepId = (typeof CLOSING_STEP_IDS)[number];

/** The year's 43 items in their 13 groups, in the canon's order (`canon/yearClose.ts`). A test holds that none is lost. */
export const CLOSING_YEAR_GROUPS = [
  { stepId: 'months', itemIds: ['month_closes_done', 'no_drafts', 'bank_reconciled', 'tax_codes_complete'] },
  { stepId: 'basics', itemIds: ['legal_form', 'vat_method'] },
  { stepId: 'open_items', itemIds: ['open_items_debtors', 'open_items_creditors'] },
  { stepId: 'bank_balance', itemIds: ['bank_balance_matches', 'bank_balance_typed'] },
  { stepId: 'fx', itemIds: ['has_fc_positions', 'fx_preview', 'fx_posted'] },
  { stepId: 'depreciation', itemIds: ['has_assets', 'depreciation_preview', 'depreciation_posted', 'depreciation_within_limit'] },
  { stepId: 'accruals', itemIds: ['accruals_needed', 'accruals_preview', 'accruals_posted', 'accruals_reversed_next_year'] },
  { stepId: 'provisions', itemIds: ['provisions_needed', 'provisions_preview', 'provisions_posted'] },
  { stepId: 'vat', itemIds: ['vat_settled', 'vat_accounts_zero', 'vat_declared_equals_books', 'umsatzabstimmung', 'berichtigung_filed'] },
  { stepId: 'tax', itemIds: ['tax_provision_preview', 'tax_provision_posted', 'tax_provision_plausible'] },
  { stepId: 'statements', itemIds: ['balance_equation', 'prior_year_comparison', 'capital_loss_check', 'statements_signed'] },
  { stepId: 'handover', itemIds: ['treuhaender_handover', 'soft_lock_on_year', 'gv_approved', 'accounts_approved'] },
  { stepId: 'seal', itemIds: ['year_sealed', 'archive_exported', 'journal_exported'] },
] as const;

export const CLOSING_PHASES = ['before_books', 'running', 'open', 'ready', 'soft', 'hard'] as const;
export type ClosingPhase = (typeof CLOSING_PHASES)[number];
export type ClosingStepState = 'open' | 'done' | 'not_needed' | 'waiting';

/** Who settled a step: the books themselves, or the actor in words. */
export interface ClosingBy {
  readonly kind: 'books' | 'agent' | 'studio' | 'member' | 'unknown';
  readonly name: string | null;
}

export interface ClosingLock {
  /** `year` when the month carries no lock of its own and the fiscal year's lock covers it. */
  readonly scope: 'month' | 'year';
  readonly kind: 'soft' | 'hard';
  readonly reason: string | null;
  readonly lockedAt: string;
  /** D327: on a month with a filed VAT return, the lock a person holds on it as well (it can be lifted by itself). */
  readonly ownLock: OwnPeriodLock | null;
  /** D327: the period still books what touches no VAT (`periods.vat_filed_lock`), so its closing steps go on. */
  readonly takesClosingEntries: boolean;
  readonly by: ClosingBy;
}

export interface ClosingStep {
  readonly stepId: string;
  readonly state: ClosingStepState;
  /** Why the step reads as it does, a stable code the surface has words for. */
  readonly code: string;
  /** The one figure the state names (open lines, drafts, missing rates); null when it names none. */
  readonly count: number | null;
  readonly total: number | null;
  readonly by: ClosingBy | null;
  readonly at: string | null;
  /** While the step is open: its own date, else the period's; for MWST never later than the statutory day. */
  readonly dueAt: string | null;
  /** Who does the step and by when, as a person planned it; null when nobody did. */
  readonly assignment: ClosingAssignment | null;
  /** The checklist items the step stands on, to act on through G22's verbs. */
  readonly itemIds: readonly string[];
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface ClosingPeriodRow {
  readonly period: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly phase: ClosingPhase;
  readonly lock: ClosingLock | null;
  /** Open steps of an ended, unlocked period; null where no figure is owed (running, locked, before the books). */
  readonly openSteps: number | null;
  readonly dueAt: string | null;
}

const BOOKS: ClosingBy = { kind: 'books', name: null };
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^[1-9]\d{3}$/;

function who(ctx: WorkspaceContext, actor: string | null): ClosingBy {
  return describeActor(ctx, actor);
}

// --- locks ---------------------------------------------------------------------------------------

type LockMap = ReadonlyMap<string, { kind: 'soft' | 'hard'; lockedAt: string; lockedBy: string | null; reason: string | null; ownLock: OwnPeriodLock | null }>;

function locksOf(ctx: WorkspaceContext): LockMap {
  const res = listPeriodLocks(ctx);
  const out = new Map<string, { kind: 'soft' | 'hard'; lockedAt: string; lockedBy: string | null; reason: string | null; ownLock: OwnPeriodLock | null }>();
  if (res.ok) for (const l of res.locks) out.set(l.period, { kind: l.kind === 'hard' ? 'hard' : 'soft', lockedAt: l.lockedAt, lockedBy: l.lockedBy, reason: l.reason, ownLock: l.ownLock });
  return out;
}

/** The lock that binds a period: its own, else (a month) its fiscal year's; the year's seal wins, as `assertPeriodOpen` reports it. */
function lockOf(ctx: WorkspaceContext, locks: LockMap, label: string, fiscalYear: string): ClosingLock | null {
  const year = locks.get(fiscalYear);
  const own = label === fiscalYear ? undefined : locks.get(label);
  const sealed = year !== undefined && year.kind === 'hard' && year.reason === 'year_close';
  const lock = sealed ? year : (own ?? year);
  if (lock === undefined) return null;
  return { scope: lock === own ? 'month' : 'year', kind: lock.kind, reason: lock.reason, lockedAt: lock.lockedAt, by: who(ctx, lock.lockedBy), ownLock: lock.ownLock, takesClosingEntries: MONTH_RE.test(label) && ctx.periods.assertOpen(monthBounds(label).periodEnd, { touchesVat: false }).ok };
}

// --- the month -----------------------------------------------------------------------------------

interface MonthView {
  readonly view: ChecklistRunView;
  /** The run the month's answers live in: its own, or the open year run over the fiscal year's last month. */
  readonly run: { runId: string; templateId: string; status: string } | null;
}

/** The live run of a period. An abandoned one holds no answer: its steps read as if nobody had answered (US-G22.7). */
function liveRunOf(ctx: WorkspaceContext, templateId: string, period: ChecklistPeriod): ReturnType<typeof runRowFor> {
  const row = runRowFor(ctx, templateId, period);
  return row?.status === 'abandoned' ? undefined : row;
}

function monthViewOf(ctx: WorkspaceContext, period: ChecklistPeriod): MonthView {
  const row = liveRunOf(ctx, MONTH_CLOSE_TEMPLATE_ID, period);
  if (row !== undefined) {
    const view = deriveRun(ctx, row);
    return { view, run: { runId: view.runId, templateId: view.templateId, status: view.status } };
  }
  const yearRow = yearCloseRunOverLastMonth(ctx, period);
  const view = deriveUnstored(ctx, MONTH_CLOSE_TEMPLATE_ID, period, yearRow);
  return { view, run: yearRow === undefined ? null : { runId: yearRow.id, templateId: YEAR_CLOSE_TEMPLATE_ID, status: 'open' } };
}

type Core = Pick<ClosingStep, 'state' | 'code' | 'count' | 'by' | 'at'> & Partial<Pick<ClosingStep, 'total' | 'detail' | 'dueAt'>>;

function core(state: ClosingStepState, code: string, rest: Partial<Core> = {}): Core {
  return { state, code, count: null, by: state === 'done' || state === 'not_needed' ? BOOKS : null, at: null, ...rest };
}

/** An item somebody marked «Nicht zutreffend». */
function skipped(ctx: WorkspaceContext, item: ChecklistItemView): Core {
  return core('not_needed', 'skipped', { by: who(ctx, item.skippedBy), at: item.skippedAt });
}

/** The entry a posting step stands on: who booked it and when. §H-TENANT. */
function postedBy(ctx: WorkspaceContext, entryId: string | undefined): Pick<Core, 'by' | 'at'> {
  if (entryId === undefined) return { by: BOOKS, at: null };
  const row = ctx.store.db
    .prepare('SELECT created_by, created_at FROM journal_entry WHERE id = ? AND workspace_id = ?')
    .get(entryId, ctx.workspaceId) as { created_by: string | null; created_at: string } | undefined;
  return row === undefined ? { by: BOOKS, at: null } : { by: who(ctx, row.created_by), at: row.created_at };
}

function bankStep(ctx: WorkspaceContext, item: ChecklistItemView): Core {
  if (item.status === 'skipped') return skipped(ctx, item);
  const detail = item.checkResult?.detail ?? {};
  const accounts = (Array.isArray(detail.accounts) ? detail.accounts : []) as { status: string }[];
  if (item.checkResult === null || item.checkResult.passed === null) return core('open', 'unavailable', { detail });
  if (item.status === 'done') {
    return accounts.every((a) => a.status === 'not_started') ? core('not_needed', 'no_statement', { detail }) : core('done', 'reconciled', { detail });
  }
  const lines = Number(detail.openLines ?? 0) + Number(detail.openCredits ?? 0);
  if (lines > 0) return core('open', 'lines_open', { count: lines, detail });
  return accounts.some((a) => a.status === 'not_covered') ? core('open', 'statement_missing', { detail }) : core('open', 'balance_differs', { detail });
}

/** The booked bank lines of the month without a receipt; a month may be closed with some missing, and the step says so. */
function receiptsStep(ctx: WorkspaceContext, period: ChecklistPeriod): Core {
  const { needed, missing } = receiptCoverage(ctx, period.periodStart, period.periodEnd);
  if (needed === 0) return core('not_needed', 'no_lines');
  return missing === 0 ? core('done', 'all_there', { count: needed, total: needed }) : core('open', 'missing', { count: missing, total: needed });
}

function entriesStep(ctx: WorkspaceContext, period: ChecklistPeriod, drafts: ChecklistItemView, codes: ChecklistItemView): Core {
  const open = [drafts, codes].filter((i) => i.status === 'open');
  const detail = { drafts: drafts.checkResult?.count ?? 0, missingTaxCodes: codes.status === 'excluded' ? null : (codes.checkResult?.count ?? 0), openClaims: claimsWaitingUpTo(ctx, period.periodEnd).length };
  // A claim's cost books when it is approved, so a month closed over it goes without it: named here, never refused.
  const settled = detail.openClaims > 0 ? core('done', 'claims_open', { count: detail.openClaims, detail }) : core('done', 'complete', { detail });
  if (open.length === 0) {
    if (drafts.status === 'skipped') return { ...skipped(ctx, drafts), detail };
    return codes.status === 'skipped' && detail.openClaims === 0 ? { ...skipped(ctx, codes), state: 'done', detail } : settled;
  }
  if (open.some((i) => i.checkResult === null || i.checkResult.passed === null)) return core('open', 'unavailable', { detail });
  const n = open.reduce((sum, i) => sum + (i.checkResult?.count ?? 0), 0);
  return core('open', open.length === 2 ? 'drafts_and_codes' : open[0] === drafts ? 'drafts' : 'codes', { count: n, detail });
}

function openItemsStep(ctx: WorkspaceContext, item: ChecklistItemView): Core {
  if (item.status === 'skipped') return skipped(ctx, item);
  const result = item.validationResult;
  const detail = { ...(result?.figures ?? {}) };
  if (item.status === 'done') {
    if (result?.result === 'pass' || item.signoff === null) return core('done', 'matches', { detail });
    return core('done', 'acknowledged', { by: who(ctx, item.signoff.actor), at: item.signoff.createdAt, detail });
  }
  return result?.result === 'fail' ? core('open', 'differs', { detail }) : core('open', 'unavailable', { detail });
}

/**
 * Every accrual and provision draft dated in the month. The probes read the month's end alone, where such a booking
 * belongs; one an agent dated inside the month waits all the same, and the step's list shows it (D334).
 */
function accrualDraftsIn(ctx: WorkspaceContext, month: ChecklistPeriod): number {
  const count = (table: 'accrual' | 'provision'): number =>
    (ctx.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ? AND status = 'draft' AND period_end BETWEEN ? AND ?`).get(ctx.workspaceId, month.periodStart, month.periodEnd) as { n: number }).n;
  return count('accrual') + count('provision');
}

/** A draft always wins: whatever was answered before, a month with an accrual or provision draft is open. */
function accrualsStep(ctx: WorkspaceContext, period: ChecklistPeriod, needed: ChecklistItemView, posted: ChecklistItemView): Core {
  const accruals = posted.probeResult?.detail ?? {};
  const provisions = evaluateProbe(ctx, 'provisions_posted', period);
  const tax = evaluateProbe(ctx, 'tax_provision_posted', period);
  const ids = (from: Readonly<Record<string, unknown>>, key: string) => (Array.isArray(from[key]) ? (from[key] as string[]).length : 0);
  const drafts = accrualDraftsIn(ctx, period);
  const booked = ids(accruals, 'postedIds') + ids(provisions.detail, 'postedIds') + ids(provisions.detail, 'releaseIds') + ids(tax.detail, 'postedIds');
  const detail = { drafts, booked };
  if (drafts > 0) return core('open', 'drafts', { count: drafts, detail });
  if (booked > 0) return core('done', 'booked', { count: booked, ...postedBy(ctx, posted.probeResult?.entryIds[0] ?? provisions.entryIds[0] ?? tax.entryIds[0]), detail });
  if (needed.status === 'skipped') return { ...skipped(ctx, needed), detail };
  if (needed.choice?.source === 'human' && needed.choice.optionId === 'no') {
    return core('not_needed', 'answered_no', { by: who(ctx, needed.completedBy), at: needed.completedAt, detail });
  }
  return posted.status === 'skipped' ? { ...skipped(ctx, posted), detail } : core('open', needed.choice === null ? 'unanswered' : 'none_booked', { detail });
}

function fxStep(ctx: WorkspaceContext, has: ChecklistItemView, preview: ChecklistItemView, posted: ChecklistItemView): Core {
  const skippedByHand = posted.status === 'skipped';
  // Booked, and an account it could not value waits for a person (D330): the step is not done with it.
  const left = Number(posted.probeResult?.detail.notValued ?? 0);
  if (posted.probeResult?.found === true && (left === 0 || skippedByHand)) return core('done', 'booked', postedBy(ctx, posted.probeResult.entryIds[0]));
  if (posted.probeResult?.found === true) return core('open', 'not_valued', { count: left });
  if (has.choice?.source === 'human' && has.choice.optionId === 'no') {
    return core('not_needed', 'answered_no', { by: who(ctx, has.completedBy), at: has.completedAt });
  }
  if (skippedByHand) return skipped(ctx, posted);
  // Reversed, and the company revalues a day only once (`closing.revalue_after_reversal` = blocked): the step stays open
  // for a person to settle, and never reads as something that could still be booked. Allowed: it reads on like a day
  // nobody has revalued yet.
  if (posted.probeResult?.detail.reversedBy !== undefined && posted.probeResult.detail.again !== true) return core('open', 'reversed');
  const live = preview.previewResult;
  if (live === null || !live.ok) return core('open', 'unavailable');
  const payload = live.payload ?? {};
  // Read BEFORE the row's own `empty`: with every currency lacking a rate the revaluation answers no position at all, and
  // the checklist row then reads «excluded». A position nobody could value is not a position that is not there.
  const needsRate = Array.isArray(payload.needsRate) ? payload.needsRate : [];
  if (needsRate.length > 0) return core('open', 'rates_missing', { count: needsRate.length });
  if (has.choice?.optionId === 'no') return core('not_needed', 'no_positions');
  const positions = (Array.isArray(payload.positions) ? payload.positions : []) as FxPosition[];
  const residuals = Array.isArray(payload.residuals) ? payload.residuals.length : 0;
  const unvalued = Array.isArray(payload.unvaluedPositions) ? payload.unvaluedPositions.length : 0;
  // `post_fx_revaluation` answers `posted:false` and keeps no run when no rate moved a position, or only up and
  // the company leaves unrealised gains out: nothing is owed.
  const toBook = residuals > 0 || positions.some(isBooked);
  if (!toBook && unvalued > 0) return core('open', 'not_valued', { count: unvalued });
  if (!toBook) return core('not_needed', positions.length === 0 ? 'no_positions' : 'no_difference');
  return core('open', 'to_book');
}

interface VatPeriodRow { label: string; periodStart: string; periodEnd: string; filed: boolean; filingDueDate: string }

function vatStep(ctx: WorkspaceContext, locks: LockMap, period: ChecklistPeriod): Core {
  const res = listVatPeriods(ctx, { year: period.label.slice(0, 4) });
  if (!res.ok) return res.error === 'needs_vat_config' ? core('not_needed', 'not_registered') : core('not_needed', 'no_period');
  const periods = (Array.isArray(res.periods) ? res.periods : []) as VatPeriodRow[];
  const own = periods.find((p) => p.periodStart <= period.periodStart && period.periodEnd <= p.periodEnd);
  if (own === undefined) return core('not_needed', 'no_period');
  const detail = { period: own.label, dueAt: own.filingDueDate, filed: own.filed };
  if (own.filed) {
    const lock = locks.get(period.label);
    return core('done', 'filed', { by: who(ctx, lock?.lockedBy ?? null), at: lock?.lockedAt ?? null, detail, dueAt: own.filingDueDate });
  }
  return own.periodEnd === period.periodEnd ? core('open', 'not_filed', { detail, dueAt: own.filingDueDate }) : core('not_needed', 'not_period_end', { detail });
}

function reviewStep(ctx: WorkspaceContext, period: ChecklistPeriod): Core {
  const res = reviewStatus(ctx, { period: period.label });
  if (!res.ok) return core('open', 'unavailable');
  const total = res.total as number;
  const approved = res.approved as number;
  const detail = { approved, flagged: res.flagged, open: res.open };
  if (total === 0) return core('not_needed', 'no_entries', { detail });
  if (approved < total) return core('open', 'approved_of', { count: approved, total, detail });
  const last = (res.entries as { reviewer: string | null; decidedAt: string | null }[]).reduce((a, b) => ((b.decidedAt ?? '') > (a.decidedAt ?? '') ? b : a));
  return core('done', 'all_approved', { count: approved, total, by: who(ctx, last.reviewer), at: last.decidedAt, detail });
}

const STEP_ITEMS: Readonly<Record<ClosingStepId, readonly string[]>> = {
  bank: ['bank_reconciled'],
  receipts: [],
  entries: ['no_drafts', 'tax_codes_complete'],
  debtors: ['open_items_debtors'],
  creditors: ['open_items_creditors'],
  accruals: ['accruals_needed', 'accruals_preview', 'accruals_posted'],
  fx: ['has_fc_positions', 'fx_preview', 'fx_posted'],
  vat: [],
  review: [],
};

/** The steps this book's months have: two of them are a setting. */
function monthStepIds(ctx: WorkspaceContext): readonly ClosingStepId[] {
  const off = (id: ClosingStepId): boolean =>
    (id === 'review' && getSetting<string>(ctx, 'closing.step_review') !== 'on') || (id === 'receipts' && getSetting<string>(ctx, 'closing.step_receipts') !== 'on');
  return CLOSING_STEP_IDS.filter((id) => !off(id));
}

/** The step's own date wins over the period's; the MWST day is the law's, so there the earlier one counts. */
function dueOf(stepId: string, assignment: ClosingAssignment | null, dueAt: string | null): string | null {
  const own = assignment?.dueAt ?? null;
  if (own === null) return dueAt;
  return stepId === 'vat' && dueAt !== null && dueAt < own ? dueAt : own;
}

function monthSteps(ctx: WorkspaceContext, locks: LockMap, period: ChecklistPeriod, view: ChecklistRunView, ended: boolean): ClosingStep[] {
  const item = (id: string): ChecklistItemView => {
    const found = view.items.find((i) => i.itemId === id);
    if (found === undefined) throw new Error(`month_close carries no item ${id}`);
    return found;
  };
  const monthDue = addDays(period.periodEnd, getSetting<number>(ctx, 'closing.due_days'));
  const members = memberLookup(ctx);
  return monthStepIds(ctx).map((stepId): ClosingStep => {
    const assignment = assignmentOf(ctx, members, period.label, stepId);
    const base = { stepId, itemIds: STEP_ITEMS[stepId], total: null, detail: {}, assignment };
    // A month that still runs owes nothing yet: every step waits for its end.
    if (!ended) return { ...base, ...core('waiting', 'period_running'), total: null, detail: {}, dueAt: null };
    const c =
      stepId === 'bank' ? bankStep(ctx, item('bank_reconciled'))
      : stepId === 'receipts' ? receiptsStep(ctx, period)
      : stepId === 'entries' ? entriesStep(ctx, period, item('no_drafts'), item('tax_codes_complete'))
      : stepId === 'debtors' ? openItemsStep(ctx, item('open_items_debtors'))
      : stepId === 'creditors' ? openItemsStep(ctx, item('open_items_creditors'))
      : stepId === 'accruals' ? accrualsStep(ctx, period, item('accruals_needed'), item('accruals_posted'))
      : stepId === 'fx' ? fxStep(ctx, item('has_fc_positions'), item('fx_preview'), item('fx_posted'))
      : stepId === 'vat' ? vatStep(ctx, locks, period)
      : reviewStep(ctx, period);
    return { ...base, ...c, total: c.total ?? null, detail: c.detail ?? {}, dueAt: c.state === 'open' ? dueOf(stepId, assignment, c.dueAt ?? monthDue) : null };
  });
}

// --- the year ------------------------------------------------------------------------------------

function yearViewOf(ctx: WorkspaceContext, period: ChecklistPeriod): MonthView {
  const row = liveRunOf(ctx, YEAR_CLOSE_TEMPLATE_ID, period);
  if (row === undefined) return { view: deriveUnstored(ctx, YEAR_CLOSE_TEMPLATE_ID, period), run: null };
  const view = deriveRun(ctx, row);
  return { view, run: { runId: view.runId, templateId: view.templateId, status: view.status } };
}

/** The year's steps whose own drafts can wait on any day of the year. A provision for tax is the step Steuerrückstellung's. */
const DRAFT_STEPS = new Set(['accruals', 'provisions', 'tax']);

/**
 * A draft of the year always wins, as in a month: whatever was booked on the last day, answered or skipped, the step is
 * open while one waits, by the reader the seal asks (`yearDraftsOf`, G22 §11.6). The answer itself stays stored and
 * settles the step again once none waits. Null: nothing waits, or the year is sealed and keeps its result.
 */
function yearDraftsStep(ctx: WorkspaceContext, stepId: string, year: string, view: ChecklistRunView): Core | null {
  if (!DRAFT_STEPS.has(stepId) || yearSealedOf(ctx, year)) return null;
  const forTax = ctx.store.db.prepare("SELECT reason = 'steuern' AS tax FROM provision WHERE workspace_id = ? AND id = ?");
  const drafts = yearDraftsOf(ctx, stepId === 'accruals' ? 'accrual' : 'provision', view).filter(
    (d) => stepId === 'accruals' || ((forTax.get(ctx.workspaceId, d.id) as { tax: number }).tax === 1) === (stepId === 'tax'),
  );
  if (drafts.length === 0) return null;
  const waiting = [...new Set(drafts.map((d) => d.dated))].map((dated) => ({ dated, count: drafts.filter((d) => d.dated === dated).length }));
  return core('open', 'drafts', { count: drafts.length, detail: { drafts: drafts.length, waiting } });
}

/** The last act a person or an agent did on a group's items, null when the books settled it alone. */
function lastActOf(ctx: WorkspaceContext, items: readonly ChecklistItemView[]): Pick<Core, 'by' | 'at'> {
  let at: string | null = null;
  let actor: string | null = null;
  const take = (a: string | null, t: string | null) => {
    if (a !== null && t !== null && (at === null || t > at)) [actor, at] = [a, t];
  };
  for (const i of items) {
    if (i.status === 'skipped') take(i.skippedBy, i.skippedAt);
    else if (i.status === 'done') take(i.signoff?.actor ?? i.completedBy, i.signoff?.createdAt ?? i.completedAt);
  }
  return actor === null ? { by: BOOKS, at: null } : { by: who(ctx, actor), at };
}

function yearSteps(ctx: WorkspaceContext, year: string, view: ChecklistRunView, ended: boolean, closed: number, total: number): ClosingStep[] {
  const row = (id: string) => view.items.find((i) => i.itemId === id);
  const [has, preview, posted] = [row('has_fc_positions'), row('fx_preview'), row('fx_posted')];
  const fx = has && preview && posted ? fxStep(ctx, has, preview, posted) : null;
  const members = memberLookup(ctx);
  return CLOSING_YEAR_GROUPS.map((group): ClosingStep => {
    const assignment = assignmentOf(ctx, members, year, group.stepId);
    const items = view.items.filter((i) => (group.itemIds as readonly string[]).includes(i.itemId));
    const open = items.filter((i) => i.status === 'open');
    const months = group.stepId === 'months' ? { count: closed, total } : null;
    const base = { stepId: group.stepId, itemIds: items.map((i) => i.itemId), total: months?.total ?? null, detail: {}, assignment };
    if (!ended) return { ...base, ...core('waiting', months === null ? 'period_running' : 'months_closed', { count: months?.count ?? null }), total: base.total, detail: {}, dueAt: null };
    if (group.stepId === 'fx' && (fx?.code === 'rates_missing' || fx?.code === 'reversed' || fx?.code === 'not_valued')) return { ...base, ...fx, total: null, detail: {}, dueAt: dueOf(group.stepId, assignment, posted?.dueAt ?? null) };
    const drafts = yearDraftsStep(ctx, group.stepId, year, view);
    if (drafts !== null) {
      const due = items.map((i) => i.dueAt).filter((d): d is string => d !== null).sort()[0] ?? null;
      return { ...base, ...drafts, total: null, detail: drafts.detail ?? {}, dueAt: dueOf(group.stepId, assignment, due) };
    }
    if (open.length > 0) {
      const due = open.map((i) => i.dueAt).filter((d): d is string => d !== null).sort()[0] ?? null;
      const c = core('open', months !== null && open[0]?.itemId === 'month_closes_done' ? 'months_closed' : 'items_open', { count: months !== null && open[0]?.itemId === 'month_closes_done' ? closed : open.length });
      return { ...base, ...c, total: c.code === 'months_closed' ? total : items.length, detail: group.stepId === 'vat' && due !== null ? { dueAt: due } : {}, dueAt: dueOf(group.stepId, assignment, due) };
    }
    const act = lastActOf(ctx, items);
    const settled = items.some((i) => i.status === 'done');
    return { ...base, ...core(settled ? 'done' : 'not_needed', settled ? 'complete' : 'not_applicable', act), total: null, detail: {}, dueAt: null };
  });
}

// --- rows ----------------------------------------------------------------------------------------

const openIn = (steps: readonly ClosingStep[]): number => steps.filter((s) => s.state === 'open').length;

function phaseOf(period: ChecklistPeriod, today: string, start: BooksStart, lock: ClosingLock | null): ClosingPhase | 'ended' {
  if (lock !== null) return lock.kind;
  if (period.periodEnd >= today) return 'running';
  return periodPredatesBooks(period.periodEnd, start) ? 'before_books' : 'ended';
}

function rowOf(period: ChecklistPeriod, phase: ClosingPhase | 'ended', lock: ClosingLock | null, steps: () => { open: number; dueAt: string | null }): ClosingPeriodRow {
  const figures = phase === 'ended' ? steps() : null;
  return {
    period: period.label,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    phase: phase === 'ended' ? (figures !== null && figures.open > 0 ? 'open' : 'ready') : phase,
    lock,
    openSteps: figures?.open ?? null,
    dueAt: figures?.dueAt ?? null,
  };
}

const earliestDue = (steps: readonly ClosingStep[]): string | null =>
  steps.map((s) => s.dueAt).filter((d): d is string => d !== null).sort()[0] ?? null;

function monthRow(ctx: WorkspaceContext, locks: LockMap, label: string, fiscalYear: string, today: string, start: BooksStart): ClosingPeriodRow {
  const period = monthBounds(label);
  const lock = lockOf(ctx, locks, label, fiscalYear);
  // A locked month is never derived here: a lock answers the question, and twelve derivations are not free.
  return rowOf(period, phaseOf(period, today, start, lock), lock, () => {
    const steps = monthSteps(ctx, locks, period, monthViewOf(ctx, period).view, true);
    return { open: openIn(steps), dueAt: addDays(period.periodEnd, getSetting<number>(ctx, 'closing.due_days')) };
  });
}

// --- closing_overview ----------------------------------------------------------------------------

export interface ClosingOverviewInput {
  year?: unknown;
}

/** One fiscal year: the year's own row, its months newest first, and the years these books know. */
export function closingOverview(ctx: WorkspaceContext, input: ClosingOverviewInput = {}): Result {
  if (input.year !== undefined && (typeof input.year !== 'string' || !YEAR_RE.test(input.year))) return err('invalid_input', { field: 'year', expected: 'YYYY' });
  const fys = fiscalYearStartOf(ctx);
  const today = todayOf(ctx);
  const current = fiscalYearOf(today, fys);
  const year = input.year ?? current;
  const start = booksStartOf(ctx);
  const locks = locksOf(ctx);
  const bounds = fiscalYearBounds(year, fys);
  const months = monthsBetween(bounds.periodStart, bounds.periodEnd).map((label) => monthRow(ctx, locks, label, year, today, start));
  const lock = lockOf(ctx, locks, year, year);
  const kept = new Set(bookMonthsBetween(ctx, bounds, start));
  const closedMonths = months.filter((m) => m.lock !== null && kept.has(m.period)).length;
  const first = Math.min(Number(fiscalYearOf(start.date, fys)), Number(year), Number(current));
  const years: string[] = [];
  for (let y = Math.max(Number(current), Number(year)); y >= first; y--) years.push(String(y));
  return ok({
    year,
    years,
    today,
    summary: {
      ...rowOf(bounds, phaseOf(bounds, today, start, lock), lock, () => {
        const steps = yearSteps(ctx, year, yearViewOf(ctx, bounds).view, true, closedMonths, kept.size);
        return { open: openIn(steps), dueAt: earliestDue(steps) };
      }),
      closedMonths,
      monthCount: kept.size,
    },
    months: months.reverse(),
  });
}

// --- closing_get ---------------------------------------------------------------------------------

export interface ClosingGetInput {
  period: unknown;
}

/** One month or fiscal year with its steps, and the checklist view behind them (`checklist.runId` is empty while no run is stored). */
export function closingGet(ctx: WorkspaceContext, input: ClosingGetInput): Result {
  const label = input.period;
  if (typeof label !== 'string' || !(MONTH_RE.test(label) || YEAR_RE.test(label))) {
    return err('invalid_period', { period: label, expected: 'YYYY-MM or YYYY' });
  }
  const fys = fiscalYearStartOf(ctx);
  const today = todayOf(ctx);
  const start = booksStartOf(ctx);
  const locks = locksOf(ctx);
  const isYear = YEAR_RE.test(label);
  const period = isYear ? fiscalYearBounds(label, fys) : monthBounds(label);
  const fiscalYear = isYear ? label : fiscalYearOf(period.periodEnd, fys);
  const lock = lockOf(ctx, locks, label, fiscalYear);
  const ended = period.periodEnd < today;
  const { view, run } = isYear ? yearViewOf(ctx, period) : monthViewOf(ctx, period);
  const monthLabels = isYear ? bookMonthsBetween(ctx, period, start) : [];
  const closedMonths = monthLabels.filter((m) => lockOf(ctx, locks, m, fiscalYear) !== null).length;
  const steps = isYear ? yearSteps(ctx, label, view, ended, closedMonths, monthLabels.length) : monthSteps(ctx, locks, period, view, ended);
  const row = rowOf(period, phaseOf(period, today, start, lock), lock, () => ({
    open: openIn(steps),
    dueAt: isYear ? earliestDue(steps) : addDays(period.periodEnd, getSetting<number>(ctx, 'closing.due_days')),
  }));
  return ok({
    ...row,
    kind: isYear ? 'year' : 'month',
    fiscalYear,
    today,
    // The unit of every figure under `detail`, so no reader labels one with a guess.
    baseCurrency: baseCurrencyOf(ctx),
    ...(isYear ? { closedMonths, monthCount: monthLabels.length } : {}),
    run,
    steps,
    // What the seal will say about a closing rate nobody recorded (`closing.year_missing_rates`), null when nothing.
    ...(isYear ? { missingRates: lock?.kind === 'hard' ? null : yearMissingRates(ctx, label) } : {}),
    // Sales of the year whose payout has not booked them yet: the seal asks whether the person saw them (D358).
    ...(isYear ? { payoutSales: lock?.kind === 'hard' ? null : yearPayoutSales(ctx, label) } : {}),
    checklist: view as unknown as Record<string, unknown>,
  });
}

// --- closing_assign ------------------------------------------------------------------------------

/** The period a person plans in: its steps, and the lock that ends the planning. */
function assignablePeriod(ctx: WorkspaceContext, label: string): Result<AssignablePeriod> {
  const isYear = YEAR_RE.test(label);
  if (!isYear && !MONTH_RE.test(label)) return err('invalid_period', { period: label, expected: 'YYYY-MM or YYYY' });
  const fiscalYear = isYear ? label : fiscalYearOf(monthBounds(label).periodEnd, fiscalYearStartOf(ctx));
  const lock = lockOf(ctx, locksOf(ctx), label, fiscalYear);
  return ok({ steps: isYear ? CLOSING_YEAR_GROUPS.map((g) => g.stepId) : monthStepIds(ctx), lockKind: lock === null || lock.takesClosingEntries ? null : lock.kind });
}

/** Who does a step, and by when. */
export function closingAssign(ctx: WorkspaceContext, input: ClosingAssignInput): Result {
  return assignStep(ctx, input, (label) => assignablePeriod(ctx, label));
}
