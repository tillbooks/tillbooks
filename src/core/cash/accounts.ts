/**
 * D243, cluster R (Kasse): the accounts the Kasse books on that the KMU seed may not carry (1045 Kreditkarten /
 * Debitkarten, a TWINT clearing account, 2030 Anzahlungen von Dritten, 1090 Geldtransfer). Each number is a
 * SETTING (D243 k13, k20, k21: practice, never statutory, ch-kr-1090), and the account is created on first use
 * ("beim Einschalten angelegt, Nummer änderbar"), editable afterwards like any account.
 *
 * `ensureCashAccount` answers the live account with that number when it exists and has the expected type, creates
 * it when the number is free, and refuses `account_type_mismatch` when the number is taken by an account of
 * another type (never silently booking a card receivable on an expense account). Run inside the caller's write
 * transaction; §H-TENANT on every query.
 */
import { accountLookingLike } from '../accounts/number.js';
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

export interface CashAccountRef {
  readonly id: string;
  readonly number: string;
  readonly name: string;
  readonly created: boolean;
}

export type CashAccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

/** Look up a live account by number without writing. */
export function findAccountByNumber(
  ctx: WorkspaceContext,
  number: string,
): { id: string; number: string; name: string; type: string; archived: number } | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, name, type, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string; number: string; name: string; type: string; archived: number } | undefined;
}

export function ensureCashAccount(
  ctx: WorkspaceContext,
  number: string,
  name: string,
  type: CashAccountType,
): CashAccountRef | Result {
  const n = number.trim();
  if (!/^\d{3,6}$/.test(n)) return err('invalid_input', { field: 'accountNumber', number });
  const row = findAccountByNumber(ctx, n);
  if (row !== undefined) {
    if (row.type !== type) return err('account_type_mismatch', { number: n, expected: type, actual: row.type });
    if (row.archived === 1) return err('needs_account', { number: n, reason: 'archived' });
    return { id: row.id, number: row.number, name: row.name, created: false };
  }
  // Never a twin of an account stored with a space earlier: the Kasse finds its accounts by the exact number.
  const twin = accountLookingLike(ctx, n);
  if (twin !== undefined) return err('duplicate_number', { number: n, looksLike: twin.number });
  const id = ctx.ids.next('acc');
  ctx.store.db
    .prepare(
      `INSERT INTO account (id, workspace_id, number, name, type, vat_code_default, cost_center_allowed)
       VALUES (?, ?, ?, ?, ?, NULL, 0)`,
    )
    .run(id, ctx.workspaceId, n, name, type);
  return { id, number: n, name, created: true };
}

/** True when an account resolution came back as a rejection. */
export function isAccountRejection(value: CashAccountRef | Result): value is Result {
  return 'ok' in value;
}
