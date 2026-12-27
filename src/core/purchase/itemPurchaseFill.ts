/**
 * D00 US-D00.14a (A13): an item's own EXPENSE ACCOUNT and INPUT VAT CODE on a purchase line. THE ONLY READER of
 * `item.expense_account_id` and `item.purchase_tax_code`: every maker of a purchase line asks here, so the rule lives
 * once and `test/purchase/item-purchase-fill-chokepoint.test.mjs` can hold it.
 *
 *  - The setting `items.purchase_line.fill` is asked here: under `none` the item is never asked, filled or not.
 *  - A value that cannot be used (an archived account, a code not valid on the line's date) is never booked in
 *    silence: the answer is "nothing", the caller takes its next source, and a named warning says so.
 *  - The account a NEW order line starts with is stamped on the line (`po_line.expense_account_id`) and never changed
 *    on a line that stands, so an order keeps on its bill what it said when it was written.
 *
 * The callers keep the precedence: `poTaxCode.ts` for the code of an order line, `billLineFill.ts` for a typed bill
 * line, `billFromPo.ts` for the account of a bill drafted from an order. Tenant-scoped on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { matchStoredValues, namedLineKey, storedLineKey } from './orderLineMatch.js';
import type { PoLineRow } from './poShared.js';
import { purchaseAccountProblem, purchaseCodeProblem } from './purchaseAccounts.js';

/** A value that was skipped, or a stored value an edit could not keep, as `warnings[]` answers it. */
export type PurchaseFillWarning = Record<string, unknown> & {
  code: 'item_expense_account_skipped' | 'line_expense_account_skipped' | 'item_tax_code_skipped' | 'line_expense_account_reset' | 'line_tax_code_reset';
  position: number;
  itemId: string | null;
  reason: string;
};

/** What the item answers: a usable value, or null with the reason it was skipped (no warning when it has none). */
export interface PurchaseFillAnswer {
  value: string | null;
  warnings: PurchaseFillWarning[];
}

const NOTHING: PurchaseFillAnswer = { value: null, warnings: [] };

interface ItemPurchaseRow {
  expense_account_id: string | null;
  purchase_tax_code: string | null;
  track_stock: number;
}

function readItemPurchase(ctx: WorkspaceContext, itemId: string | null): ItemPurchaseRow | undefined {
  if (itemId === null) return undefined;
  return ctx.store.db
    .prepare('SELECT expense_account_id, purchase_tax_code, track_stock FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as ItemPurchaseRow | undefined;
}

/** Whether an item may be asked for its own values at all. */
function itemIsAsked(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'items.purchase_line.fill') !== 'none';
}

/** The item's expense account for a purchase line, when it has a usable one. */
export function itemPurchaseAccount(ctx: WorkspaceContext, line: { itemId: string | null; position: number }): PurchaseFillAnswer {
  const row = readItemPurchase(ctx, line.itemId);
  const accountId = row?.expense_account_id ?? null;
  if (row === undefined || accountId === null || !itemIsAsked(ctx)) return NOTHING;
  const problem = purchaseAccountProblem(ctx, accountId, row.track_stock === 1);
  if (problem === null) return { value: accountId, warnings: [] };
  return {
    value: null,
    warnings: [{ code: 'item_expense_account_skipped', position: line.position, itemId: line.itemId, accountId, accountNumber: problem.accountNumber, reason: problem.reason }],
  };
}

/** Whether the item has an input VAT code of its own and may be asked for it. */
export function itemCarriesPurchaseCode(ctx: WorkspaceContext, itemId: string | null): boolean {
  return (readItemPurchase(ctx, itemId)?.purchase_tax_code ?? null) !== null && itemIsAsked(ctx);
}

/**
 * The item's input VAT code for a purchase line on `day`. A Bezugsteuer code fills only the line of a foreign supplier
 * (MWSTG Art. 45 Abs. 1 lit. a: services of an enterprise abroad that is not in the Swiss register); a Vorsteuer code
 * never fills one, because a bill without Swiss VAT gives nothing to deduct. An import code fills none at all.
 */
export function itemPurchaseCode(ctx: WorkspaceContext, line: { itemId: string | null; day: string; supplierOrigin: 'domestic' | 'foreign'; position: number }): PurchaseFillAnswer {
  const taxCode = readItemPurchase(ctx, line.itemId)?.purchase_tax_code ?? null;
  if (taxCode === null || !itemIsAsked(ctx)) return NOTHING;
  const judged = purchaseCodeProblem(ctx, taxCode, line.day);
  const reason =
    judged.reason ??
    (judged.kind === 'reverse_charge' && line.supplierOrigin !== 'foreign'
      ? 'supplier_not_foreign'
      : judged.kind !== 'reverse_charge' && line.supplierOrigin === 'foreign'
        ? 'supplier_foreign'
        : null);
  if (reason === null) return { value: taxCode, warnings: [] };
  return { value: null, warnings: [{ code: 'item_tax_code_skipped', position: line.position, itemId: line.itemId, taxCode, day: line.day, reason }] };
}

interface StampLineRow {
  id: string;
  item_id: string | null;
  expense_account_id: string | null;
}

/**
 * Stamp the item's account on the NEW lines of an order, right after they were written. `standing` names the lines that
 * were there before: they are never touched, and neither is a line that already carries an account.
 */
export function stampOrderLineAccounts(ctx: WorkspaceContext, poId: string, standing: Iterable<string>): PurchaseFillWarning[] {
  const before = new Set(standing);
  const warnings: PurchaseFillWarning[] = [];
  const lines = ctx.store.db.prepare('SELECT id, item_id, expense_account_id FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort, id').all(ctx.workspaceId, poId) as StampLineRow[];
  lines.forEach((l, i) => {
    if (before.has(l.id) || l.expense_account_id !== null) return;
    const answer = itemPurchaseAccount(ctx, { itemId: l.item_id, position: i + 1 });
    warnings.push(...answer.warnings);
    if (answer.value !== null) {
      ctx.store.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE workspace_id = ? AND id = ? AND expense_account_id IS NULL').run(answer.value, ctx.workspaceId, l.id);
    }
  });
  return warnings;
}

/**
 * The accounts of an order's lines right after `po_upsert` wrote them (`lines`, in their order). A line keeps the account
 * of the stored line it is (`orderLineMatch.ts`), a new line takes the item's, and a line that cannot be told from
 * another of the same item is asked again and named: the row it was written on may have been the other one's.
 */
export function keepOrderLineAccounts(ctx: WorkspaceContext, poId: string, stored: readonly PoLineRow[], lines: readonly { itemId: string | null; qtyMilli: number; unitPriceMicro: number; priceUnit: number; description?: string | null; projectId?: string | null }[]): PurchaseFillWarning[] {
  const kept = matchStoredValues(stored.map((l) => ({ ...storedLineKey(l), value: l.expense_account_id ?? null })), lines.map((l) => namedLineKey(l)));
  const warnings: PurchaseFillWarning[] = [];
  const numberOf = (id: string | null): string | null =>
    id === null ? null : ((ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { number: string } | undefined)?.number ?? null);
  const rows = ctx.store.db.prepare('SELECT id, item_id, expense_account_id FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort, id').all(ctx.workspaceId, poId) as StampLineRow[];
  rows.forEach((row, i) => {
    const match = kept[i] ?? { kind: 'new' as const };
    let accountId: string | null;
    if (match.kind === 'kept') accountId = match.value;
    else {
      const answer = itemPurchaseAccount(ctx, { itemId: row.item_id, position: i + 1 });
      warnings.push(...answer.warnings);
      accountId = answer.value;
      if (match.kind === 'ambiguous' && match.previous.some((p) => p !== accountId)) {
        warnings.push({ code: 'line_expense_account_reset', position: i + 1, itemId: row.item_id, accountId, accountNumber: numberOf(accountId), previous: match.previous.map(numberOf), reason: 'line_match_ambiguous' });
      }
    }
    if (accountId !== row.expense_account_id) ctx.store.db.prepare('UPDATE po_line SET expense_account_id = ? WHERE workspace_id = ? AND id = ?').run(accountId, ctx.workspaceId, row.id);
  });
  return warnings;
}

/** The account of an order line on its bill: the one the line carries, else the item's. The caller holds the default. */
export function orderLineAccount(ctx: WorkspaceContext, line: { id: string; item_id: string | null }, position: number): PurchaseFillAnswer {
  const stored = (ctx.store.db.prepare('SELECT expense_account_id FROM po_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, line.id) as { expense_account_id: string | null } | undefined)?.expense_account_id ?? null;
  const warnings: PurchaseFillWarning[] = [];
  if (stored !== null) {
    const problem = purchaseAccountProblem(ctx, stored, readItemPurchase(ctx, line.item_id)?.track_stock === 1);
    if (problem === null) return { value: stored, warnings };
    warnings.push({ code: 'line_expense_account_skipped', position, itemId: line.item_id, poLineId: line.id, accountId: stored, accountNumber: problem.accountNumber, reason: problem.reason });
  }
  const answer = itemPurchaseAccount(ctx, { itemId: line.item_id, position });
  return { value: answer.value, warnings: [...warnings, ...answer.warnings] };
}
