/** The balance of an account in the book currency, as the validations read it. §H-TENANT on every query. */

import type { WorkspaceContext } from '../context.js';

/** Net debit minus credit of one account NUMBER over posted entries dated up to and including `asOf`. */
export function accountNetAsOf(ctx: WorkspaceContext, number: string, asOf: string): number | null {
  const acc = ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string } | undefined;
  if (acc === undefined) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor) - SUM(l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, acc.id, asOf) as { net: number };
  return row.net;
}

/** The same for an account id. */
export function ledgerNetOfAccountId(ctx: WorkspaceContext, accountId: string, asOf: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor) - SUM(l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, accountId, asOf) as { net: number };
  return row.net;
}
