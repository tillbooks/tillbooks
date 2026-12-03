/**
 * D00 S5a (the S5 decided block, round 2): EVERY item write checks the sales code and the revenue account it
 * INTRODUCES (create, update, the bulk set, the agent upsert and the import), never the value already stored.
 *
 *   - A sales code (`default_tax_code`) whose kind is not one of `NATURAL_IN_KINDS` (output, zero, exempt) is refused
 *     `tax_code_wrong_direction`: an input, Bezugsteuer or Einfuhrsteuer code on an item would book a sale as a
 *     purchase. The reserved code `none` passes.
 *   - A code whose row is not active (`tax_code.active <> 1`, the posting gate's own reading, `postEntry.ts`) is
 *     refused `tax_code_inactive`. A future `valid_from` is not inactive.
 *   - An archived revenue account is refused `account_archived`.
 *
 * "Introduced" is the `rejectIntroducedUnit` pattern (`item.ts`): a value equal to the stored one (or, on a create,
 * the variant parent's) passes, so renaming an item that carries a legacy code still works. Existence and the income
 * type stay where they were (`validateItemFields`); this module only adds the two refusals the S5 critic named.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { NATURAL_IN_KINDS } from '../vat/applyVat.js';

/** Why a sales code cannot be an item's sales code, or null when it can. Unknown codes are left to the caller. */
export function salesCodeProblem(ctx: WorkspaceContext, code: string): 'tax_code_wrong_direction' | 'tax_code_inactive' | null {
  if (code === 'none') return null;
  const row = ctx.store.db
    .prepare('SELECT kind, active FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, code) as { kind: string; active: number } | undefined;
  if (row === undefined) return null;
  if (!NATURAL_IN_KINDS.has(row.kind)) return 'tax_code_wrong_direction';
  if (row.active !== 1) return 'tax_code_inactive';
  return null;
}

/** Whether an account exists in this workspace and is archived. */
export function accountArchived(ctx: WorkspaceContext, accountId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, accountId) as { archived: number } | undefined;
  return row !== undefined && row.archived === 1;
}

/**
 * Refuse a sales code or a revenue account this write INTRODUCES (a value that differs from `stored`). Undefined and
 * null never refuse (an omitted field, a cleared default).
 */
export function rejectIntroducedSalesDefaults(
  ctx: WorkspaceContext,
  next: { defaultTaxCode?: string | null | undefined; revenueAccountId?: string | null | undefined },
  stored: { defaultTaxCode: string | null; revenueAccountId: string | null },
): Result | null {
  const code = next.defaultTaxCode;
  if (typeof code === 'string' && code !== stored.defaultTaxCode) {
    const problem = salesCodeProblem(ctx, code);
    if (problem !== null) return err(problem, { taxCode: code, field: 'defaultTaxCode' });
  }
  const account = next.revenueAccountId;
  if (typeof account === 'string' && account !== stored.revenueAccountId && accountArchived(ctx, account)) {
    return err('account_archived', { revenueAccountId: account, field: 'revenueAccountId' });
  }
  return null;
}

/** The items whose stored sales code is refused today (wrong direction or inactive): `list_items` `missing: tax_code_invalid`. */
export const INVALID_SALES_CODE_SQL = `(default_tax_code IS NOT NULL AND default_tax_code != 'none' AND EXISTS (
  SELECT 1 FROM tax_code tc WHERE tc.workspace_id = item.workspace_id AND tc.code = item.default_tax_code
    AND (tc.kind NOT IN (${[...NATURAL_IN_KINDS].map((k) => `'${k}'`).join(', ')}) OR tc.active != 1)))`;
