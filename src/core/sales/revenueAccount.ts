/** The account a sales line books its net on: the one answer the issue, the draft's stamp and the year-end read. */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

/** D232 S3a, US-A11.15: the account a line without an item books (3200 by default, was a constant). */
export const DEFAULT_REVENUE_ACCOUNT_KEY = 'invoices.default_revenue_account';
export function defaultRevenueAccount(ctx: WorkspaceContext): string {
  return getSetting<string>(ctx, DEFAULT_REVENUE_ACCOUNT_KEY);
}

export function accountByNumber(ctx: WorkspaceContext, number: string): string | undefined {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string } | undefined;
  return row?.id;
}

/** The revenue account for a position: the item's own account, else the default merchandise account.
 *  Resolved LIVE, so it answers for an invoice being issued now. The account an issued line BOOKED is
 *  stamped on `document_line.revenue_account_id` at issue; the credit note's mirror reads that stamp
 *  (A13 `bookedRevenueAccount`), never this function, because the item's account may have changed
 *  since and the pair must net on the account the sale was booked to. */
export function revenueAccountFor(ctx: WorkspaceContext, line: { item_id: string | null; account_override_id?: string | null }): string | undefined {
  return ownRevenueAccountFor(ctx, line) ?? defaultRevenueAccountId(ctx);
}

/** The id of the default account (`invoices.default_revenue_account`); undefined when the chart does not have it. */
export function defaultRevenueAccountId(ctx: WorkspaceContext): string | undefined {
  return accountByNumber(ctx, defaultRevenueAccount(ctx));
}

/** The account a line has of its own: its item's, else a live override; undefined when it books on the default. */
export function ownRevenueAccountFor(ctx: WorkspaceContext, line: { item_id: string | null; account_override_id?: string | null }): string | undefined {
  if (line.item_id !== null) {
    const row = ctx.store.db
      .prepare('SELECT revenue_account_id FROM item WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.item_id) as { revenue_account_id: string | null } | undefined;
    if (row?.revenue_account_id != null) return row.revenue_account_id;
  }
  // D239 (pj-acct-revenue): an hours line B02 generated names its service account (`billing.time_revenue_account`);
  // only an active account of THIS workspace counts (§H-TENANT), else the invoice default as before.
  if (typeof line.account_override_id === 'string' && line.account_override_id.length > 0) {
    const own = ctx.store.db
      .prepare('SELECT id FROM account WHERE workspace_id = ? AND id = ? AND archived = 0')
      .get(ctx.workspaceId, line.account_override_id) as { id: string } | undefined;
    if (own !== undefined) return own.id;
  }
  return undefined;
}
