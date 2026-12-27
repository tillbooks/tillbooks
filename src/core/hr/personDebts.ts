/**
 * E02 US-E02.14 (spesen-1): A PERSON OWES THE FIRM. A claim whose private part is larger than what it owes the person
 * (CHF 15 of the minibar on a hotel bill the company card paid) is approved like any other: its posting leaves the
 * payable account (2260) with the person's debt on it, and the claim itself is that debt.
 *
 *  - THE WAY it comes back is `spesen.person_debt` (`next_claim` by default), chosen anew for one claim at its approval
 *    (`debtWay`) or later (`expense_debt_settle`):
 *      `next_claim`: the next reimbursement keeps it back, before any advance (`advances.ts` asks here);
 *      `paid_in`: the person pays it back; nothing is kept back until a person records that money.
 *  - A SETTLEMENT is a row (`expense_debt_settlement`), never an edit: either the claim that kept it back, released when
 *    that reimbursement is reversed, or the entry of the money paid in, which counts while the entry stands
 *    (`isLiveNow`), so reversing it in the journal opens the debt again by itself. That reversal is not taken back
 *    (`reverseEntry.ts` names this verb): the money is recorded anew, against what is open then.
 *  - Nothing is ever taken off a wage here: OR Art. 323b Abs. 2 limits that, and it belongs to the payroll.
 *
 * §H-TENANT on every query. Imports no claim module: `claims.ts` and `advances.ts` import this one.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { isLiveNow } from '../ledger/reversalChain.js';
import { postEvent } from '../ledger/postingRules/door.js';
import { resolveBankAccount } from '../payments/accounts.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { EXPENSE_CLAIM_SOURCE } from './enums.js';
import { readClaimRow, readEmployeeRow } from './reads.js';
import type { ClaimRow } from './reads.js';

export const DEBT_WAYS = ['next_claim', 'paid_in'] as const;
export type DebtWay = (typeof DEBT_WAYS)[number];
export const isDebtWay = (value: unknown): value is DebtWay => (DEBT_WAYS as readonly unknown[]).includes(value);

/** The way a debt of this claim takes when nobody chooses: the setting's, `next_claim` under `refuse`. */
export function defaultDebtWay(ctx: WorkspaceContext): DebtWay {
  const set = getSetting<string>(ctx, 'spesen.person_debt');
  return isDebtWay(set) ? set : 'next_claim';
}

export interface PersonDebt {
  claimId: string;
  title: string;
  approvedAt: string | null;
  way: DebtWay;
  amountMinor: number;
  settledMinor: number;
  openMinor: number;
}

interface SettlementRow {
  id: string;
  kind: 'claim' | 'paid_in';
  claim_id: string | null;
  entry_id: string | null;
  amount_minor: number;
  created_at: string;
  created_by: string | null;
}

/** The settlements of one debt that stand now. */
export function liveSettlements(ctx: WorkspaceContext, debtClaimId: string): SettlementRow[] {
  const rows = ctx.store.db
    .prepare('SELECT id, kind, claim_id, entry_id, amount_minor, created_at, created_by FROM expense_debt_settlement WHERE workspace_id = ? AND debt_claim_id = ? AND released_at IS NULL ORDER BY created_at, id')
    .all(ctx.workspaceId, debtClaimId) as SettlementRow[];
  return rows.filter((r) => r.entry_id === null || isLiveNow(ctx, r.entry_id));
}

/** What a claim makes the person owe: an approved one that stands and comes out below zero; null for any other. */
export function debtOf(ctx: WorkspaceContext, claim: ClaimRow): PersonDebt | null {
  const amountMinor = -(claim.total_base_minor ?? 0);
  if (claim.status !== 'approved' || amountMinor <= 0 || claim.posted_entry_id === null || !isLiveNow(ctx, claim.posted_entry_id)) return null;
  const settledMinor = liveSettlements(ctx, claim.id).reduce((n, s) => n + s.amount_minor, 0);
  return { claimId: claim.id, title: claim.title, approvedAt: claim.approved_at, way: isDebtWay(claim.debt_way) ? claim.debt_way : 'next_claim', amountMinor, settledMinor, openMinor: amountMinor - settledMinor };
}

/** What is open of the debt this claim left, or null when it left none. For the card of a proposal (`vorschlagPin.ts`). */
export function openDebtMinorOf(ctx: WorkspaceContext, claimId: string): number | null {
  const claim = readClaimRow(ctx, claimId);
  return claim === undefined ? null : (debtOf(ctx, claim)?.openMinor ?? null);
}

/** Every debt of a person, oldest first, settled ones included. */
export function debtsOf(ctx: WorkspaceContext, employeeId: string): PersonDebt[] {
  const claims = ctx.store.db
    .prepare("SELECT * FROM expense_claim WHERE workspace_id = ? AND employee_id = ? AND status = 'approved' AND total_base_minor < 0 ORDER BY approved_at, id")
    .all(ctx.workspaceId, employeeId) as ClaimRow[];
  return claims.flatMap((c) => debtOf(ctx, c) ?? []);
}

/** What the next reimbursement of the person keeps back. */
export function debtToKeepBack(ctx: WorkspaceContext, employeeId: string): number {
  return debtsOf(ctx, employeeId).reduce((n, d) => n + (d.way === 'next_claim' ? Math.max(0, d.openMinor) : 0), 0);
}

/** Inside the reimburse transaction: up to `totalMinor` of the person's debts, oldest first. Returns what was kept back. */
export function keepBackDebts(ctx: WorkspaceContext, claimId: string, employeeId: string, totalMinor: number): number {
  let left = totalMinor;
  for (const d of debtsOf(ctx, employeeId)) {
    const take = d.way === 'next_claim' ? Math.min(left, d.openMinor) : 0;
    if (take <= 0) continue;
    writeSettlement(ctx, d.claimId, { kind: 'claim', claimId, entryId: null, amountMinor: take });
    left -= take;
  }
  return totalMinor - left;
}

/** A reversed reimbursement opens the debts it kept back again. */
export function releaseKeptBack(ctx: WorkspaceContext, claimId: string): void {
  ctx.store.db
    .prepare('UPDATE expense_debt_settlement SET released_at = ? WHERE workspace_id = ? AND claim_id = ? AND released_at IS NULL')
    .run(ctx.clock.now(), ctx.workspaceId, claimId);
}

/** How much of a claim's reimbursement was kept back for debts. */
export function keptBackBy(ctx: WorkspaceContext, claimId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(amount_minor), 0) AS n FROM expense_debt_settlement WHERE workspace_id = ? AND claim_id = ? AND released_at IS NULL')
    .get(ctx.workspaceId, claimId) as { n: number };
  return row.n;
}

function writeSettlement(ctx: WorkspaceContext, debtClaimId: string, s: { kind: 'claim' | 'paid_in'; claimId: string | null; entryId: string | null; amountMinor: number }): string {
  const id = ctx.ids.next('eds');
  ctx.store.db
    .prepare('INSERT INTO expense_debt_settlement (id, workspace_id, debt_claim_id, kind, claim_id, entry_id, amount_minor, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, ctx.workspaceId, debtClaimId, s.kind, s.claimId, s.entryId, s.amountMinor, ctx.actor, ctx.clock.now());
  return id;
}

const settleKeyOf = (input: DebtSettleInput): string => JSON.stringify(['expense_debt_settle', input.claimId, input.idempotencyKey]);

const needsAmount = (debt: PersonDebt): Result => err('needs_amount', { field: 'amountMinor', claimId: debt.claimId, openMinor: debt.openMinor, hint: 'name how much the person paid; openMinor is all that is open' });

/** What could never be approved is refused when an agent proposes it, so no card asks a person for it. */
export function prevalidateSettleDebt(ctx: WorkspaceContext, input: DebtSettleInput): Result | undefined {
  if (typeof input.claimId !== 'string' || !isDebtWay(input.way)) return undefined;
  // A call that ran already gets its stored answer, never a refusal of what it booked itself.
  if (ctx.store.recallIdempotent<Result>(ctx.workspaceId, settleKeyOf(input), 'expense_debt_settle') !== undefined) return undefined;
  const claim = readClaimRow(ctx, input.claimId);
  const debt = claim === undefined ? null : debtOf(ctx, claim);
  if (debt === null) return claim === undefined ? undefined : err('no_debt', { claimId: input.claimId });
  if (debt.openMinor <= 0) return err('debt_settled', { claimId: debt.claimId, amountMinor: debt.amountMinor, settledMinor: debt.settledMinor });
  const books = input.way === 'paid_in' && input.bankAccountId !== undefined;
  if (!books) return input.amountMinor === undefined ? undefined : err('invalid_input', { field: 'amountMinor', reason: 'only money paid in names an account and an amount' });
  if (input.amountMinor === undefined || input.amountMinor === null) return needsAmount(debt);
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_amount', { field: 'amountMinor', value: input.amountMinor });
  return input.amountMinor > debt.openMinor ? err('more_than_owed', { claimId: debt.claimId, amountMinor: input.amountMinor, openMinor: debt.openMinor }) : undefined;
}

/** Unwinds a refused posting out of the memo, so a refusal is never stored under the caller's key. */
class DebtAbort {
  constructor(public readonly result: Result) {}
}

export interface DebtSettleInput {
  claimId: string;
  way: string;
  /** `paid_in`: the account the money came in on, how much of the open debt it is, and the day. */
  bankAccountId?: string;
  amountMinor?: number;
  date?: string;
  confirm?: boolean;
  idempotencyKey: string;
}

/**
 * `expense_debt_settle`: choose how a person's debt comes back, or record that they paid it. `next_claim` books nothing.
 * `paid_in` without an account only chooses the way; with one it posts Dr bank / Cr the payable account, preview first.
 */
export function settleDebt(ctx: WorkspaceContext, input: DebtSettleInput): Result {
  for (const right of ['spesen.approve', 'post'] as const) {
    const capable = ctx.capabilities.assert(right);
    if (!capable.ok) return capable;
  }
  const guard = requireString(input.claimId, 'claimId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!isDebtWay(input.way)) return err('invalid_input', { field: 'way', allowed: [...DEBT_WAYS] });
  const way: DebtWay = input.way;
  const scopedKey = settleKeyOf(input);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_debt_settle');
  if (replayed !== undefined) return replayed;

  /** Read before the preview and again inside the transaction. */
  const openDebt = (): { debt: PersonDebt; claim: ClaimRow } | Result => {
    const claim = readClaimRow(ctx, input.claimId);
    if (claim === undefined) return err('not_found', { claimId: input.claimId });
    const debt = debtOf(ctx, claim);
    if (debt === null) return err('no_debt', { claimId: claim.id, hint: 'only an approved claim that comes out below zero is a debt of the person' });
    if (debt.openMinor <= 0) return err('debt_settled', { claimId: claim.id, amountMinor: debt.amountMinor, settledMinor: debt.settledMinor });
    return { debt, claim };
  };
  const seen = openDebt();
  if ('ok' in seen) return seen;

  const chooseWay = (claim: ClaimRow): void => {
    if (claim.debt_way === way) return;
    ctx.store.db.prepare('UPDATE expense_claim SET debt_way = ? WHERE workspace_id = ? AND id = ?').run(way, ctx.workspaceId, claim.id);
    ctx.audit.record({ entityKind: 'expense_claim', entityId: claim.id, action: 'debt_way', actor: ctx.actor, at: ctx.clock.now() });
  };
  const run = (act: () => Result): Result => {
    try {
      return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_debt_settle', act);
    } catch (e) {
      if (e instanceof DebtAbort) return e.result;
      throw e;
    }
  };

  if (way === 'next_claim' || input.bankAccountId === undefined) {
    if (input.amountMinor !== undefined || (way === 'next_claim' && input.bankAccountId !== undefined)) return err('invalid_input', { field: input.amountMinor !== undefined ? 'amountMinor' : 'bankAccountId', reason: 'only money paid in names an account and an amount' });
    return run(() => {
      const now = openDebt();
      if ('ok' in now) throw new DebtAbort(now);
      chooseWay(now.claim);
      return ok({ claimId: now.claim.id, debt: { ...now.debt, way } });
    });
  }

  const bank = resolveBankAccount(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;
  // The account the approval left the debt on, whatever the setting says since.
  const payable = seen.claim.debt_account_id;
  if (payable === undefined || payable === null) return err('needs_account', { role: 'employee_payable', claimId: seen.claim.id, reason: 'missing' });
  if (payable === bank.id) return err('invalid_input', { field: 'bankAccountId', reason: 'the account the debt stands on; name where the money came in' });
  if (input.date !== undefined && !isCalendarDay(input.date)) return err('invalid_input', { field: 'date' });
  const date = input.date ?? bookToday(ctx);
  const amountMinor = input.amountMinor;
  if (amountMinor === undefined || amountMinor === null) return needsAmount(seen.debt);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return err('invalid_amount', { field: 'amountMinor', value: amountMinor });
  if (amountMinor > seen.debt.openMinor) return err('more_than_owed', { claimId: seen.claim.id, amountMinor, openMinor: seen.debt.openMinor });
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;
  const lines = [{ account: bank.id, debit: amountMinor }, { account: payable, credit: amountMinor }];
  if (input.confirm !== true) return ok({ preview: { claimId: seen.claim.id, date, amountMinor, openMinor: seen.debt.openMinor, currency: baseCurrencyOf(ctx), lines }, confirmed: false });
  return run(() => {
    const now = openDebt();
    if ('ok' in now) throw new DebtAbort(now);
    if (amountMinor > now.debt.openMinor) throw new DebtAbort(err('more_than_owed', { claimId: now.claim.id, amountMinor, openMinor: now.debt.openMinor }));
    const employee = readEmployeeRow(ctx, now.claim.employee_id);
    const posted = postEvent(ctx, 'expense debt paid in', {
      date,
      source: EXPENSE_CLAIM_SOURCE,
      description: `Spesen ${now.claim.title}: Rückzahlung ${employee === undefined ? '' : `${employee.first_name} ${employee.last_name}`}`.trim(),
      idempotencyKey: `expense-debt-paid-${now.claim.id}-${ctx.ids.next('edp')}`,
      lines,
    });
    if (!posted.ok) throw new DebtAbort(posted);
    chooseWay(now.claim);
    writeSettlement(ctx, now.claim.id, { kind: 'paid_in', claimId: null, entryId: posted.entryId, amountMinor });
    ctx.audit.record({ entityKind: 'expense_claim', entityId: now.claim.id, action: 'debt_paid_in', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ claimId: now.claim.id, entryId: posted.entryId, confirmed: true, debt: debtOf(ctx, readClaimRow(ctx, now.claim.id) as ClaimRow) });
  });
}
