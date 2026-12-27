/**
 * D00 US-D00.14a (A13), A45 US-A45.2: a bill line typed FROM AN ITEM (`lines[].itemId`) takes the item's expense account
 * and input VAT code where the caller left them open. Called once by every writer of a typed bill (create, record,
 * the dry check, the draft edit) before the bill is judged, so the stored line and the posting say the same.
 *
 * What the caller typed is never touched. An item that has no value of its own fills nothing, so the line is refused as
 * before (`invalid_input` or `needs_account`, `needs_tax_code`). The code goes through the rules of an order line
 * (`resolvePoLineTaxCode`: margin scheme, foreign supplier, the item's code) without the twin of the sales code: a bill
 * line never guesses. Nothing is filled in a book that is not registered for MWST on the day of supply.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { itemCarriesPurchaseCode, itemPurchaseAccount } from './itemPurchaseFill.js';
import type { PurchaseFillWarning } from './itemPurchaseFill.js';
import { resolvePoLineTaxCode } from './poTaxCode.js';
import type { PoLineTaxResolution } from './poTaxCode.js';
import { quantityAmount } from './vendorBillLines.js';

interface FillableBill {
  vendorId?: unknown;
  billDate?: unknown;
  supplyDate?: unknown;
  lines?: unknown;
}

const isOpen = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The input with the open accounts and codes of its item lines filled, and the warnings of the values skipped. */
export function fillBillLinesFromItems<T extends FillableBill>(ctx: WorkspaceContext, input: T): { input: T; warnings: PurchaseFillWarning[] } {
  const warnings: PurchaseFillWarning[] = [];
  if (!Array.isArray(input.lines)) return { input, warnings };
  const day = input.supplyDate ?? input.billDate;
  let filled = false;
  const lines = (input.lines as unknown[]).map((raw, i) => {
    if (raw === null || typeof raw !== 'object') return raw;
    const line = raw as { itemId?: unknown; accountId?: unknown; taxCode?: unknown };
    if (typeof line.itemId !== 'string' || line.itemId === '') return raw;
    const itemId = line.itemId;
    const position = i + 1;
    const add: { accountId?: string; taxCode?: string } = {};
    if (isOpen(line.accountId)) {
      const account = itemPurchaseAccount(ctx, { itemId, position });
      warnings.push(...account.warnings);
      if (account.value !== null) add.accountId = account.value;
    }
    if (isOpen(line.taxCode) && typeof day === 'string' && DAY.test(day) && typeof input.vendorId === 'string' && itemCarriesPurchaseCode(ctx, itemId) && vatRegisteredOn(ctx, day)) {
      const kind = (ctx.store.db.prepare('SELECT kind FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { kind: string | null } | undefined)?.kind ?? null;
      const code = resolvePoLineTaxCode(ctx, { taxCode: undefined, itemId, itemKind: kind, itemSalesCode: null, supplierContactId: input.vendorId, position, day }) as Result & Partial<PoLineTaxResolution>;
      warnings.push(...((code.warnings as PurchaseFillWarning[] | undefined) ?? []));
      if (code.ok && typeof code.taxCode === 'string') add.taxCode = code.taxCode;
    }
    if (Object.keys(add).length === 0) return raw;
    filled = true;
    return { ...line, ...add };
  });
  return { input: filled ? { ...input, lines } : input, warnings };
}

/** A line of a proposed bill that states not everything itself, as it would be booked now. */
export interface FilledBillLine {
  position: number;
  accountId: string | null;
  accountNumber: string | null;
  taxCode: string | null;
  amountMinor: number | null;
}

/**
 * The lines of a PROPOSED bill the item completes, with the account and the code they would be booked with now, so the
 * person who approves sees them and not an empty line. Empty when every line states both. Reads only.
 */
export function filledBillLines(ctx: WorkspaceContext, payload: Readonly<Record<string, unknown>>): FilledBillLine[] {
  const before = Array.isArray(payload.lines) ? (payload.lines as unknown[]) : [];
  const after = fillBillLinesFromItems(ctx, payload as FillableBill).input.lines as unknown[] | undefined;
  return before.flatMap((raw, i) => {
    const line = after?.[i] as { accountId?: unknown; taxCode?: unknown; amountMinor?: unknown; quantity?: unknown; unitPriceMinor?: unknown } | undefined;
    if (line === undefined || line === raw) return [];
    const accountId = typeof line.accountId === 'string' ? line.accountId : null;
    const number = accountId === null ? undefined : (ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string } | undefined);
    const amountMinor = typeof line.amountMinor === 'number' ? line.amountMinor : typeof line.quantity === 'number' && typeof line.unitPriceMinor === 'number' ? quantityAmount(line.quantity, line.unitPriceMinor) : null;
    return [{ position: i + 1, accountId, accountNumber: number?.number ?? null, taxCode: typeof line.taxCode === 'string' ? line.taxCode : null, amountMinor }];
  });
}

/** The result with the skipped values named, or the result itself when nothing was skipped. */
export function withFillWarnings(result: Result, warnings: readonly PurchaseFillWarning[]): Result {
  return warnings.length === 0 ? result : ({ ...(result as Record<string, unknown>), warnings: [...warnings] } as unknown as Result);
}
