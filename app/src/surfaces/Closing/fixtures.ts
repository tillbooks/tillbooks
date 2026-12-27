/** Invented answers of `closing_overview` and `closing_get` for the page's tests: the engine's shapes, no real book. */
import type { RestResponse } from '../../lib/client';

export const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
export const refuse = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: false, error, ...extra } });

export const PERSON = { kind: 'member', name: 'Lea Muster' };
export const BOOKS = { kind: 'books', name: null };

export const lock = (over: Record<string, unknown> = {}) => ({ scope: 'month', kind: 'soft', reason: null, lockedAt: '2026-12-03T09:00:00.000Z', by: PERSON, ...over });

export function step(stepId: string, state: string, code: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { stepId, state, code, count: null, total: null, by: state === 'open' || state === 'waiting' ? null : BOOKS, at: null, dueAt: state === 'open' ? '2026-12-10' : null, assignment: null, itemIds: [], detail: {}, ...over };
}

export function item(itemId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runItemId: `ri_${itemId}`, itemId, position: 1, title: itemId, ownerKind: 'human', evidenceKind: 'check', check: null, precondition: null, verb: null, deepLink: null, signoffKind: null, requiresEvidenceRef: false,
    prerequisiteItemIds: [], dueAt: '2026-12-10', undeletable: false, status: 'open', storedStatus: 'open', stale: false, blockedBy: null, checkResult: null, preconditionResult: null, completedBy: null, completedByKind: null,
    completedByName: null, completedAt: null, evidence: null, signoff: null, skipReason: null, skippedBy: null, skippedAt: null, ...over,
  };
}

export const checklist = (period: string, items: Record<string, unknown>[] = []): Record<string, unknown> => ({
  runId: `run_${period}`, templateId: period.length === 4 ? 'year_close' : 'month_close', templateLabel: 'x', kind: 'x', periodLabel: period, periodStart: `${period.slice(0, 4)}-01-01`, periodEnd: `${period.slice(0, 4)}-12-31`,
  status: 'open', abandonReason: null, nextItemId: null, openCount: 0, doneCount: 0, skippedCount: 0, itemCount: items.length, items,
});

const lastDay = (period: string): string => {
  const d = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0));
  return d.toISOString().slice(0, 10);
};

/** One month, open with eight of nine steps settled unless told otherwise. */
export function month(period: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'month', period, periodStart: `${period}-01`, periodEnd: lastDay(period), fiscalYear: period.slice(0, 4), today: '2026-12-22', baseCurrency: 'CHF', phase: 'open', lock: null, openSteps: 1, dueAt: '2026-12-10', closedMonths: null, monthCount: null,
    run: { runId: `run_${period}`, templateId: 'month_close', status: 'open' },
    steps: [
      step('bank', 'done', 'reconciled'),
      step('receipts', 'done', 'all_there', { count: 0, total: 4 }),
      step('entries', 'open', 'drafts', { count: 2, detail: { drafts: 2, missingTaxCodes: 0 } }),
      step('debtors', 'done', 'matches', { itemIds: ['debtors_reconciled'], detail: { openItemsMinor: 120000, ledger1100Minor: 120000, differenceMinor: 0 } }),
      step('creditors', 'done', 'matches', { itemIds: ['creditors_reconciled'], detail: { openBillsMinor: 5000, ledger2000Minor: 5000, differenceMinor: 0, onAccountMinor: 0 } }),
      step('accruals', 'not_needed', 'answered_no', { by: PERSON, at: '2026-12-04T08:00:00.000Z', itemIds: ['accruals_needed'] }),
      step('fx', 'not_needed', 'no_positions'),
      step('vat', 'not_needed', 'not_period_end'),
      step('review', 'done', 'all_approved', { count: 3, total: 3 }),
    ],
    checklist: checklist(period, [item('accruals_needed', { evidenceKind: 'choice', status: 'done', choice: { optionId: 'no', source: 'human' } })]),
    ...over,
  };
}

export function year(period: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...month(`${period}-12`), kind: 'year', period, periodStart: `${period}-01-01`, periodEnd: `${period}-12-31`, fiscalYear: period, openSteps: 0, phase: 'ready', closedMonths: 12, monthCount: 12,
    run: { runId: `run_${period}`, templateId: 'year_close', status: 'open' },
    steps: [step('months', 'done', 'complete', { count: 12, total: 12 }), step('seal', 'open', 'items_open', { count: 1, total: 1, itemIds: ['year_sealed'] })],
    checklist: checklist(period, [item('year_sealed', { evidenceKind: 'verb_result', verb: 'close_year' })]),
    ...over,
  };
}

const row = (v: Record<string, unknown>) => ({ period: v.period, periodStart: v.periodStart, periodEnd: v.periodEnd, phase: v.phase, lock: v.lock, openSteps: v.openSteps, dueAt: v.dueAt });

export function overview(of: string, months: Record<string, unknown>[], summary: Record<string, unknown> = year(of, { phase: 'running', closedMonths: 10 })): Record<string, unknown> {
  return { year: of, years: ['2025', '2026'], today: '2026-12-22', summary: { ...row(summary), closedMonths: summary.closedMonths, monthCount: summary.monthCount }, months: months.map(row) };
}
