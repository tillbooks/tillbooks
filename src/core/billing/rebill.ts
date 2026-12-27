/**
 * D239 slice P3 (area 09, B02 US-B02.32 and .33): EXPENSES TO THE CUSTOMER, the seam. A billable expense or a
 * billable receipt line (area 10's claim line, D240 `sp-use-billable`; A17's bill line later) appears with the
 * hours and goes onto the same draft, at cost or with a mark-up.
 *
 * B02 owns no expense rows. A capability that does registers a SOURCE here at load: it lists its open billable
 * items (tenant-scoped, never another book's project, pj-exp-tenant), claims them onto an invoice line inside
 * B02's transaction (a conditional claim, like the hours: an item another draft took since the read is `lost`),
 * moves a claim to a rewritten line, and gives items back. B02 prices and words the line:
 *  - the price is the item's cost, or `quantity x unit price` for a unit item such as kilometres (pj-exp-units),
 *    plus `billing.expense_markup_percent` rounded ONCE per item (e17: 0 by default, at cost);
 *  - the VAT code is the code of the hours of the same project on this invoice (MWSTG Art. 24 Abs. 1, the
 *    ancillary cost shares the principal supply's treatment; `billing.expense_vat_code = with_hours`, e23), or an
 *    output code at the purchase code's rate (`purchase_rate`); a pass-through item (durchlaufender Posten,
 *    MWSTG Art. 24 Abs. 6 lit. b) carries no VAT.
 * The first source is goods taken from the store (`./stockGoods.ts`, US-B02.36): sold at their own price (`sale`), so
 * neither the mark-up nor the expense VAT rule touches them. A source with nothing open changes nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { lineGross } from '../sales/lineAmount.js';

/** One open billable cost a source offers. Amounts in minor units of `currency`. */
export interface RebillItem {
  source: string;
  id: string;
  projectId: string;
  /** The project's client; B02 checks it against the invoice's contact. */
  contactId: string | null;
  /** The Swiss day the cost arose (its service date on the line). */
  day: string;
  description: string;
  currency: string;
  /** The cost, net of input VAT. Null for goods sold at a price (`sale`). */
  costMinor: number | null;
  /** pj-exp-units: a unit item (kilometres) bills `quantityMilli x unitPriceMinor`; both set or both absent. */
  quantityMilli?: number;
  unitPriceMinor?: number;
  unitLabel?: string;
  /** The input VAT code of the purchase, for `billing.expense_vat_code = purchase_rate`. */
  purchaseTaxCode: string | null;
  /** A durchlaufender Posten: billed without VAT. */
  passThrough: boolean;
  /** pj-exp-receipts: the receipt file, when the source knows one. */
  receiptFileId?: string | null;
  /** US-B02.36: an article sold at its price, with its own VAT code and account. `noPrice` names why it has none. */
  sale?: { itemId: string; taxCode: string | null; noPrice?: string };
}

export interface RebillFilter {
  contactId?: string;
  projectId?: string;
  from?: string;
  through?: string;
  ids?: readonly string[];
}

export interface RebillSource {
  name: string;
  /** The open billable items, tenant-scoped. */
  list(ctx: WorkspaceContext, filter: RebillFilter): RebillItem[];
  /** Claim items onto invoice lines inside B02's transaction; returns the ids another writer took (lost). */
  claim(ctx: WorkspaceContext, claims: readonly { id: string; invoiceLineId: string }[]): string[];
  /** The items claimed onto these invoice lines. */
  linked(ctx: WorkspaceContext, invoiceLineIds: readonly string[]): { id: string; invoiceLineId: string }[];
  /** Move a claim to a rewritten line. */
  repoint(ctx: WorkspaceContext, id: string, invoiceLineId: string): void;
  /** Give items back (open and billable again); returns the ids released. A credit note that did it is named. */
  release(ctx: WorkspaceContext, ids: readonly string[], by?: { creditNoteId: string }): string[];
}

const SOURCES = new Map<string, RebillSource>();

export function registerRebillSource(source: RebillSource): void {
  SOURCES.set(source.name, source);
}

/** For a test: remove a source registered under a name. */
export function unregisterRebillSource(name: string): void {
  SOURCES.delete(name);
}

export function rebillSources(): RebillSource[] {
  return [...SOURCES.values()];
}

export function rebillSource(name: string): RebillSource | undefined {
  return SOURCES.get(name);
}

/** Every open billable item of every source. */
export function openRebillItems(ctx: WorkspaceContext, filter: RebillFilter): RebillItem[] {
  return rebillSources().flatMap((s) => s.list(ctx, filter).map((item) => ({ ...item, source: s.name })));
}

/** The price an item bills: its cost or units, plus the mark-up rounded once (P2 for expenses). */
export function rebillPriceOf(ctx: WorkspaceContext, item: RebillItem): { quantityMilli: number; unitPriceMinor: number; totalMinor: number } {
  if (item.sale !== undefined) {
    const quantityMilli = item.quantityMilli ?? 1000;
    const unitPriceMinor = item.unitPriceMinor ?? 0;
    return { quantityMilli, unitPriceMinor, totalMinor: lineGross(quantityMilli, unitPriceMinor) };
  }
  const markup = Math.max(0, getSetting<number>(ctx, 'billing.expense_markup_percent'));
  const withMarkup = (minor: number): number => Math.round((minor * (100 + markup)) / 100);
  if (typeof item.quantityMilli === 'number' && typeof item.unitPriceMinor === 'number' && item.quantityMilli > 0) {
    const unit = withMarkup(item.unitPriceMinor);
    return { quantityMilli: item.quantityMilli, unitPriceMinor: unit, totalMinor: lineGross(item.quantityMilli, unit) };
  }
  const total = withMarkup(item.costMinor ?? 0);
  return { quantityMilli: 1000, unitPriceMinor: total, totalMinor: total };
}

/** `purchase_rate`: an active output code of this book at the purchase code's rate, else null. */
export function outputCodeAtPurchaseRate(ctx: WorkspaceContext, purchaseTaxCode: string | null): string | null {
  if (purchaseTaxCode === null) return null;
  const purchase = ctx.store.db
    .prepare('SELECT rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, purchaseTaxCode) as { rate_bp: number } | undefined;
  if (purchase === undefined) return null;
  const out = ctx.store.db
    .prepare(
      `SELECT code FROM tax_code WHERE workspace_id = ? AND active = 1 AND rate_bp = ?
          AND kind NOT IN ('input', 'reverse_charge', 'import', 'zero', 'exempt')
        ORDER BY CASE WHEN code LIKE 'UST%' THEN 0 ELSE 1 END, code LIMIT 1`,
    )
    .get(ctx.workspaceId, purchase.rate_bp) as { code: string } | undefined;
  return out?.code ?? null;
}

/** Give back every item claimed onto these lines (a cancelled or rewritten draft, a hand release, a credit note). */
export function releaseRebillOnLines(ctx: WorkspaceContext, invoiceLineIds: readonly string[], by?: { creditNoteId: string }): string[] {
  if (invoiceLineIds.length === 0) return [];
  const released: string[] = [];
  for (const s of rebillSources()) {
    const linked = s.linked(ctx, invoiceLineIds);
    if (linked.length > 0) released.push(...s.release(ctx, linked.map((l) => l.id), by));
  }
  return released;
}

/** What each source has on a draft's lines, captured before a rewrite deletes them. */
export function captureRebill(ctx: WorkspaceContext, invoiceLineIds: readonly string[]): { source: string; id: string; invoiceLineId: string }[] {
  if (invoiceLineIds.length === 0) return [];
  return rebillSources().flatMap((s) => s.linked(ctx, invoiceLineIds).map((l) => ({ source: s.name, ...l })));
}
