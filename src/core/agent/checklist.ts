/**
 * A26 US-A26.4, `monthEndChecklist`: aggregate the existing read models into a close checklist. It
 * WRITES NOTHING (readOnlyHint): every item is a count plus its drill-down ids, and the human (or
 * Treuhänder) acts on it. It composes A02 (drafts), A16 (`listOpenItems`), A17 (`openPayablesAsOf`), E02 (`claimsWaitingUpTo`) and A07
 * (`computeVatReturn`) rather than recomputing any of them. Both open-item lines are judged AS OF the month
 * end: an invoice or a bill paid after that day was still open on it, which is what 1100 and 2000 say too. The A22 FX line reads the revaluation run row for the month end
 * (D129 leg 2, N4): `ok` when the month's revaluation is posted and unreverted or when the books carry
 * no foreign-currency position at the month end, `attention` when positions exist and no run does
 * (the count is the positions, the note names a missing rate). Until 2026-09-10 the line said
 * `not_available` because the revaluation was not built; it is, and the line reads it.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { ok, err } from '../result.js';
import { listOpenItems } from '../debtors/index.js';
import { claimsWaitingUpTo } from '../hr/claimViews.js';
import { openPayablesAsOf } from '../purchase/index.js';
import { vatReturnFor } from '../vat/index.js';
import { computeFxRevaluation, isBooked, leftByRun, revaluationRunOf, type FxPosition, type FxUnvaluedPosition } from '../fx/index.js';

export interface MonthEndChecklistInput {
  period?: unknown;
}

export interface ChecklistItem {
  kind: string;
  count: number;
  drillIds: string[];
  status: 'ok' | 'attention' | 'not_available';
  note?: string;
}

/** Inclusive [start, end] ISO days for a `YYYY-MM` period. Pure arithmetic, no wall clock. */
function monthRange(period: string): { start: string; end: string } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  const daysInMonth = [31, (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const last = daysInMonth[month - 1] as number;
  return { start: `${m[1]}-${m[2]}-01`, end: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}` };
}

/** The A22 line of the month-end checklist (see the module docblock). */
function fxRevaluationItem(ctx: WorkspaceContext, periodEnd: string): ChecklistItem {
  const run = revaluationRunOf(ctx, periodEnd);
  const booked = run === undefined || run.reversed_at !== null ? null : (run.entry_id ?? run.residual_entry_id);
  // D330: an account nobody could value keeps the line open, before the booking and after it.
  const naming = (left: readonly { accountNumber: string; reason: string }[]): string =>
    left.length === 0 ? '' : `not valued: ${left.map((p) => `${p.accountNumber} (${p.reason})`).join(', ')}, decide with update_account {fxRevaluation}`;
  if (run !== undefined && booked !== null) {
    const left = leftByRun(ctx, run, periodEnd);
    if (left.length === 0) return { kind: 'fx_revaluation', count: 0, drillIds: [booked], status: 'ok', note: `posted, run ${run.id}` };
    return { kind: 'fx_revaluation', count: left.length, drillIds: [booked, ...left.map((p) => p.accountId)], status: 'attention', note: `posted, run ${run.id}; ${naming(left)}, then fx_revaluation_reverse and post again` };
  }
  const res = computeFxRevaluation(ctx, { periodEnd });
  if (!res.ok) {
    return { kind: 'fx_revaluation', count: 0, drillIds: [], status: 'not_available', note: `fx_revaluation refused: ${res.error ?? 'refused'}` };
  }
  const undecided = (res.unvaluedPositions as FxUnvaluedPosition[]).filter((p) => p.reason !== 'needs_rate');
  const named = naming(undecided);
  const positions = [...(res.positions as { accountId?: string }[]), ...(res.residuals as { accountId?: string }[]), ...undecided];
  const needsRate = Array.isArray(res.needsRate) ? (res.needsRate as unknown[]) : [];
  if (positions.length === 0 && needsRate.length === 0) {
    return { kind: 'fx_revaluation', count: 0, drillIds: [], status: 'ok', note: 'no foreign-currency position at the month end' };
  }
  // Every value stands as it is, or the company leaves its gains out (US-A22.11): there is nothing to book.
  const booksNothing = positions.length > 0 && undecided.length === 0 && needsRate.length === 0 && (res.residuals as unknown[]).length === 0 && !(res.positions as FxPosition[]).some(isBooked);
  if (booksNothing) return { kind: 'fx_revaluation', count: 0, drillIds: positions.map((p) => p.accountId).filter((id): id is string => typeof id === 'string'), status: 'ok', note: `nothing to book at ${periodEnd}: no difference, or only gains the company leaves out` };
  const again = `post_fx_revaluation {periodEnd: ${periodEnd}, seen: the fingerprint of fx_revaluation}`;
  const toBook = needsRate.length > 0 ? `${needsRate.length} position(s) without a rate; ${again} once the rates are on file` : positions.length > undecided.length ? `not posted; ${again}` : '';
  const drillIds = positions.map((p) => p.accountId).filter((id): id is string => typeof id === 'string');
  return {
    kind: 'fx_revaluation',
    count: positions.length + needsRate.length,
    drillIds,
    status: 'attention',
    note: [...(named === '' ? [] : [named]), ...(toBook === '' ? [] : [toBook])].join('; '),
  };
}

export function monthEndChecklist(ctx: WorkspaceContext, input: MonthEndChecklistInput): Result {
  if (typeof input.period !== 'string') return err('invalid_input', { field: 'period' });
  const range = monthRange(input.period);
  if (range === null) return err('invalid_input', { field: 'period', expected: 'YYYY-MM' });

  const items: ChecklistItem[] = [];

  // A02: dangling / unbalanced drafts up to the period end.
  const drafts = ctx.store.db
    .prepare(
      `SELECT id FROM journal_entry
        WHERE workspace_id = ? AND status = 'draft' AND date <= ?
        ORDER BY date DESC`,
    )
    .all(ctx.workspaceId, range.end) as { id: string }[];
  items.push({
    kind: 'dangling_drafts',
    count: drafts.length,
    drillIds: drafts.map((d) => d.id),
    status: drafts.length > 0 ? 'attention' : 'ok',
  });

  // A16: open debtors as of the period end (composed, not recomputed).
  const op = listOpenItems(ctx, { asOf: range.end });
  if (op.ok) {
    const opItems = Array.isArray(op.items) ? (op.items as { documentId?: string }[]) : [];
    const drillIds = opItems.map((i) => i.documentId).filter((d): d is string => typeof d === 'string');
    items.push({
      kind: 'open_debtors',
      count: opItems.length,
      drillIds,
      status: opItems.length > 0 ? 'attention' : 'ok',
    });
  }

  // A17: the supplier bills open as of the period end. Settlement decides, not the lifecycle status: a paid
  // bill stays `posted`, and counting those put 50 on a month with 10 bills to pay.
  const bills = openPayablesAsOf(ctx, range.end);
  items.push({
    kind: 'open_creditors',
    count: bills.count,
    drillIds: bills.ids,
    status: bills.count > 0 ? 'attention' : 'ok',
  });

  // E02: expense claims nobody approved yet, with a cost of this month or before.
  const claims = claimsWaitingUpTo(ctx, range.end);
  // The ids only for who may open a claim: a role that reads the books learns how many wait, not whose.
  const opens = ctx.capabilities.assert('hr.manage').ok || ctx.capabilities.assert('spesen.approve').ok;
  items.push({ kind: 'open_claims', count: claims.length, drillIds: opens ? claims : [], status: claims.length > 0 ? 'attention' : 'ok' });

  // A07: a MWST preview for the month (composed).
  const vat = vatReturnFor(ctx, 'month_checklist', { periodStart: range.start, periodEnd: range.end });
  if (vat.ok) {
    const payableMinor = typeof vat.payableMinor === 'number' ? vat.payableMinor : 0;
    const creditMinor = typeof vat.creditMinor === 'number' ? vat.creditMinor : 0;
    items.push({
      kind: 'vat_preview',
      count: 0,
      drillIds: [],
      status: 'ok',
      note: `payableMinor=${payableMinor}, creditMinor=${creditMinor}, basis=${String(vat.basis)}`,
    });
  }

  // A22 FX revaluation at the month end: the run row first (posted and not reverted through
  // fx_revaluation_reverse), then the positions the read would revalue.
  items.push(fxRevaluationItem(ctx, range.end));

  return ok({ period: input.period, items });
}
