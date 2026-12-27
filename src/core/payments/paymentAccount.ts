/**
 * The money account a new payment starts with: a fact of the book, offered and never assumed.
 *
 * `last_used`: the account of the last payment this person booked here, in this currency and direction, while it is still
 * a live account kept in that currency. A reversed payment does not count. `only`: the one bank account in the currency.
 * `main`: of several, the one the QR-bills name (`set_creditor_profile`), else the one most of the company's payments of
 * this kind stand on. A tie or no payment is null: an account in another currency is never a guess. Whether the Studio takes the offer is the person's `open_items.pay_account`.
 *
 * Reads only, §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { listMoneyAccounts } from '../cash/book/moneyAccounts.js';
import { baseCurrencyOf } from '../fx/rates.js';

export interface PaymentAccount {
  id: string;
  reason: 'last_used' | 'only' | 'main';
}

export function paymentAccountOf(ctx: WorkspaceContext, currency: string, direction: string): PaymentAccount | null {
  const base = baseCurrencyOf(ctx);
  const kept = listMoneyAccounts(ctx).filter((a) => (a.currency ?? base) === currency);
  const last = ctx.store.db
    .prepare(
      `SELECT bank_account_id AS id FROM payment
        WHERE workspace_id = ? AND created_by = ? AND currency = ? AND direction = ? AND status = 'posted'
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, ctx.actor, currency, direction) as { id: string } | undefined;
  if (last !== undefined && kept.some((a) => a.id === last.id)) return { id: last.id, reason: 'last_used' };
  const banks = kept.filter((a) => a.kind === 'bank');
  if (banks.length === 1) return { id: banks[0]!.id, reason: 'only' };
  const main = ctx.store.db
    .prepare(
      `SELECT b.ledger_account_id AS id FROM bank_account b JOIN workspace w ON w.id = b.workspace_id
        WHERE b.workspace_id = ? AND b.archived = 0 AND b.iban IS NOT NULL
          AND REPLACE(UPPER(b.iban), ' ', '') = REPLACE(UPPER(w.creditor_iban), ' ', '')`,
    )
    .get(ctx.workspaceId) as { id: string } | undefined;
  if (main !== undefined && banks.some((a) => a.id === main.id)) return { id: main.id, reason: 'main' };
  const used = (
    ctx.store.db
      .prepare(
        `SELECT bank_account_id AS id, COUNT(*) AS n FROM payment
          WHERE workspace_id = ? AND currency = ? AND direction = ? AND status = 'posted'
          GROUP BY bank_account_id ORDER BY n DESC, id`,
      )
      .all(ctx.workspaceId, currency, direction) as { id: string; n: number }[]
  ).filter((u) => banks.some((a) => a.id === u.id));
  return used.length > 0 && used[0]!.n !== used[1]?.n ? { id: used[0]!.id, reason: 'main' } : null;
}
