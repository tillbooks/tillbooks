/**
 * E02 US-E02.10 (D240): advances to people and what each person is still owed.
 *
 *  - sp-pay-advance (Add now, off, `spesen.advances`): an advance is an A14 outgoing payment to the
 *    person's contact on the PAYABLE account (Dr 2260 / Cr bank), so the account carries the net. The next
 *    reimbursement offsets the open advance (`offsetAdvances`, called inside the reimburse transaction):
 *    the claim pays only what the advance did not cover, and a claim the advance covers in full pays nothing
 *    and closes. Each offset is a row (`expense_advance_offset`), never an edit of the advance, and a
 *    reversed reimbursement RELEASES its offsets (`releaseAdvanceOffsets`), so the advance is open again.
 *  - sp-pay-balance: `employeeBalances` reads, per person, the approved claims not yet paid minus the open
 *    advances. The figure is computed from the claim and advance rows, so it is the per-person split of
 *    the 2260 balance the ledger carries.
 *
 * A person's debt from an earlier claim (US-E02.14, `personDebts.ts`) is kept back the same way and first, whatever the
 * setting for advances says, so every payer that plans through `plannedOffset` pays the right rest.
 *
 * §H-TENANT on every query; an advance whose payment was reversed (A14 `reverse_payment`) no longer counts.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { resolveBankAccount } from '../payments/accounts.js';
import { recordPayment, PAYMENT_INTENTS } from '../payments/payment.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { readEmployeeRow, ownEmployeeId } from './reads.js';
import { widensList } from '../access/recordReaders.js';
import { bookToday } from '../time/day.js';
import { debtToKeepBack, debtsOf, keepBackDebts, releaseKeptBack, keptBackBy } from './personDebts.js';

/** Unwinds a refused payment out of the memo, so a refusal is never stored under the caller's key. */
class AdvanceAbort {
  constructor(public readonly result: Result) {}
}

// The tables live in `schema.ts` (`HR_ADVANCE_SCHEMA_SQL`), beside the rest of E02's DDL.

interface OpenAdvance {
  id: string;
  open_minor: number;
}

/** The person's advances still open (paid, payment standing, not fully offset), oldest first. */
function openAdvances(ctx: WorkspaceContext, employeeId: string): OpenAdvance[] {
  return ctx.store.db
    .prepare(
      `SELECT a.id AS id,
              a.amount_minor - COALESCE((SELECT SUM(o.amount_minor) FROM expense_advance_offset o
                                          WHERE o.workspace_id = a.workspace_id AND o.advance_id = a.id AND o.released_at IS NULL), 0) AS open_minor
         FROM expense_advance a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.employee_id = ? AND p.reversed_at IS NULL
        ORDER BY a.paid_on, a.created_at, a.id`,
    )
    .all(ctx.workspaceId, employeeId) as OpenAdvance[];
}

export function openAdvanceMinor(ctx: WorkspaceContext, employeeId: string): number {
  return openAdvances(ctx, employeeId).reduce((n, a) => n + Math.max(0, a.open_minor), 0);
}

/**
 * Inside the reimburse transaction: keep back what the person owes, then offset up to the rest against their open
 * advances, oldest first, one row per debt and advance touched. Returns the amount kept back altogether.
 */
export function offsetAdvances(ctx: WorkspaceContext, claimId: string, employeeId: string, totalMinor: number): number {
  let left = totalMinor - keepBackDebts(ctx, claimId, employeeId, totalMinor);
  if (getSetting<string>(ctx, 'spesen.advances') !== 'on') return totalMinor - left;
  const now = ctx.clock.now();
  for (const a of openAdvances(ctx, employeeId)) {
    if (left <= 0) break;
    const take = Math.min(left, a.open_minor);
    if (take <= 0) continue;
    ctx.store.db
      .prepare('INSERT INTO expense_advance_offset (id, workspace_id, advance_id, claim_id, amount_minor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('eao'), ctx.workspaceId, a.id, claimId, take, now);
    left -= take;
  }
  return totalMinor - left;
}

/** The plan only (no write): what an offset WOULD take, for the reimburse preview. */
export function plannedOffset(ctx: WorkspaceContext, employeeId: string, totalMinor: number): number {
  const advances = getSetting<string>(ctx, 'spesen.advances') === 'on' ? openAdvanceMinor(ctx, employeeId) : 0;
  return Math.min(totalMinor, debtToKeepBack(ctx, employeeId) + advances);
}

/**
 * The plan for the next claim of a person when earlier claims of the same batch already took `takenMinor` of
 * the open advance (no write). Several claims reimbursed one after the other offset in that order inside one
 * transaction, so a batch that puts the paid amount on a payment file (the net-pay run, a bank line, the
 * payment run seam) plans each claim through this, built on `plannedOffset`, the figure `reimburseClaim`
 * checks, so the file and the books cannot drift. A claim the caller then leaves out takes nothing: the
 * caller adds its offset to `takenMinor` only for a claim it pays.
 */
export function plannedOffsetAfter(ctx: WorkspaceContext, employeeId: string, totalMinor: number, takenMinor: number): number {
  if (takenMinor <= 0) return plannedOffset(ctx, employeeId, totalMinor);
  return Math.max(0, plannedOffset(ctx, employeeId, totalMinor + takenMinor) - takenMinor);
}

/** A reversed reimbursement gives its advance offsets back (the advance is open again). */
export function releaseAdvanceOffsets(ctx: WorkspaceContext, claimId: string): void {
  ctx.store.db
    .prepare('UPDATE expense_advance_offset SET released_at = ? WHERE workspace_id = ? AND claim_id = ? AND released_at IS NULL')
    .run(ctx.clock.now(), ctx.workspaceId, claimId);
  releaseKeptBack(ctx, claimId);
}

export function claimHasLiveOffsets(ctx: WorkspaceContext, claimId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT 1 AS one FROM expense_advance_offset WHERE workspace_id = ? AND claim_id = ? AND released_at IS NULL LIMIT 1')
    .get(ctx.workspaceId, claimId) as { one: number } | undefined;
  return row !== undefined || keptBackBy(ctx, claimId) > 0;
}

// --- pay an advance --------------------------------------------------------------------------------

export interface AdvancePayInput {
  employeeId: string;
  amountMinor: number;
  bankAccountId?: string;
  date?: string;
  note?: string;
  confirm?: boolean;
  idempotencyKey: string;
}

function payableAccount(ctx: WorkspaceContext): { id: string; number: string } | Result {
  const number = getSetting<string>(ctx, 'spesen.payable_account').trim() || '2260';
  const row = ctx.store.db
    .prepare('SELECT id, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string; archived: number } | undefined;
  if (row === undefined || row.archived === 1) return err('needs_account', { role: 'employee_payable', number, reason: row === undefined ? 'missing' : 'archived' });
  return { id: row.id, number };
}

export function payAdvance(ctx: WorkspaceContext, input: AdvancePayInput): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const paying = ctx.capabilities.assert('pay');
  if (!paying.ok) return paying;
  const guard = requireString(input.employeeId, 'employeeId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (getSetting<string>(ctx, 'spesen.advances') !== 'on') return err('setting_off', { key: 'spesen.advances', hint: 'switch on advances in the settings first' });
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_amount', { field: 'amountMinor', value: input.amountMinor });

  const scopedKey = JSON.stringify(['expense_advance_pay', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_advance_pay');
  if (replayed !== undefined) return replayed;

  const employee = readEmployeeRow(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { employeeId: input.employeeId });
  if (employee.contact_id === null) return err('needs_employee_contact', { employeeId: employee.id });
  if (typeof input.bankAccountId !== 'string' || input.bankAccountId.length === 0) return err('needs_bank_account', { field: 'bankAccountId' });
  const bank = resolveBankAccount(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;
  const payable = payableAccount(ctx);
  if ('ok' in payable) return payable;
  const date = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : bookToday(ctx);
  const periodOpen = ctx.periods.assertOpen(date);
  if (!periodOpen.ok) return periodOpen;
  const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim() : null;
  const preview = { employeeId: employee.id, amountMinor: input.amountMinor, date, payableAccountNumber: payable.number, currency: baseCurrencyOf(ctx) };
  if (input.confirm !== true) return ok({ preview, confirmed: false });

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_advance_pay', () => {
      const paid = recordPayment(ctx, {
        direction: 'outgoing',
        date,
        amountMinor: input.amountMinor,
        bankAccountId: input.bankAccountId as string,
        counterpartyKind: 'supplier',
        counterpartyId: employee.contact_id as string,
        payableAccountId: payable.id,
        intent: PAYMENT_INTENTS.record,
        idempotencyKey: `expense-advance-${ctx.ids.next('eak')}`,
      });
      // The period may refuse here (a filed return and a VAT touch): a retry after the cause is gone must post.
      if (!paid.ok) throw new AdvanceAbort(paid);
      const paymentId = (paid as unknown as { paymentId: string }).paymentId;
      const id = ctx.ids.next('adv');
      const now = ctx.clock.now();
      ctx.store.db
        .prepare('INSERT INTO expense_advance (id, workspace_id, employee_id, amount_minor, payment_id, paid_on, note, idempotency_key, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, ctx.workspaceId, employee.id, input.amountMinor, paymentId, date, note, input.idempotencyKey, ctx.actor, now);
      ctx.audit.record({ entityKind: 'expense_advance', entityId: id, action: 'pay', actor: ctx.actor, at: now });
      return ok({ advanceId: id, paymentId, ...preview, confirmed: true });
    });
  } catch (e) {
    if (e instanceof AdvanceAbort) return e.result;
    throw e;
  }
}

// --- what each person is still owed (sp-pay-balance) -----------------------------------------------

export interface BalanceInput {
  employeeId?: string;
}

export interface EmployeeBalance {
  employeeId: string;
  name: string;
  owedBaseMinor: number;
  approvedBaseMinor: number;
  openAdvanceMinor: number;
  openClaims: number;
  /** What the person owes from claims that came out below zero (US-E02.14); left out while there is none. */
  openDebtMinor?: number;
}

export function balancesFor(ctx: WorkspaceContext, employeeIds: string[]): Map<string, EmployeeBalance> {
  const out = new Map<string, EmployeeBalance>();
  for (const id of employeeIds) {
    const emp = readEmployeeRow(ctx, id);
    if (emp === undefined) continue;
    const approved = ctx.store.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total_base_minor), 0) AS total FROM expense_claim WHERE workspace_id = ? AND employee_id = ? AND status = 'approved' AND total_base_minor >= 0")
      .get(ctx.workspaceId, id) as { n: number; total: number };
    const advance = openAdvanceMinor(ctx, id);
    const debt = debtsOf(ctx, id).reduce((n, d) => n + d.openMinor, 0);
    out.set(id, {
      employeeId: id,
      name: `${emp.first_name} ${emp.last_name}`.trim(),
      owedBaseMinor: approved.total - advance - debt,
      approvedBaseMinor: approved.total,
      openAdvanceMinor: advance,
      openClaims: approved.n,
      ...(debt !== 0 ? { openDebtMinor: debt } : {}),
    });
  }
  return out;
}

export function employeeBalances(ctx: WorkspaceContext, input: BalanceInput): Result {
  const readable = ctx.capabilities.assert('hr.read');
  if (!readable.ok) return readable;
  // Self-scoped like the claim list: only hr.manage or spesen.approve reads a colleague's figure.
  const wide = widensList(ctx, 'expense_claim');
  let ids: string[];
  if (!wide) {
    const own = ownEmployeeId(ctx);
    if (own === null || (input.employeeId !== undefined && input.employeeId !== own)) return ok({ currency: baseCurrencyOf(ctx), balances: [], selfScoped: true });
    ids = [own];
  } else if (typeof input.employeeId === 'string' && input.employeeId !== '') {
    ids = [input.employeeId];
  } else {
    ids = (ctx.store.db.prepare('SELECT id FROM employee WHERE workspace_id = ? AND archived = 0 ORDER BY last_name, first_name, id').all(ctx.workspaceId) as { id: string }[]).map((r) => r.id);
  }
  const balances = [...balancesFor(ctx, ids).values()];
  return ok({ currency: baseCurrencyOf(ctx), balances, selfScoped: !wide });
}
