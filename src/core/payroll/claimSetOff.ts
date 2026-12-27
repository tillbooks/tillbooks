/**
 * Lohn US-Q02.13 (D282, D306 point 3, slice L4, rulings R-L29, R-L32, R-L66 to R-L68): the SET-OFF of two net-pay claims
 * of one person, kinds `set_off` and `set_off_undo` of `payroll_claim_settle`.
 *
 * A person paid more than one claim asks and still owes another: under `payroll.claim_set_off = same_person` a person
 * records that the first pays the second (OR 120 Abs. 1), with the day the employee was told (OR 124 Abs. 1). It moves
 * the person's money between two claims on ONE account and posts nothing, so the ledger does not change; everything
 * that keeps it from saying something the ledger does not is therefore checked here:
 *  - only money the person PAID, never wage that was withheld (that is paid out, OR 125 Ziff. 2);
 *  - both claims of the same person in this workspace, all their lines and money on one account;
 *  - neither day before both amounts last arose, neither after today, the day itself in an open period.
 *
 * §H-TENANT: every statement is scoped by `ctx.workspaceId`. Append-only: an undo is a row of its own.
 */

import type { WorkspaceContext } from '../context.js';
import { cancelRightMissing } from '../access/cancelRight.js';
import { cancelRefused } from '../access/secondPerson.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { accountNumberOf, accountsOfClaims } from './claimAccounts.js';
import {
  claimEvents, claimsOfPerson, lastRoseTo, linesOf, live, moveStands, movesOf, owedParts, readClaim, setOffsGivenBy, stateOfSums, sumEvents, undoOf,
} from './claimState.js';
import type { ClaimSums, MoveRow } from './claimState.js';

export interface SetOffInput {
  claimId: string;
  kind: 'set_off' | 'set_off_undo';
  amountMinor: number;
  fromClaimId?: string;
  undoMoveId?: string;
  date?: string;
  declaredOn?: string;
  reason?: string;
  expectOpenMinor?: number;
  confirm?: boolean;
  idempotencyKey: string;
}

/** What a set-off or an undo would record, checked against the book as it is now. */
interface SetOffPlan {
  claimId: string;
  amountMinor: number;
  date: string;
  declaredOn: string | null;
  fromClaimId: string | null;
  undoesMoveId: string | null;
  /** The one account both claims stand on; an undo takes the set-off's. */
  accountId: string | null;
  preview: Record<string, unknown>;
}

const openOf = (s: ClaimSums): number => stateOfSums(s).openMinor;
const setOffPartOf = (s: ClaimSums): number => owedParts(s).setOffPartMinor;

/** A real day on or before today and on or after `bound`, else the refusal naming the bound. */
function dayRefusal(ctx: WorkspaceContext, field: string, day: string, bound: string): Result | null {
  const today = bookToday(ctx);
  if (day > today) return err('invalid_input', { field, latest: today, reason: 'a set-off is recorded when it happened, never ahead' });
  if (day < bound) return err('invalid_input', { field, earliest: bound, reason: 'on that day the two amounts did not both exist yet' });
  return null;
}

function planSetOff(ctx: WorkspaceContext, input: SetOffInput): SetOffPlan | Result {
  if (getSetting<string>(ctx, 'payroll.claim_set_off') !== 'same_person') {
    return err('set_off_off', { setting: 'payroll.claim_set_off', reason: 'setting one claim off against another is off: pay the amount owed out, or switch it on' });
  }
  const claim = readClaim(ctx, input.claimId);
  if (claim === undefined) return err('claim_unknown', { claimId: input.claimId ?? null });
  const from = readClaim(ctx, input.fromClaimId);
  if (from === undefined) return err('claim_unknown', { field: 'fromClaimId', claimId: input.fromClaimId ?? null });
  if (from.id === claim.id) return err('invalid_input', { field: 'fromClaimId', reason: 'name another claim of the same person' });
  if (from.employee_id !== claim.employee_id) return err('set_off_other_person', { claimId: claim.id, fromClaimId: from.id });
  if (input.declaredOn === undefined || input.declaredOn === '') {
    return err('set_off_not_declared', { field: 'declaredOn', reason: 'a set-off counts only once the person was told (OR 124 Abs. 1): give the day' });
  }
  if (typeof input.declaredOn !== 'string' || !isCalendarDay(input.declaredOn)) return err('invalid_input', { field: 'declaredOn', reason: 'YYYY-MM-DD' });
  if (typeof input.date !== 'string' || !isCalendarDay(input.date)) return err('invalid_input', { field: 'date', reason: 'the day the set-off counts from, YYYY-MM-DD' });

  const toEvents = claimEvents(ctx, claim.id);
  const fromEvents = claimEvents(ctx, from.id);
  const to = stateOfSums(sumEvents(toEvents));
  const owed = owedParts(sumEvents(fromEvents));
  if (input.amountMinor > to.openMinor || input.amountMinor > owed.owedMinor) {
    return err('set_off_exceeds', { claimId: claim.id, fromClaimId: from.id, openMinor: to.openMinor, owedMinor: owed.owedMinor, amountMinor: input.amountMinor });
  }
  if (input.amountMinor > owed.setOffPartMinor) {
    return err('set_off_wage_part', {
      fromClaimId: from.id,
      wagePartMinor: owed.wagePartMinor,
      setOffPartMinor: owed.setOffPartMinor,
      amountMinor: input.amountMinor,
      hint: 'the rest is wage that was withheld and is owed back: pay the wage part out and record refunded',
    });
  }
  const accounts = accountsOfClaims(ctx, [claim.id, from.id]);
  if (accounts.length !== 1) {
    return err('set_off_account_differs', { claimId: claim.id, fromClaimId: from.id, accounts: accounts.map((id) => accountNumberOf(ctx, id)).sort(), reason: 'the two claims stand on different accounts, and a set-off posts nothing' });
  }
  const openSince = lastRoseTo(toEvents, openOf, input.amountMinor) as string;
  const owedSince = lastRoseTo(fromEvents, setOffPartOf, input.amountMinor) as string;
  const bound = openSince > owedSince ? openSince : owedSince;
  const outside = dayRefusal(ctx, 'date', input.date, bound) ?? dayRefusal(ctx, 'declaredOn', input.declaredOn, bound);
  if (outside !== null) return outside;
  const periodOpen = ctx.periods.assertOpen(input.date);
  if (!periodOpen.ok) return periodOpen;
  return {
    claimId: claim.id,
    amountMinor: input.amountMinor,
    date: input.date,
    declaredOn: input.declaredOn,
    fromClaimId: from.id,
    undoesMoveId: null,
    accountId: accounts[0] as string,
    preview: {
      claimId: claim.id,
      employeeId: claim.employee_id,
      claimMonth: claim.claim_month,
      kind: 'set_off',
      amountMinor: input.amountMinor,
      openMinor: to.openMinor,
      openAfterMinor: to.openMinor - input.amountMinor,
      from: { claimId: from.id, claimMonth: from.claim_month, owedMinor: owed.owedMinor, owedAfterMinor: owed.owedMinor - input.amountMinor, wagePartMinor: owed.wagePartMinor, setOffPartMinor: owed.setOffPartMinor },
      date: input.date,
      declaredOn: input.declaredOn,
    },
  };
}

/** The undo takes back the whole set-off, once. It stays possible after the setting was switched off again. */
function planUndo(ctx: WorkspaceContext, input: SetOffInput): SetOffPlan | Result {
  // Without `confirm` it is a look at what the undo would do, which asks nobody else.
  const mayNotCancel = input.confirm === true ? cancelRefused(ctx) : cancelRightMissing(ctx);
  if (mayNotCancel !== null) return mayNotCancel;
  const claim = readClaim(ctx, input.claimId);
  if (claim === undefined) return err('claim_unknown', { claimId: input.claimId ?? null });
  if (typeof input.undoMoveId !== 'string' || input.undoMoveId === '') return err('invalid_input', { field: 'undoMoveId', reason: 'name the set-off to take back (list_payroll_net_claims)' });
  const move = movesOf(ctx, claim.id).find((m) => m.id === input.undoMoveId && m.kind === 'set_off');
  if (move === undefined) return err('invalid_input', { field: 'undoMoveId', reason: 'not a set-off of this claim' });
  const undone = undoOf(ctx, move.id);
  if (undone !== undefined) return err('set_off_already_undone', { undoMoveId: move.id, undoneBy: undone.id });
  if (input.amountMinor !== move.amount_minor) return err('invalid_input', { field: 'amountMinor', setOffMinor: move.amount_minor, reason: 'an undo takes back the whole set-off' });
  if (typeof input.date !== 'string' || !isCalendarDay(input.date)) return err('invalid_input', { field: 'date', reason: 'the day the undo counts from, YYYY-MM-DD' });
  const outside = dayRefusal(ctx, 'date', input.date, move.move_date as string);
  if (outside !== null) return outside;
  const periodOpen = ctx.periods.assertOpen(input.date);
  if (!periodOpen.ok) return periodOpen;
  const openMinor = openOf(sumEvents(claimEvents(ctx, claim.id)));
  const sums = sumEvents(claimEvents(ctx, claim.id));
  return {
    claimId: claim.id,
    amountMinor: move.amount_minor,
    date: input.date,
    declaredOn: null,
    fromClaimId: null,
    undoesMoveId: move.id,
    accountId: move.account_id,
    preview: {
      claimId: claim.id,
      employeeId: claim.employee_id,
      claimMonth: claim.claim_month,
      kind: 'set_off_undo',
      undoMoveId: move.id,
      amountMinor: move.amount_minor,
      openMinor,
      openAfterMinor: openOf({ ...sums, received: sums.received - move.amount_minor }),
      from: { claimId: move.from_claim_id },
      date: input.date,
    },
  };
}

class SetOffAbort extends Error {
  constructor(readonly result: Result) {
    super('payroll_claim_settle set-off aborted');
  }
}

/** Preview, then (with `confirm:true`) record one set-off or its undo. The caller checked the rights, the seat and the key. */
export function settleBySetOff(ctx: WorkspaceContext, input: SetOffInput, scopedKey: string): Result {
  const evaluate = (): SetOffPlan | Result => {
    const plan = input.kind === 'set_off' ? planSetOff(ctx, input) : planUndo(ctx, input);
    if ('ok' in plan) return plan;
    if (input.expectOpenMinor !== undefined && input.expectOpenMinor !== plan.preview.openMinor) {
      return err('claim_open_changed', { claimId: plan.claimId, openMinor: plan.preview.openMinor, expectOpenMinor: input.expectOpenMinor });
    }
    return plan;
  };
  const first = evaluate();
  if ('ok' in first) return first;
  if (input.confirm !== true) return ok({ preview: first.preview });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim().slice(0, 500) : null;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_claim_settle', () => {
      // Read again inside the transaction: both amounts, both days and the period are what they are NOW.
      const plan = evaluate();
      if ('ok' in plan) throw new SetOffAbort(plan);
      const moveId = ctx.ids.next('pcm');
      const at = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_net_claim_moves
             (id, workspace_id, claim_id, kind, amount_minor, entry_id, payer_confirmed, reason, actor, idempotency_key, created_at,
              from_claim_id, undoes_move_id, move_date, declared_on, account_id)
           VALUES (?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          moveId, ctx.workspaceId, plan.claimId, input.kind, plan.amountMinor, reason, ctx.actor, input.idempotencyKey, at,
          plan.fromClaimId, plan.undoesMoveId, plan.date, plan.declaredOn, plan.accountId,
        );
      ctx.audit.record({ entityKind: 'payroll_net_claim_move', entityId: moveId, action: 'create', actor: ctx.actor, at });
      return ok({ moveId, ...plan.preview });
    });
  } catch (e) {
    if (e instanceof SetOffAbort) return e.result;
    throw e;
  }
}

/**
 * `set_off_basis_fell` (r9 critic LOW b (iii)): the money a claim set off was taken back later (its repayment reversed,
 * or the claim itself grew). The set-off stands; the warning names it and what changed.
 */
export function setOffBasisFell(ctx: WorkspaceContext, claimId: string): Record<string, unknown> | null {
  const given = setOffsGivenBy(ctx, claimId).filter((m) => moveStands(ctx, m));
  if (given.length === 0) return null;
  const sums = sumEvents(claimEvents(ctx, claimId));
  const basis = owedParts({ ...sums, given: 0 }).setOffPartMinor;
  if (basis >= sums.given) return null;
  const since = (given[0] as MoveRow).created_at;
  return {
    code: 'set_off_basis_fell',
    setOffPartMinor: basis,
    setOffMinor: sums.given,
    setOffMoveIds: given.map((m) => m.id),
    fallenMoveIds: movesOf(ctx, claimId).filter((m) => m.kind === 'paid_in' && !moveStands(ctx, m)).map((m) => m.id),
    lineIds: linesOf(ctx, claimId).filter((l) => l.created_at >= since && live(ctx, l.run_entry_id)).map((l) => l.id),
    hint: 'this claim no longer holds the money it set off: take the set-off back (set_off_undo), or ask the person for the open amount here',
  };
}

/** `claim_set_off_possible`: each pair of one person's claims where the first could pay the second. */
export function setOffPairs(ctx: WorkspaceContext, employeeIds: Iterable<string>): Record<string, unknown>[] {
  if (getSetting<string>(ctx, 'payroll.claim_set_off') !== 'same_person') return [];
  const out: Record<string, unknown>[] = [];
  for (const employeeId of new Set(employeeIds)) {
    const claims = claimsOfPerson(ctx, employeeId).map((c) => ({ id: c.claim.id, open: c.state.openMinor, part: setOffPartOf(sumEvents(claimEvents(ctx, c.claim.id))) }));
    for (const from of claims) {
      if (from.part <= 0) continue;
      for (const to of claims) if (to.open > 0) out.push({ code: 'claim_set_off_possible', employeeId, fromClaimId: from.id, claimId: to.id, amountMinor: Math.min(from.part, to.open) });
    }
  }
  return out;
}
