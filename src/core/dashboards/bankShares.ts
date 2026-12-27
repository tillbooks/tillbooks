/**
 * The Bankkonten with a bank and a booked figure each, when SEVERAL of them stand on ONE ledger account (a savings
 * pocket booked on 1020). The books know only the ledger account, so its balance counts ONCE over the accounts that
 * share it (fig-cash-twice, 23.12.2026: 28'000.00 stood where 14'000.00 were on the books, and a gap of 14'000.00 on
 * every row):
 *
 *  - Every one has a statement: the bank is their sum. Each row's booked part is its bank figure less its open lines,
 *    and the first row (by name) carries what the ledger account holds beyond that, so the one difference of the
 *    ledger account stands once. Statements of different days cannot be held against one ledger balance: then no
 *    difference is stated.
 *  - One of them has none: how the ledger balance divides between them nobody knows (a rest computed from the
 *    statements that exist was wrong with an open line and with a later booking, critic of 23.12.2026). So nothing is
 *    divided: the first row carries the books of today for all of them, no row states a bank figure, and each of the
 *    others names the row it stands in (`countedIn`). The Studio shows them as one row with every name.
 *
 * An account alone on its ledger account is A39's own balance line, unchanged.
 */
import type { WorkspaceContext } from '../context.js';
import { accountBalance, ledgerBalanceInAccountCurrency } from '../banking/bankInbox.js';
import type { BankAccountBalance } from '../banking/bankInbox.js';

export interface BankShareRow {
  id: string;
  name: string;
  iban: string;
  currency: string;
  ledger_account_id: string;
  opening_entry_id: string | null;
  archived: number;
}

export interface BankShare {
  balance: BankAccountBalance;
  judged: boolean;
  /** The closing booked balance of the latest statement, or null. */
  bankMinor: number | null;
  /** This account's part of the ledger account; over the accounts that share it the parts are its balance. */
  bookedMinor: number;
  differenceMinor: number | null;
  /** The bank lines still open up to the statement day; a row that carries others counts theirs too. */
  openCount: number;
  openMinor: number;
  /** Why there is no bank figure; `partly_no_balance` when only some of the accounts that share the books have one. */
  reason: BankAccountBalance['reason'] | 'partly_no_balance';
  /** The row (index) that carries this account's books with its own, or null. */
  countedIn: number | null;
}

/** One share per row, in the rows' order. `day` judges up to a month end; `today` dates the books without a statement. */
export function bankShares(ctx: WorkspaceContext, rows: readonly BankShareRow[], today: string, day?: string): BankShare[] {
  const shares = rows.map((row): BankShare => {
    const balance = accountBalance(ctx, row, day);
    const judged = balance.judgeable && balance.bankBalanceMinor !== null && balance.ledgerBalanceMinor !== null;
    return {
      balance,
      judged,
      bankMinor: judged ? balance.bankBalanceMinor : null,
      bookedMinor: judged ? (balance.ledgerBalanceMinor as number) : ledgerBalanceInAccountCurrency(ctx, row, today),
      differenceMinor: judged ? balance.differenceMinor : null,
      openCount: judged ? balance.openCount : 0,
      openMinor: judged ? balance.openSumMinor : 0,
      reason: balance.reason,
      countedIn: null,
    };
  });
  const groups = new Map<string, number[]>();
  rows.forEach((row, i) => {
    const key = `${row.ledger_account_id}|${row.currency}`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  });
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const of = members.map((i) => shares[i] as BankShare);
    const judged = of.filter((s) => s.judged);
    if (judged.length < of.length) {
      const carrier = members[0] as number;
      const books = ledgerBalanceInAccountCurrency(ctx, rows[carrier] as BankShareRow, today);
      const reasons = new Set(of.map((s) => s.reason));
      const openCount = of.reduce((n, s) => n + s.openCount, 0);
      const openMinor = of.reduce((n, s) => n + s.openMinor, 0);
      of.forEach((s, k) => {
        s.judged = false;
        s.bankMinor = null;
        s.differenceMinor = null;
        s.bookedMinor = k === 0 ? books : 0;
        s.openCount = k === 0 ? openCount : 0;
        s.openMinor = k === 0 ? openMinor : 0;
        s.countedIn = k === 0 ? null : carrier;
        if (reasons.size > 1) s.reason = 'partly_no_balance';
      });
      continue;
    }
    const latest = judged.reduce((a, b) => ((b.balance.statementDate ?? '') > (a.balance.statementDate ?? '') ? b : a));
    const books = latest.bookedMinor;
    const sameDay = judged.every((s) => s.balance.statementDate === latest.balance.statementDate);
    for (const s of judged) {
      s.bookedMinor = (s.bankMinor as number) - s.balance.openSumMinor;
      s.differenceMinor = sameDay ? 0 : null;
    }
    const [first, ...others] = judged as [BankShare, ...BankShare[]];
    first.bookedMinor = books - others.reduce((n, s) => n + s.bookedMinor, 0);
    if (sameDay) first.differenceMinor = (first.bankMinor as number) - first.bookedMinor - first.balance.openSumMinor;
  }
  return shares;
}
