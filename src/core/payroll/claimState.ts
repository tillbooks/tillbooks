/**
 * Lohn US-Q02.9 and US-Q02.13 (D282, slices L1c and L4): what one net-pay claim is worth, read from the ledger.
 *
 * THE STATE (R-L20), over what stands now: claimed = the lines; the person's money = paid_in + offset_by_run +
 * provider_carried - refunded + the set-offs received - the set-offs given; owed = max(0, money - claimed); open =
 * max(0, claimed - money - written off); excess write-off = max(0, written off - max(0, claimed - money)). A write-off
 * absorbs only what the person's money left of the claim: it can close a claim, never make the business owe anything.
 *
 * ONE READING (L4, R-L68): a claim is a list of dated events (`claimEvents`): each line and settlement on the day of its
 * entry, taken back on the day of its reversal and back again on the day that one is reversed; a set-off on its own
 * day, taken back on the day of its undo. The state now is the sum of all of them, which is "stands" as `isLiveNow`
 * reads it. The day an amount last arose is read off the same list, so the two can never disagree.
 *
 * §H-TENANT: every statement is scoped by `ctx.workspaceId`. Read only: the writers are `netClaims.ts`, `payout.ts` and
 * `claimSetOff.ts`.
 */

import type { WorkspaceContext } from '../context.js';
import { isLiveNow, reversalChainOf } from '../ledger/reversalChain.js';

export type NetClaimKind = 'carry_forward' | 'exit_claim';
export type ClaimMoveKind = 'paid_in' | 'written_off' | 'offset_by_run' | 'provider_carried' | 'refunded' | 'set_off' | 'set_off_undo';

export interface ClaimRow {
  id: string;
  employee_id: string;
  claim_month: string;
  rf_reference: string;
  created_at: string;
}

export interface LineRow {
  id: string;
  claim_id: string;
  employee_id: string;
  line_kind: string;
  run_id: string | null;
  claim_run_id: string | null;
  run_entry_id: string;
  net_minor: number;
  created_at: string;
  /** The account the line is booked on; NULL on a row from before L4 (`claimAccounts.ts`). */
  account_id: string | null;
}

export interface MoveRow {
  id: string;
  claim_id: string;
  kind: ClaimMoveKind;
  amount_minor: number;
  /** NULL exactly for a set-off and its undo: they post nothing. */
  entry_id: string | null;
  run_id: string | null;
  wage_journal_post_id: string | null;
  journal_line_id: string | null;
  bank_txn_id: string | null;
  payer_confirmed: number;
  reason: string | null;
  actor: string;
  created_at: string;
  from_claim_id: string | null;
  undoes_move_id: string | null;
  move_date: string | null;
  declared_on: string | null;
  /** The account the move is booked on (a set-off: the one both claims stand on); NULL on a row from before L4. */
  account_id: string | null;
}

/** Whether an entry stands now (`isLiveNow`: a reversed reversal revives, r6 critic M5). */
export function live(ctx: WorkspaceContext, entryId: string): boolean {
  return isLiveNow(ctx, entryId);
}

export function readClaim(ctx: WorkspaceContext, claimId: unknown): ClaimRow | undefined {
  if (typeof claimId !== 'string' || claimId === '') return undefined;
  return ctx.store.db.prepare('SELECT * FROM payroll_net_claims WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, claimId) as ClaimRow | undefined;
}

export function linesOf(ctx: WorkspaceContext, claimId: string): LineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM payroll_net_claim_lines WHERE workspace_id = ? AND claim_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, claimId) as LineRow[];
}

export function movesOf(ctx: WorkspaceContext, claimId: string): MoveRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM payroll_net_claim_moves WHERE workspace_id = ? AND claim_id = ? ORDER BY created_at, id')
    .all(ctx.workspaceId, claimId) as MoveRow[];
}

/** The set-offs that used what this claim owed the person (they are rows of the other claim). */
export function setOffsGivenBy(ctx: WorkspaceContext, claimId: string): MoveRow[] {
  return ctx.store.db
    .prepare("SELECT * FROM payroll_net_claim_moves WHERE workspace_id = ? AND from_claim_id = ? AND kind = 'set_off' ORDER BY created_at, id")
    .all(ctx.workspaceId, claimId) as MoveRow[];
}

/** The undo of a set-off, or undefined while it stands. */
export function undoOf(ctx: WorkspaceContext, setOffMoveId: string): MoveRow | undefined {
  return ctx.store.db
    .prepare("SELECT * FROM payroll_net_claim_moves WHERE workspace_id = ? AND undoes_move_id = ? AND kind = 'set_off_undo'")
    .get(ctx.workspaceId, setOffMoveId) as MoveRow | undefined;
}

/** Whether a settlement counts now: its entry stands, or it is a set-off nobody undid. An undo is never money. */
export function moveStands(ctx: WorkspaceContext, m: MoveRow): boolean {
  if (m.kind === 'set_off') return undoOf(ctx, m.id) === undefined;
  if (m.kind === 'set_off_undo') return true;
  return m.entry_id !== null && live(ctx, m.entry_id);
}

/** The derived numbers of one claim, read from the ledger's reversal state now (R-L20). */
export interface ClaimState {
  claimedMinor: number;
  /** The person's money: paid_in + offset_by_run + provider_carried - refunded, and from L4 the set-offs. */
  moneyMinor: number;
  writtenOffMinor: number;
  owedMinor: number;
  openMinor: number;
  excessWriteoffMinor: number;
}

/**
 * The state of a claim from its three standing sums (R-L20, the r7 critic's M1 fix). Pure. A write-off absorbs only
 * what the person's money left of the claim; whatever of it stands beyond that is excess, never owed.
 */
export function claimFigures(claimedMinor: number, moneyMinor: number, writtenOffMinor: number): ClaimState {
  const rest = claimedMinor - moneyMinor;
  return {
    claimedMinor,
    moneyMinor,
    writtenOffMinor,
    owedMinor: Math.max(0, -rest),
    openMinor: Math.max(0, rest - writtenOffMinor),
    excessWriteoffMinor: Math.max(0, writtenOffMinor - Math.max(0, rest)),
  };
}

/** The sums a claim is made of. `paid` is money the person paid, `withheld` is wage a run or the provider kept. */
export interface ClaimSums {
  claimed: number;
  paid: number;
  withheld: number;
  refunded: number;
  writtenOff: number;
  received: number;
  given: number;
}

const NO_SUMS: ClaimSums = { claimed: 0, paid: 0, withheld: 0, refunded: 0, writtenOff: 0, received: 0, given: 0 };
const SUM_OF_KIND: Readonly<Partial<Record<ClaimMoveKind, keyof ClaimSums>>> = {
  paid_in: 'paid',
  offset_by_run: 'withheld',
  provider_carried: 'withheld',
  refunded: 'refunded',
  written_off: 'writtenOff',
};

export interface ClaimEvent {
  date: string;
  sum: keyof ClaimSums;
  deltaMinor: number;
}

/** Everything that ever moved a claim, dated (module header). */
export function claimEvents(ctx: WorkspaceContext, claimId: string): ClaimEvent[] {
  const out: ClaimEvent[] = [];
  const booked = (entryId: string, sum: keyof ClaimSums, amount: number): void => {
    for (const m of reversalChainOf(ctx, entryId)) out.push({ date: m.date, sum, deltaMinor: m.depth % 2 === 0 ? amount : -amount });
  };
  const setOff = (m: MoveRow, sum: 'received' | 'given'): void => {
    out.push({ date: m.move_date as string, sum, deltaMinor: m.amount_minor });
    const undo = undoOf(ctx, m.id);
    if (undo !== undefined) out.push({ date: undo.move_date as string, sum, deltaMinor: -m.amount_minor });
  };
  for (const l of linesOf(ctx, claimId)) booked(l.run_entry_id, 'claimed', -l.net_minor);
  for (const m of movesOf(ctx, claimId)) {
    const sum = SUM_OF_KIND[m.kind];
    if (sum !== undefined && m.entry_id !== null) booked(m.entry_id, sum, m.amount_minor);
    else if (m.kind === 'set_off') setOff(m, 'received');
  }
  for (const m of setOffsGivenBy(ctx, claimId)) setOff(m, 'given');
  return out;
}

export function sumEvents(events: readonly ClaimEvent[]): ClaimSums {
  const sums = { ...NO_SUMS };
  for (const e of events) sums[e.sum] += e.deltaMinor;
  return sums;
}

export function stateOfSums(s: ClaimSums): ClaimState {
  return claimFigures(s.claimed, s.paid + s.withheld - s.refunded + s.received - s.given, s.writtenOff);
}

/**
 * What is owed to the person, split (R-L32): the WAGE PART is wage that was withheld and is owed back, so it is paid
 * out and never set off; the SET-OFF PART is money the person paid. A refund pays the wage part first.
 */
export function owedParts(s: ClaimSums): { owedMinor: number; wagePartMinor: number; setOffPartMinor: number } {
  const owedMinor = stateOfSums(s).owedMinor;
  const wagePartMinor = Math.min(owedMinor, Math.max(0, s.withheld - s.refunded));
  return { owedMinor, wagePartMinor, setOffPartMinor: owedMinor - wagePartMinor };
}

/**
 * The first day of the last unbroken stretch in which `figure` was at least `amount` (R-L68, paper critic r13 N4): the
 * day it LAST rose to it. Read at the end of each day. Null when it is not there now.
 */
export function lastRoseTo(events: readonly ClaimEvent[], figure: (s: ClaimSums) => number, amount: number): string | null {
  const days = [...new Set(events.map((e) => e.date))].sort();
  const sums = { ...NO_SUMS };
  let since: string | null = null;
  for (const day of days) {
    for (const e of events) if (e.date === day) sums[e.sum] += e.deltaMinor;
    if (figure(sums) < amount) since = null;
    else since ??= day;
  }
  return since;
}

/** The state of one claim now, and the standing write-off entries (named by `claim_writeoff_excess`). */
export function claimStateWithWriteoffs(ctx: WorkspaceContext, claimId: string): ClaimState & { writeoffEntryIds: string[] } {
  const writeoffEntryIds = movesOf(ctx, claimId)
    .filter((m) => m.kind === 'written_off' && moveStands(ctx, m))
    .map((m) => m.entry_id as string);
  return { ...stateOfSums(sumEvents(claimEvents(ctx, claimId))), writeoffEntryIds };
}

export function claimState(ctx: WorkspaceContext, claimId: string): ClaimState {
  return stateOfSums(sumEvents(claimEvents(ctx, claimId)));
}

/** A person's claims with their state, oldest first. */
export function claimsOfPerson(ctx: WorkspaceContext, employeeId: string): { claim: ClaimRow; state: ClaimState }[] {
  const rows = ctx.store.db
    .prepare('SELECT * FROM payroll_net_claims WHERE workspace_id = ? AND employee_id = ? ORDER BY claim_month, id')
    .all(ctx.workspaceId, employeeId) as ClaimRow[];
  return rows.map((claim) => ({ claim, state: claimState(ctx, claim.id) }));
}
