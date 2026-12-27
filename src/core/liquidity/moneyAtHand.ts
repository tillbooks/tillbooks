/**
 * THE MONEY AT HAND, one function (D186: from the ledger; walk 10, Geld 10). The Übersicht's «Reichweite», «Frei
 * verfügbar» and «Tiefpunkt» all start here, and so does every other figure that means "the money the company
 * has today" (`liquidity_forecast` under `scope: 'money_at_hand'`, the Insights liquidity chart).
 *
 * It is the booked balance as of a day of the DISTINCT ledger accounts behind the A19 Bankkonten (archived ones
 * included: money left on one is still in the books; two Bankkonten on one ledger account count once), each at
 * its BASE value (`base_debit - base_credit`). A foreign-currency account therefore counts at the value the
 * ledger holds, never at a rate looked up here, and is named with its own-currency balance beside it.
 *
 * `liquidity.money_at_hand` = `base_currency` leaves the foreign-currency accounts out of every one of these
 * figures alike; they are then named in `leftOut`. The Kassen are not in it (D186 reads the bank accounts); the
 * tile «Flüssige Mittel» adds them (`dashboard.cash_scope`). Pure read, §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ledgerBalanceInAccountCurrency } from '../banking/bankInbox.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';

export const MONEY_AT_HAND_KEY = 'liquidity.money_at_hand';

/** §H-ENUM: which bank accounts count. */
export const MONEY_AT_HAND_RULES = ['all_accounts', 'base_currency'] as const;
export type MoneyAtHandRule = (typeof MONEY_AT_HAND_RULES)[number];

export interface MoneyAtHandAccount {
  ledgerAccountId: string;
  ledgerAccountNumber: string;
  /** The Bankkonten booking to this ledger account. */
  bankAccountIds: string[];
  names: string[];
  currency: string;
  /** Another currency than the books': `bookMinor` is its book value. */
  foreign: boolean;
  /** The base value the ledger holds. */
  bookMinor: number;
  /** The balance in the account's own currency. */
  ownCurrencyMinor: number;
}

export interface MoneyAtHand {
  basis: 'books';
  asOf: string;
  /** The base currency `totalMinor` and every `bookMinor` are in. */
  currency: string;
  accountsRule: MoneyAtHandRule;
  totalMinor: number;
  accounts: MoneyAtHandAccount[];
  /** The accounts the rule leaves out, with what they hold. */
  leftOut: MoneyAtHandAccount[];
}

export function moneyAtHandRule(ctx: WorkspaceContext): MoneyAtHandRule {
  return getSetting<string>(ctx, MONEY_AT_HAND_KEY) === 'base_currency' ? 'base_currency' : 'all_accounts';
}

export function moneyAtHand(ctx: WorkspaceContext, asOf: string): MoneyAtHand {
  const base = baseCurrencyOf(ctx);
  const accountsRule = moneyAtHandRule(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id AS id, b.name AS name, b.currency AS currency, a.id AS ledger, a.number AS number
         FROM bank_account b JOIN account a ON a.workspace_id = b.workspace_id AND a.id = b.ledger_account_id
        WHERE b.workspace_id = ? ORDER BY a.number, b.name, b.id`,
    )
    .all(ctx.workspaceId) as { id: string; name: string; currency: string; ledger: string; number: string }[];
  const byLedger = new Map<string, MoneyAtHandAccount>();
  for (const r of rows) {
    const hit = byLedger.get(r.ledger);
    if (hit === undefined) {
      byLedger.set(r.ledger, {
        ledgerAccountId: r.ledger,
        ledgerAccountNumber: r.number,
        bankAccountIds: [r.id],
        names: [r.name],
        currency: r.currency,
        foreign: r.currency !== base,
        bookMinor: 0,
        ownCurrencyMinor: 0,
      });
      continue;
    }
    hit.bankAccountIds.push(r.id);
    hit.names.push(r.name);
    // A ledger account a base-currency Bankkonto books to is a base-currency account.
    if (r.currency === base) {
      hit.currency = base;
      hit.foreign = false;
    }
  }
  const balance = ctx.store.db.prepare(
    `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS book
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' AND e.date <= ?`,
  );
  const accounts: MoneyAtHandAccount[] = [];
  const leftOut: MoneyAtHandAccount[] = [];
  for (const a of byLedger.values()) {
    const b = balance.get(ctx.workspaceId, a.ledgerAccountId, asOf) as { book: number };
    a.bookMinor = b.book;
    a.ownCurrencyMinor = a.foreign ? ledgerBalanceInAccountCurrency(ctx, { ledger_account_id: a.ledgerAccountId, currency: a.currency }, asOf) : b.book;
    (a.foreign && accountsRule === 'base_currency' ? leftOut : accounts).push(a);
  }
  return { basis: 'books', asOf, currency: base, accountsRule, totalMinor: accounts.reduce((n, a) => n + a.bookMinor, 0), accounts, leftOut };
}
