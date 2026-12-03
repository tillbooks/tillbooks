/**
 * D243 R01 ka-use-pay-account: the money accounts a payment may land on, ONE answer for the payment resolver
 * (A14 `resolveBankAccount`), the Studio's Konto picker (`list_money_accounts`) and the liquidity tile.
 *
 * Under `payments.money_accounts=registered` (default) a money account is the ledger account of a live A19
 * Bankkonto or of a live Kasse (`moneyLedgerAccountIds`, the implicit Kasse on 1000 included). The IMPLICIT BANK
 * is the twin of the implicit Kasse: while the workspace has registered no live Bankkonto, the chart's live asset
 * account 1020 is the bank, so a book that never opened the Bankkonten screen can still record a payment. Once
 * one Bankkonto is registered, the registered set is the whole answer. `any_asset` is the rule before D243 (any
 * asset account outside A14's reserved set), kept as a setting (D172). §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../../context.js';
import { getSetting } from '../../settings/settings.js';
import { listRegisters } from '../registers.js';

/** The chart's bank account that stands in while no A19 Bankkonto is registered (KMU seed 1020 Bankguthaben). */
export const IMPLICIT_BANK_ACCOUNT_NUMBER = '1020';

export interface MoneyAccount {
  /** The ledger account id (the `bankAccountId` A14 takes). */
  readonly id: string;
  readonly number: string;
  readonly name: string;
  readonly kind: 'cash' | 'bank';
  /** The Kasse's register id (or `default`), or the A19 Bankkonto id; null for the implicit bank. */
  readonly ref: string | null;
  readonly implicit: boolean;
  readonly currency: string | null;
}

export type MoneyAccountsRule = 'registered' | 'any_asset';

export function moneyAccountsRule(ctx: WorkspaceContext): MoneyAccountsRule {
  return getSetting<string>(ctx, 'payments.money_accounts') === 'any_asset' ? 'any_asset' : 'registered';
}

/** The money accounts under the registered rule, Kassen first, then the Bankkonten, each ordered by number. */
export function listMoneyAccounts(ctx: WorkspaceContext): MoneyAccount[] {
  const out: MoneyAccount[] = [];
  const seen = new Set<string>();
  for (const r of listRegisters(ctx)) {
    if (seen.has(r.ledgerAccountId)) continue;
    seen.add(r.ledgerAccountId);
    out.push({ id: r.ledgerAccountId, number: r.ledgerAccountNumber, name: r.ledgerAccountName, kind: 'cash', ref: r.id, implicit: r.implicit, currency: r.currency });
  }
  const banks = ctx.store.db
    .prepare(
      `SELECT b.id AS ref, b.currency, a.id, a.number, a.name
         FROM bank_account b JOIN account a ON a.id = b.ledger_account_id AND a.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? AND b.archived = 0 AND a.archived = 0
        ORDER BY a.number, b.id`,
    )
    .all(ctx.workspaceId) as { ref: string; currency: string; id: string; number: string; name: string }[];
  const anyBank = ctx.store.db
    .prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? AND archived = 0 LIMIT 1')
    .get(ctx.workspaceId);
  for (const b of banks) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    out.push({ id: b.id, number: b.number, name: b.name, kind: 'bank', ref: b.ref, implicit: false, currency: b.currency });
  }
  if (anyBank === undefined) {
    const implicit = ctx.store.db
      .prepare("SELECT id, number, name FROM account WHERE workspace_id = ? AND number = ? AND type = 'asset' AND archived = 0")
      .get(ctx.workspaceId, IMPLICIT_BANK_ACCOUNT_NUMBER) as { id: string; number: string; name: string } | undefined;
    if (implicit !== undefined && !seen.has(implicit.id)) {
      out.push({ id: implicit.id, number: implicit.number, name: implicit.name, kind: 'bank', ref: null, implicit: true, currency: null });
    }
  }
  return out;
}

/** True when the ledger account is a money account under the registered rule. */
export function isMoneyAccount(ctx: WorkspaceContext, ledgerAccountId: string): boolean {
  return listMoneyAccounts(ctx).some((a) => a.id === ledgerAccountId);
}
