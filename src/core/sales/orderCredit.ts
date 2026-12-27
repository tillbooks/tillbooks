/**
 * D03 US-D03.54: what a credit note on an order's invoice means for the order. The credit note itself books the same money
 * either way; the person says what became of the goods, and the answer is kept on the credit note (`document.order_effect`):
 *  - `none`: the order stays billed (a price reduction). Nothing is linked. What a credit note without a word always did.
 *  - `bill_again`: the invoice was wrong. Once the credit note is issued, what it credits may be billed on the order again.
 *  - `goods_back`: the customer sent the goods back. They stay billed and credited, so nothing is billed or accrued again,
 *    and the order says how much came back.
 *
 * No relation is guessed: a credited position names its line on the invoice (`credited_line_position`), and that line names
 * the order line it bills (`so_line_invoice`). A line that bills several order lines is credited in full or named by hand.
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import type { CreditOrderLine } from './orderInvoiceLink.js';
import { addExact, ceilMilli, floorMilli, isMore, lessExact, NOTHING, roundedRatio, whole, type Exact } from './unitMath.js';

export const CREDIT_EFFECT_SETTING = 'sales_orders.credit_effect';
const EFFECTS = ['none', 'bill_again', 'goods_back'] as const;
export type OrderEffect = (typeof EFFECTS)[number];

/** A credited position with its quantity and the quantity of the invoice line it credits. */
export interface CreditedPosition {
  position: number;
  quantityMilli: number;
  invoicedMilli: number;
}

interface BilledLink {
  position: number;
  soLineId: string;
  qty: number;
  delivered: number;
  ancillary: number;
}

/** The order lines the positions of an invoice bill. */
function linksOf(ctx: WorkspaceContext, invoiceId: string): BilledLink[] {
  return ctx.store.db
    .prepare(
      `SELECT dl.position, l.so_line_id AS soLineId, l.qty, sl.delivered_qty AS delivered, sl.ancillary
         FROM so_line_invoice l
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? ORDER BY dl.position, l.rowid`,
    )
    .all(ctx.workspaceId, invoiceId) as BilledLink[];
}

/** The share of an order line's quantity a credited part of its invoice line stands for, exactly: three thirds are one whole. */
const shareOf = (link: { qty: number }, credited: { quantityMilli: number; invoicedMilli: number }): Exact =>
  credited.invoicedMilli === 0 ? NOTHING : addExact(NOTHING, { num: BigInt(link.qty) * BigInt(credited.quantityMilli), den: BigInt(credited.invoicedMilli) });

/** What of an order line came back with issued credit notes, in thousandths of the line's unit, rounded once at the end. */
export function returnedQty(ctx: WorkspaceContext, soLineId: string): number {
  const back = returnedExact(ctx, soLineId);
  return Number(roundedRatio(back.num, back.den));
}

/** The same exactly: what has to stay delivered (`reverseDeliveryNote`). */
export function returnedExact(ctx: WorkspaceContext, soLineId: string): Exact {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.qty, cl.quantity_milli AS quantityMilli, il.quantity_milli AS invoicedMilli
         FROM so_line_invoice l
         JOIN document_line il ON il.workspace_id = l.workspace_id AND il.document_id = l.invoice_id AND il.id = l.invoice_line_id
         JOIN document cn ON cn.workspace_id = l.workspace_id AND cn.credited_document_id = l.invoice_id
         JOIN document_line cl ON cl.workspace_id = cn.workspace_id AND cl.document_id = cn.id AND cl.credited_line_position = il.position
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND cn.type = 'credit_note' AND cn.order_effect = 'goods_back'
          AND cn.status NOT IN ('draft', 'cancelled')`,
    )
    .all(ctx.workspaceId, soLineId) as { qty: number; quantityMilli: number; invoicedMilli: number }[];
  return rows.reduce((n, r) => addExact(n, shareOf(r, r)), NOTHING);
}

/** Goods that never left cannot come back (an order billed before its delivery): what may still, against what is said to. */
function moreThanLeft(ctx: WorkspaceContext, soLineId: string, delivered: number, back: Exact): Result | null {
  const max = lessExact(whole(delivered), returnedExact(ctx, soLineId));
  if (!isMore(back, max)) return null;
  return err('exceeds_delivered', { field: 'orderEffect', soLineId, quantityMilli: ceilMilli(back), maxQuantityMilli: Math.max(0, floorMilli(max)) });
}

/**
 * The same question when the credit note is issued: another one may have been issued, or a Lieferschein taken back, since it
 * was drafted. A pure read before any write; null when nothing stands against it.
 */
export function returnRefusal(ctx: WorkspaceContext, creditNoteId: string): Result | null {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.so_line_id AS soLineId, l.qty, cl.quantity_milli AS quantityMilli, il.quantity_milli AS invoicedMilli, sl.delivered_qty AS delivered
         FROM document cn
         JOIN document_line cl ON cl.workspace_id = cn.workspace_id AND cl.document_id = cn.id
         JOIN document_line il ON il.workspace_id = cn.workspace_id AND il.document_id = cn.credited_document_id AND il.position = cl.credited_line_position
         JOIN so_line_invoice l ON l.workspace_id = cn.workspace_id AND l.invoice_id = cn.credited_document_id AND l.invoice_line_id = il.id
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
        WHERE cn.workspace_id = ? AND cn.id = ? AND cn.order_effect = 'goods_back' AND COALESCE(sl.ancillary, 0) = 0`,
    )
    .all(ctx.workspaceId, creditNoteId) as { soLineId: string; qty: number; quantityMilli: number; invoicedMilli: number; delivered: number }[];
  const back = new Map<string, { delivered: number; qty: Exact }>();
  for (const r of rows) back.set(r.soLineId, { delivered: r.delivered, qty: addExact(back.get(r.soLineId)?.qty ?? NOTHING, shareOf(r, r)) });
  for (const [soLineId, b] of back) {
    const refused = moreThanLeft(ctx, soLineId, b.delivered, b.qty);
    if (refused !== null) return refused;
  }
  return null;
}

/**
 * Judge what a credit note does to the order, a pure read before any write. `effect` null: the invoice bills no order, or
 * the caller named its order lines itself (`lines[n].soLineId`), which frees exactly those, as before. `credited` null: a
 * credit of an amount, which takes back no goods and frees none.
 */
export function judgeOrderEffect(
  ctx: WorkspaceContext,
  invoiceId: string,
  asked: unknown,
  named: readonly CreditOrderLine[],
  credited: readonly CreditedPosition[] | null,
): { refusal: Result } | { effect: OrderEffect | null; named: readonly CreditOrderLine[] } {
  const stated = asked === undefined || asked === null ? null : asked;
  if (stated !== null && !EFFECTS.includes(stated as OrderEffect)) return { refusal: err('invalid_input', { field: 'orderEffect', allowed: [...EFFECTS] }) };
  const links = linksOf(ctx, invoiceId);
  if (links.length === 0) {
    return stated === null || stated === 'none' ? { effect: null, named } : { refusal: err('invalid_input', { field: 'orderEffect', reason: 'this invoice bills no order' }) };
  }
  if (named.length > 0) {
    if (stated === null || stated === 'bill_again') return { effect: 'bill_again', named };
    return { refusal: err('invalid_input', { field: 'orderEffect', reason: 'lines[].soLineId frees order lines to be billed again: leave it out, or say bill_again' }) };
  }
  if (credited === null) {
    return stated === null || stated === 'none' ? { effect: 'none', named } : { refusal: err('invalid_input', { field: 'orderEffect', reason: 'a credit of an amount names no goods: credit the positions instead' }) };
  }
  const effect = stated ?? getSetting<string>(ctx, CREDIT_EFFECT_SETTING);
  if (effect === 'ask') return { refusal: err('order_effect_required', { field: 'orderEffect', allowed: [...EFFECTS], setting: CREDIT_EFFECT_SETTING }) };
  if (effect !== 'bill_again' && effect !== 'goods_back') return { effect: 'none', named };

  const freed: CreditOrderLine[] = [];
  const back = new Map<string, Exact>();
  for (const [index, c] of credited.entries()) {
    const billed = links.filter((l) => l.position === c.position);
    if (billed.length > 1 && c.quantityMilli !== c.invoicedMilli) {
      return { refusal: err('invalid_input', { field: `lines[${index}].soLineId`, position: c.position, soLineIds: billed.map((l) => l.soLineId), reason: 'this position bills several order lines: credit it in full, or name the order line' }) };
    }
    for (const l of billed) {
      freed.push({ index, position: c.position, soLineId: l.soLineId });
      if (l.ancillary !== 1) back.set(l.soLineId, addExact(back.get(l.soLineId) ?? NOTHING, shareOf(l, c)));
    }
  }
  if (effect === 'bill_again') return { effect, named: freed };
  for (const [soLineId, qty] of back) {
    const refused = moreThanLeft(ctx, soLineId, links.find((l) => l.soLineId === soLineId)?.delivered ?? 0, qty);
    if (refused !== null) return { refusal: refused };
  }
  return { effect, named };
}
