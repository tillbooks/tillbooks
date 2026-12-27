/**
 * Lohn L4 (R-L89): THE ACCOUNT A CLAIM AND AN ADVANCE STAND ON. `payroll.advance_account` says where a NEW claim or
 * advance is booked. What reduces or raises an old one follows the account it was booked on, whatever the setting says
 * since: else 1140 keeps the claim for ever and the new account holds a credit nobody can explain (D306 point 2: the
 * subledger follows the ledger).
 *
 * Every claim line and move L4 writes names its account (`account_id`). A row from before has none: its entry held one
 * advance account only, so the account is read from there.
 *
 * A claim can stand on more than one account (a month carried by two runs with the setting changed between). Then each
 * account is brought to zero by itself, in the order the claim reached them.
 *
 * It can also stand on both sides (R-L95): a run took it on 1140, its month was reversed and carried again on 1141. The
 * claim is settled, and the two accounts are apart by the same amount. Nothing is posted for it: `claimApart` names the
 * accounts and the transfer, a person books that as an entry of their own with the claim's RF reference as its `ref`, and
 * such an entry then counts here as what it is (it moves the claim from one account to the other, until it is reversed).
 *
 * Read only. §H-TENANT: every statement is scoped by `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import { everySettingValue } from '../settings/settings.js';
import { linesOf, live, moveStands, movesOf, setOffsGivenBy } from './claimState.js';
import type { MoveRow } from './claimState.js';

/** A part of an amount and the account it is booked on. */
export interface AccountShare {
  accountId: string;
  amountMinor: number;
}

export function accountNumberOf(ctx: WorkspaceContext, accountId: string): string {
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string } | undefined;
  return row?.number ?? accountId;
}

/**
 * The accounts an entry moves on one side, for a row that names none. An entry can move several, so only the ones that
 * ever were `payroll.advance_account` count; an entry that names none of them answers its whole side.
 */
function sidesOf(ctx: WorkspaceContext): (entryId: string, side: 'debit_minor' | 'credit_minor') => string[] {
  let ever: Set<string> | undefined;
  return (entryId, side) => {
    if (ever === undefined) {
      const byNumber = ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?');
      ever = new Set(everySettingValue(ctx, 'payroll.advance_account').flatMap((n) => (byNumber.all(ctx.workspaceId, String(n)) as { id: string }[]).map((r) => r.id)));
    }
    const rows = ctx.store.db
      .prepare(
        `SELECT DISTINCT l.account_id AS id FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND l.entry_id = ? AND l.${side} > 0 ORDER BY l.account_id`,
      )
      .all(ctx.workspaceId, entryId) as { id: string }[];
    const known = rows.filter((r) => ever!.has(r.id));
    return (known.length > 0 ? known : rows).map((r) => r.id);
  };
}

interface Booked {
  accountIds: string[];
  /** What the row adds to the claim's balance on the account: a debit above zero. */
  deltaMinor: number;
  writeOff: boolean;
}

/** Every standing row of a claim with its account, lines first. */
function bookedRows(ctx: WorkspaceContext, claimId: string): Booked[] {
  const sides = sidesOf(ctx);
  const lineAccount = ctx.store.db.prepare('SELECT l.account_id AS id FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.id = ?');
  const accountsOfMove = (m: MoveRow): string[] => {
    if (m.account_id !== null) return [m.account_id];
    if (m.kind === 'provider_carried' && m.journal_line_id !== null) {
      const line = lineAccount.get(ctx.workspaceId, m.journal_line_id) as { id: string } | undefined;
      if (line !== undefined) return [line.id];
    }
    return m.entry_id === null ? [] : sides(m.entry_id, m.kind === 'refunded' ? 'debit_minor' : 'credit_minor');
  };
  const out: Booked[] = linesOf(ctx, claimId)
    .filter((l) => live(ctx, l.run_entry_id))
    .map((l) => ({ accountIds: l.account_id !== null ? [l.account_id] : sides(l.run_entry_id, 'debit_minor'), deltaMinor: -l.net_minor, writeOff: false }));
  for (const m of movesOf(ctx, claimId)) {
    if (m.kind === 'set_off_undo' || !moveStands(ctx, m)) continue;
    out.push({ accountIds: accountsOfMove(m), deltaMinor: m.kind === 'refunded' ? m.amount_minor : -m.amount_minor, writeOff: m.kind === 'written_off' });
  }
  // What this claim gave another one: the set-off posted nothing, and both claims stand on its account.
  for (const m of setOffsGivenBy(ctx, claimId)) if (moveStands(ctx, m)) out.push({ accountIds: accountsOfMove(m), deltaMinor: m.amount_minor, writeOff: false });
  // The accounts the claim was ever booked on, also by a run or a move that no longer stands: a transfer outlives them.
  const ever = new Set([
    ...linesOf(ctx, claimId).flatMap((l) => (l.account_id !== null ? [l.account_id] : sides(l.run_entry_id, 'debit_minor'))),
    ...[...movesOf(ctx, claimId), ...setOffsGivenBy(ctx, claimId)].flatMap(accountsOfMove),
  ]);
  out.push(...transfersOf(ctx, claimId, ever));
  return out;
}

/** The entries of a person that move the claim between its accounts: its RF reference, and no other account in them. */
function transfersOf(ctx: WorkspaceContext, claimId: string, accounts: ReadonlySet<string>): Booked[] {
  if (accounts.size < 2) return [];
  const lines = ctx.store.db
    .prepare(
      `SELECT l.entry_id, l.account_id, l.debit_minor - l.credit_minor AS n
         FROM payroll_net_claims c
         JOIN journal_entry e ON e.workspace_id = c.workspace_id AND e.ref = c.rf_reference
              AND e.status = 'posted' AND e.source = 'manual' AND e.reverses_entry_id IS NULL
         JOIN journal_line l ON l.entry_id = e.id
        WHERE c.workspace_id = ? AND c.id = ? ORDER BY e.created_at, e.id, l.id`,
    )
    .all(ctx.workspaceId, claimId) as { entry_id: string; account_id: string; n: number }[];
  const other = new Set(lines.filter((l) => !accounts.has(l.account_id)).map((l) => l.entry_id));
  return lines.filter((l) => !other.has(l.entry_id) && live(ctx, l.entry_id)).map((l) => ({ accountIds: [l.account_id], deltaMinor: l.n, writeOff: false }));
}

/** What a claim holds on accounts that stand against each other, and the transfer that evens the first two out. */
export interface ClaimApart {
  accounts: { accountNumber: string; balanceMinor: number }[];
  transfer: { debitAccountNumber: string; creditAccountNumber: string; amountMinor: number };
}

/** Null unless the claim is above zero on one account and below zero on another (R-L95). */
export function claimApart(ctx: WorkspaceContext, claimId: string): ClaimApart | null {
  const sums = new Map<string, number>();
  for (const b of bookedRows(ctx, claimId)) if (b.accountIds[0] !== undefined) sums.set(b.accountIds[0], (sums.get(b.accountIds[0]) ?? 0) + b.deltaMinor);
  const accounts = [...sums]
    .filter(([, n]) => n !== 0)
    .map(([id, balanceMinor]) => ({ accountNumber: accountNumberOf(ctx, id), balanceMinor }))
    .sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
  const over = accounts.find((a) => a.balanceMinor > 0);
  const under = accounts.find((a) => a.balanceMinor < 0);
  if (over === undefined || under === undefined) return null;
  return { accounts, transfer: { debitAccountNumber: under.accountNumber, creditAccountNumber: over.accountNumber, amountMinor: Math.min(over.balanceMinor, -under.balanceMinor) } };
}

/** The accounts the standing lines and the person's standing money of the claims sit on (a write-off is neither). */
export function accountsOfClaims(ctx: WorkspaceContext, claimIds: readonly string[]): string[] {
  return [...new Set(claimIds.flatMap((id) => bookedRows(ctx, id).filter((b) => !b.writeOff).flatMap((b) => b.accountIds)))];
}

/**
 * Where a claim is still open (`open`) or where the person is owed money (`owed`), with the amount on each account. The
 * amounts add up to at least the open or the owed amount of `claimState`: what is owed never counts a write-off (R-L20).
 */
export function claimBalances(ctx: WorkspaceContext, claimId: string, side: 'open' | 'owed'): AccountShare[] {
  const sums = new Map<string, number>();
  for (const b of bookedRows(ctx, claimId)) {
    const accountId = b.accountIds[0];
    if (accountId === undefined || (side === 'owed' && b.writeOff)) continue;
    sums.set(accountId, (sums.get(accountId) ?? 0) + b.deltaMinor);
  }
  const sign = side === 'open' ? 1 : -1;
  return [...sums].map(([accountId, n]) => ({ accountId, amountMinor: n * sign })).filter((s) => s.amountMinor > 0);
}

/** `amountMinor` of what is open or owed on a claim, split over the accounts it stands on. */
export function claimShares(ctx: WorkspaceContext, claimId: string, side: 'open' | 'owed', amountMinor: number): AccountShare[] {
  const out: AccountShare[] = [];
  let left = amountMinor;
  for (const b of claimBalances(ctx, claimId, side)) {
    const take = Math.min(left, b.amountMinor);
    if (take > 0) out.push({ accountId: b.accountId, amountMinor: take });
    left -= take;
  }
  if (left !== 0) throw new Error(`claim ${claimId}: ${left} of ${amountMinor} (${side}) stand on no account`);
  return out;
}

/** The parts of several amounts added up per account, by account number. */
export function byAccount(ctx: WorkspaceContext, parts: readonly AccountShare[]): (AccountShare & { accountNumber: string })[] {
  const sums = new Map<string, number>();
  for (const p of parts) sums.set(p.accountId, (sums.get(p.accountId) ?? 0) + p.amountMinor);
  return [...sums].map(([accountId, amountMinor]) => ({ accountId, amountMinor, accountNumber: accountNumberOf(ctx, accountId) })).sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
}
