/**
 * A17 and D00 (US-D00.14a): which account and which VAT code a purchase line may carry. One leaf, read by the bill
 * (`vendorBill.ts`), by the item writers (`item.ts`, `itemBulk.ts`, `itemImport.ts`) and by the fill
 * (`itemPurchaseFill.ts`), so a value an item accepts is a value a bill line accepts. Reads only, tenant-scoped.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { isStockAccountBySetting } from '../inventory/stockAccount.js';

/** The account TYPES a purchase may be booked to: a cost, or a capitalised asset (15xx). */
export const EXPENSE_ACCOUNT_TYPES: ReadonlySet<string> = new Set(['expense', 'asset']);
/** D342 point 6: what a payment without a bill may settle too: a debt already in the books (a tax, AHV), a private draw. */
export const WITHOUT_BILL_ACCOUNT_TYPES: ReadonlySet<string> = new Set(['expense', 'asset', 'liability', 'equity']);

/**
 * Accounts a supplier bill may never name as its cost side (A17-C3).
 *
 * Two sources, and the choice of NUMBERS over a type rule is stated because it was asked: the chart
 * carries no sub-classification below `asset`/`liability`/`expense`/`income`/`equity`, so no type
 * predicate can admit 1500 Maschinen (a legitimate capitalised purchase) while refusing 1020
 * Bankkonto, and both are `asset`. The numbers are the only vocabulary the seed provides.
 *
 *  1. EVERY number in A14's role map, not four hand-picked members of it. These are the accounts
 *     some engine books as a CONSEQUENCE (settlement, Skonto, write-off, FX, VAT), so a bill's cost
 *     side landing on one folds a purchase into a figure another module derives. 1170/1171 are
 *     `asset` rows and pass the type check above, which is why this list exists at all; the same
 *     sentence is true of 1100 Debitoren, whose corruption breaks A16's OP-Liste reconciliation
 *     (measured by the critic), and of the correction accounts 3800/4900/3805/3806/4906.
 *  2. The liquidity and claims block: 1000 Kassenbestand and 1020 Bankkonto (money accounts: a bill
 *     debiting one invents cash no movement produced, which is exactly what A20/A21 reconcile
 *     against a camt statement), 1109 Wertberichtigung Forderungen (the receivable's contra) and
 *     1176 Guthaben Verrechnungssteuer (a tax claim only its own withholding flow may build).
 *
 * DELIBERATELY NOT RESERVED: 1200 Vorräte, 1300 aktive Rechnungsabgrenzung, 1060 Wertpapiere and
 * the 15xx Anlagevermögen. A stock purchase, a prepaid expense and a capitalised asset are exactly
 * what a supplier bill legitimately books to; over-blocking those would refuse real accounting to
 * protect nothing, since no shipped module derives an invariant from them.
 *
 * The Studio's picker mirrors this set (`app/src/surfaces/Bills/model.ts`), and
 * `test/purchase/studio-bills-fixture.test.mjs` holds the two lists identical.
 */
export const RESERVED_EXPENSE_ACCOUNTS: ReadonlySet<string> = new Set([
  ...Object.values(ROLE_ACCOUNT_NUMBER),
  '1000',
  '1020',
  '1109',
  '1176',
]);

/** Why an account cannot be the cost side of a purchase line. */
export type PurchaseAccountReason =
  | 'unknown'
  | 'archived'
  | 'not_an_expense_or_asset_account'
  | 'reserved_account'
  | 'purchase_account_is_inventory';

/**
 * Whether the stock valuation books onto this account: the stock account by setting, once a valuation run was
 * posted. A purchase of a stock item on it would count the goods twice (the bill, then the valuation).
 */
function valuationPostsTo(ctx: WorkspaceContext, accountId: string): boolean {
  if (!isStockAccountBySetting(ctx, accountId)) return false;
  return ctx.store.db.prepare("SELECT 1 FROM inventory_valuation_run WHERE workspace_id = ? AND status = 'posted' LIMIT 1").get(ctx.workspaceId) !== undefined;
}

/** Judge an account as the cost side of a purchase line of this item kind; null when it can be used. */
export function purchaseAccountProblem(ctx: WorkspaceContext, accountId: string, trackStock: boolean): { reason: PurchaseAccountReason; accountNumber: string | null } | null {
  const acc = ctx.store.db.prepare('SELECT number, type, archived FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as
    | { number: string; type: string; archived: number }
    | undefined;
  if (acc === undefined) return { reason: 'unknown', accountNumber: null };
  const no = (reason: PurchaseAccountReason): { reason: PurchaseAccountReason; accountNumber: string } => ({ reason, accountNumber: acc.number });
  if (acc.archived === 1) return no('archived');
  if (!EXPENSE_ACCOUNT_TYPES.has(acc.type)) return no('not_an_expense_or_asset_account');
  if (RESERVED_EXPENSE_ACCOUNTS.has(acc.number)) return no('reserved_account');
  if (trackStock && valuationPostsTo(ctx, accountId)) return no('purchase_account_is_inventory');
  return null;
}

/**
 * The kinds an item's input VAT code may have: Vorsteuer and Bezugsteuer. NOT `import` (Einfuhrsteuer): such a code says
 * that the amount IS the tax the customs office assessed, so on a line of goods it would claim the whole purchase as
 * Vorsteuer. It belongs on the customs document alone, where a person names it.
 */
export const ITEM_PURCHASE_TAX_KINDS: ReadonlySet<string> = new Set(['input', 'reverse_charge']);

/** Why a code cannot be an item's input VAT code (on `day`, when one is given). */
export type PurchaseCodeReason = 'unknown' | 'wrong_direction' | 'import_code' | 'inactive' | 'not_valid_on_date';

/** Judge a code as an item's input VAT code. Without a `day` the start of its validity is not judged. */
export function purchaseCodeProblem(ctx: WorkspaceContext, code: string, day: string | null): { reason: PurchaseCodeReason; kind: string | null } | { reason: null; kind: string } {
  if (code === 'none') return { reason: 'wrong_direction', kind: 'none' }; // «no MWST» is a choice on a line, never an item's input code
  const row = ctx.store.db.prepare('SELECT kind, active, valid_from FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) as
    | { kind: string; active: number; valid_from: string | null }
    | undefined;
  if (row === undefined) return { reason: 'unknown', kind: null };
  if (row.kind === 'import') return { reason: 'import_code', kind: row.kind };
  if (!ITEM_PURCHASE_TAX_KINDS.has(row.kind)) return { reason: 'wrong_direction', kind: row.kind };
  if (row.active !== 1) return { reason: 'inactive', kind: row.kind };
  if (day !== null && row.valid_from !== null && row.valid_from > day) return { reason: 'not_valid_on_date', kind: row.kind };
  return { reason: null, kind: row.kind };
}

/** The refusal names an item write answers for an account or a code (the same names a sales default uses). */
const ACCOUNT_REFUSAL: Record<PurchaseAccountReason, string> = {
  unknown: 'invalid_purchase_account',
  not_an_expense_or_asset_account: 'invalid_purchase_account',
  reserved_account: 'invalid_purchase_account',
  archived: 'account_archived',
  purchase_account_is_inventory: 'purchase_account_is_inventory',
};
const CODE_REFUSAL: Record<PurchaseCodeReason, string> = {
  unknown: 'unknown_tax_code',
  wrong_direction: 'tax_code_wrong_direction',
  import_code: 'tax_code_wrong_direction',
  inactive: 'tax_code_inactive',
  not_valid_on_date: 'tax_code_inactive',
};

/** The refusal name for an expense account an item write introduces, or null. */
export function itemAccountRefusal(ctx: WorkspaceContext, accountId: string, trackStock: boolean): { error: string; reason: PurchaseAccountReason } | null {
  const problem = purchaseAccountProblem(ctx, accountId, trackStock);
  return problem === null ? null : { error: ACCOUNT_REFUSAL[problem.reason], reason: problem.reason };
}

/** The refusal name for an input VAT code an item write introduces, or null. A code valid later is accepted. */
export function itemCodeRefusal(ctx: WorkspaceContext, code: string): string | null {
  const { reason } = purchaseCodeProblem(ctx, code, null);
  return reason === null ? null : CODE_REFUSAL[reason];
}

/**
 * Refuse an expense account or input VAT code this item write INTRODUCES (a value that differs from `stored`), the
 * pattern of `rejectIntroducedSalesDefaults`: an item whose account was archived since can still be renamed. An item
 * that STARTS to track stock is judged with its stored account too, because the write makes the pair new.
 */
export function rejectIntroducedPurchaseDefaults(
  ctx: WorkspaceContext,
  next: { expenseAccountId?: string | null | undefined; purchaseTaxCode?: string | null | undefined; trackStock: boolean },
  stored: { expenseAccountId: string | null; purchaseTaxCode: string | null; trackStock: boolean },
): Result | null {
  const account = next.expenseAccountId;
  if (account !== undefined && account !== null) {
    if (typeof account !== 'string' || account.length === 0) return err('invalid_input', { field: 'expenseAccountId' });
    if (account !== stored.expenseAccountId) {
      const refusal = itemAccountRefusal(ctx, account, next.trackStock);
      if (refusal !== null) return err(refusal.error, { field: 'expenseAccountId', expenseAccountId: account, reason: refusal.reason });
    }
  }
  const kept = account === undefined || account === stored.expenseAccountId ? stored.expenseAccountId : null;
  if (kept !== null && next.trackStock && !stored.trackStock && purchaseAccountProblem(ctx, kept, true)?.reason === 'purchase_account_is_inventory') {
    return err('purchase_account_is_inventory', { field: 'expenseAccountId', expenseAccountId: kept, reason: 'purchase_account_is_inventory' });
  }
  const code = next.purchaseTaxCode;
  if (code !== undefined && code !== null) {
    if (typeof code !== 'string' || code.length === 0) return err('invalid_input', { field: 'purchaseTaxCode' });
    if (code !== stored.purchaseTaxCode) {
      const refusal = itemCodeRefusal(ctx, code);
      if (refusal !== null) return err(refusal, { field: 'purchaseTaxCode', taxCode: code });
    }
  }
  return null;
}
