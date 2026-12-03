/**
 * Q03 (D242), Spesen und Abgrenzungen: the payroll accruals, delegated to A38's Abgrenzung pair.
 *
 * TILL computes no wage, so it does not know a salary. What the period owes is still the books' business
 * (periodengerecht, OR 958b): the 13th salary is earned month by month and paid once, and untaken holidays
 * are owed at year end. The provider (or the person) declares the figure; TILL books it:
 *   - `thirteenth` (lo-use-accrual-13th, `payroll.accrue_13th=off`): for wage month M, the declared basis of
 *     that month (the gross the 13th salary accrues on) is stored; the accrual is one twelfth of the year's
 *     declared bases up to M, minus the 13th salary already paid this year (the standing `thirteenth` wage
 *     journals' debit on the accrual expense account). An exit or the December run that pays the 13th lowers
 *     the next accrual by what it paid, so nothing is released twice.
 *   - `holiday` (lo-use-accrual-holiday, `payroll.accrue_holidays=off`): at year end, untaken days times the
 *     declared daily rate, or the declared amount.
 * Each posts as an A38 `accrued_expense` (Debit the wage cost, Credit 2300 Passive Rechnungsabgrenzung) with its
 * automatic Rückbuchung on the first day after, so every month and every year carries exactly its own figure.
 *
 * MONEY PATH: preview first, nothing written and the key not consumed until `confirm:true`; the A38 pair posts
 * through its own owned path (P3); idempotent on ROWS; one standing payroll accrual per kind and period
 * (`already_accrued`, take it back with `accrual_reverse` first); the records are append-only (trigger).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { accrualCreate, accrualPost, ACCRUAL_KIND_RULES } from '../accruals/index.js';

// The two tables live in `./ledgerSchema.ts` (`payroll_accrual_bases`, `payroll_accruals`), append-only by trigger.

export const PAYROLL_ACCRUAL_KINDS = ['thirteenth', 'holiday'] as const;
export type PayrollAccrualKind = (typeof PAYROLL_ACCRUAL_KINDS)[number];

export interface PayrollAccrualInput {
  kind?: PayrollAccrualKind;
  /** thirteenth: the wage month YYYY-MM. */
  month?: string;
  /** thirteenth: the month's declared basis in Rappen. */
  basisMinor?: number;
  /** holiday: the year YYYY. */
  year?: string;
  /** holiday: untaken days (up to one decimal) and the declared daily rate, or the amount itself. */
  untakenDays?: number;
  dailyRateMinor?: number;
  amountMinor?: number;
  confirm?: boolean;
  idempotencyKey: string;
}

class AccrualAbort {
  constructor(public readonly result: Result) {}
}

function lastDayOfMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(d).padStart(2, '0')}`;
}

/** The newest declared basis per month of `year` up to and including `month`, with `override` for `month`. */
function declaredBases(ctx: WorkspaceContext, month: string, override: number): number {
  const year = month.slice(0, 4);
  const rows = ctx.store.db
    .prepare(
      `SELECT wage_month, basis_minor FROM payroll_accrual_bases
        WHERE workspace_id = ? AND substr(wage_month, 1, 4) = ? AND wage_month < ?
        ORDER BY created_at, rowid`,
    )
    .all(ctx.workspaceId, year, month) as { wage_month: string; basis_minor: number }[];
  const latest = new Map<string, number>();
  for (const r of rows) latest.set(r.wage_month, r.basis_minor);
  let sum = override;
  for (const v of latest.values()) sum += v;
  return sum;
}

/** The 13th salary already paid in `year` through `month`: debits on the accrual expense account of standing 13th journals. */
function thirteenthPaid(ctx: WorkspaceContext, month: string, expenseAccount: string): number {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.posted_entry_id, COALESCE(d.wage_month, substr(p.entry_date, 1, 7)) AS wm FROM wage_journal_posts p
         LEFT JOIN wage_journal_post_detail d ON d.wage_journal_post_id = p.id AND d.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.run_kind = 'thirteenth'`,
    )
    .all(ctx.workspaceId) as { posted_entry_id: string; wm: string }[];
  let paid = 0;
  for (const r of rows) {
    if (r.wm.slice(0, 4) !== month.slice(0, 4) || r.wm > month) continue;
    // A reversed journal (its mirror posted) pays nothing.
    const mirrored = ctx.store.db
      .prepare("SELECT 1 FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ? AND status = 'posted'")
      .get(ctx.workspaceId, r.posted_entry_id);
    if (mirrored !== undefined) continue;
    const row = ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id
          WHERE l.entry_id = ? AND a.workspace_id = ? AND a.number = ?`,
      )
      .get(r.posted_entry_id, ctx.workspaceId, expenseAccount) as { n: number };
    paid += row.n;
  }
  return paid;
}

/** A standing payroll accrual of this kind and period: its A38 accrual still `posted` (not taken back). */
function standingAccrual(ctx: WorkspaceContext, kind: PayrollAccrualKind, period: string): { id: string; accrualId: string } | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT p.id, p.accrual_id FROM payroll_accruals p JOIN accrual a ON a.id = p.accrual_id AND a.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.kind = ? AND p.period = ? AND a.status = 'posted' ORDER BY p.created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, kind, period) as { id: string; accrual_id: string } | undefined;
  return row === undefined ? undefined : { id: row.id, accrualId: row.accrual_id };
}

/** Preview then post one payroll accrual. */
export function payrollAccrualPost(ctx: WorkspaceContext, input: PayrollAccrualInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (input.kind !== 'thirteenth' && input.kind !== 'holiday') return err('invalid_input', { field: 'kind', allowed: [...PAYROLL_ACCRUAL_KINDS] });
  const kind = input.kind;
  const setting = kind === 'thirteenth' ? 'payroll.accrue_13th' : 'payroll.accrue_holidays';
  if (getSetting<string>(ctx, setting) !== 'on') return err('feature_off', { setting, hint: `turn ${setting} on to accrue` });
  const expenseAccount = String(getSetting<string>(ctx, 'payroll.accrual_expense_account'));

  let period: string;
  let periodEnd: string;
  let amount: number;
  let description: string;
  let detail: Record<string, unknown>;
  if (kind === 'thirteenth') {
    if (typeof input.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) return err('invalid_input', { field: 'month', reason: 'YYYY-MM' });
    if (typeof input.basisMinor !== 'number' || !Number.isSafeInteger(input.basisMinor) || input.basisMinor < 0) {
      return err('invalid_input', { field: 'basisMinor', reason: 'the month\'s declared basis, non-negative Rappen' });
    }
    period = input.month;
    periodEnd = lastDayOfMonth(input.month);
    const bases = declaredBases(ctx, input.month, input.basisMinor);
    const cumulative = Math.round(bases / 12);
    const paid = thirteenthPaid(ctx, input.month, expenseAccount);
    amount = cumulative - paid;
    description = `Abgrenzung 13. Monatslohn ${input.month}`;
    detail = { basesToDateMinor: bases, accruedToDateMinor: cumulative, paidToDateMinor: paid };
  } else {
    if (typeof input.year !== 'string' || !/^\d{4}$/.test(input.year)) return err('invalid_input', { field: 'year', reason: 'YYYY' });
    period = input.year;
    periodEnd = `${input.year}-12-31`;
    if (input.amountMinor !== undefined) {
      if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 0) return err('invalid_input', { field: 'amountMinor' });
      amount = input.amountMinor;
    } else {
      const days = input.untakenDays;
      const rate = input.dailyRateMinor;
      if (typeof days !== 'number' || !Number.isFinite(days) || days < 0 || Math.round(days * 10) !== days * 10) {
        return err('invalid_input', { field: 'untakenDays', reason: 'untaken days, at most one decimal' });
      }
      if (typeof rate !== 'number' || !Number.isSafeInteger(rate) || rate < 0) return err('invalid_input', { field: 'dailyRateMinor' });
      amount = Math.round((Math.round(days * 10) * rate) / 10);
    }
    description = `Abgrenzung Ferienguthaben ${input.year}`;
    detail = { ...(input.untakenDays !== undefined ? { untakenDays: input.untakenDays, dailyRateMinor: input.dailyRateMinor } : {}) };
  }
  // Critic 25.11 (area 12): the balance account is the one the inner `accrual_create` credits (the A38 rule of
  // an `accrued_expense`, given no balanceAccount), read from that rule, never restated as a constant here.
  const preview = { kind, period, periodEnd, amountMinor: amount, expenseAccount, balanceAccount:ACCRUAL_KIND_RULES.accrued_expense.balanceAccountNumber, balanceAccountSource: 'accrued_expense', reversalDate: 'the first day after periodEnd', description, ...detail };
  const nothing = amount <= 0;
  // A holiday year with nothing untaken has nothing to record. A 13th month that owes nothing (the paid 13th
  // covers it) still declares its basis: later months sum it, or they would undercount.
  if (nothing && kind === 'holiday') return err('nothing_to_post', { preview, reason: 'nothing is owed for this period' });
  const standing = standingAccrual(ctx, kind, period);
  if (input.confirm !== true) {
    if (nothing) return ok({ preview, posted: false, reason: 'nothing_to_post' });
    return ok({ preview, ...(standing !== undefined ? { warnings: [{ code: 'already_accrued', payrollAccrualId: standing.id, accrualId: standing.accrualId }] } : {}) });
  }

  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'payroll_accrual_post');
  if (replayed !== undefined) return replayed;
  const run = (): Result => {
    const again = nothing ? undefined : standingAccrual(ctx, kind, period);
    if (again !== undefined) {
      throw new AccrualAbort(err('already_accrued', { payrollAccrualId: again.id, accrualId: again.accrualId, hint: 'take the standing accrual back with accrual_reverse first' }));
    }
    const at = ctx.clock.now();
    if (kind === 'thirteenth') {
      ctx.store.db
        .prepare('INSERT INTO payroll_accrual_bases (id, workspace_id, wage_month, basis_minor, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('pab'), ctx.workspaceId, period, input.basisMinor as number, ctx.actor, at);
    }
    if (nothing) {
      ctx.audit.record({ entityKind: 'payroll_accrual', entityId: `${kind}:${period}`, action: 'declare', actor: ctx.actor, at });
      return ok({ posted: false, reason: 'nothing_to_post', preview });
    }
    const sourceRef = `payroll:${kind}:${period}`;
    const created = ctx.store.innerWrite('payroll_accrual_post', () =>
      accrualCreate(ctx, {
        kind: 'accrued_expense',
        periodEnd,
        amountMinor: amount,
        contraAccount: expenseAccount,
        description,
        sourceRef,
        idempotencyKey: `${input.idempotencyKey}:acc`,
      }),
    );
    if (!created.ok) throw new AccrualAbort(created);
    const accrualId = (created as unknown as { accrual: { id: string } }).accrual?.id ?? (created as unknown as { accrualId: string }).accrualId;
    const own = ctx.store.db
      .prepare('SELECT source_ref FROM accrual WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, accrualId) as { source_ref: string | null } | undefined;
    if (own === undefined || own.source_ref !== sourceRef) {
      throw new AccrualAbort(err('inner_write_not_own', { composite: 'payroll_accrual_post', inner: 'accrual_create', accrualId }));
    }
    const posted = ctx.store.innerWrite('payroll_accrual_post', () => accrualPost(ctx, { accrualId, idempotencyKey: `${input.idempotencyKey}:post` }));
    if (!posted.ok) throw new AccrualAbort(posted);
    const p = posted as unknown as { entryId: string; reversalEntryId: string; reversalDate: string };
    const id = ctx.ids.next('pac');
    ctx.store.db
      .prepare('INSERT INTO payroll_accruals (id, workspace_id, kind, period, accrual_id, entry_id, amount_minor, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, kind, period, accrualId, p.entryId, amount, ctx.actor, at);
    ctx.audit.record({ entityKind: 'payroll_accrual', entityId: id, action: 'post', actor: ctx.actor, at });
    return ok({ payrollAccrualId: id, accrualId, entryId: p.entryId, reversalEntryId: p.reversalEntryId, reversalDate: p.reversalDate, preview });
  };
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'payroll_accrual_post', run);
  } catch (e) {
    if (e instanceof AccrualAbort) return e.result;
    throw e;
  }
}

/** The payroll accruals, newest first, with whether each still stands (§H-TENANT). */
export function listPayrollAccruals(ctx: WorkspaceContext, input: { kind?: string; year?: string }): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.*, a.status AS accrual_status FROM payroll_accruals p JOIN accrual a ON a.id = p.accrual_id AND a.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? ORDER BY p.period DESC, p.created_at DESC`,
    )
    .all(ctx.workspaceId) as { id: string; kind: string; period: string; accrual_id: string; entry_id: string; amount_minor: number; accrual_status: string; created_at: string }[];
  const kept = rows.filter((r) => (input.kind === undefined || r.kind === input.kind) && (input.year === undefined || r.period.startsWith(input.year)));
  return ok({
    accruals: kept.map((r) => ({ id: r.id, kind: r.kind, period: r.period, accrualId: r.accrual_id, entryId: r.entry_id, amountMinor: r.amount_minor, standing: r.accrual_status === 'posted', createdAt: r.created_at })),
    total: kept.length,
  });
}
