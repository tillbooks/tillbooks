/**
 * THE PARTS OF AN ORDER LINE THAT HAS A DISCOUNT (D04.3a, spec D04 §4.10 point 3).
 *
 * An invoice line bills a part of an order line. What that part comes to is laid once, by `nextPart` (`lineAmount.ts`), and
 * stands on the link (`so_line_invoice.net_minor`): so the parts add up to the order whatever was cancelled, lowered or
 * credited in between. An order line WITHOUT a discount has no part here, and nothing in this file touches it.
 *
 *  - A link whose quantity stands keeps its part. One whose quantity changed gives it back first and is laid again, in the
 *    order of the lines.
 *  - A line at the order's terms follows its link. A price or a discount somebody typed there stays theirs, and the link
 *    still counts the agreed part.
 *  - No document bills more of such a line than the order leaves (`exceeds_order`): nobody agreed a price for the surplus.
 *    It is asked for the whole document once all its lines stand, and thrown, so the call leaves nothing behind.
 *
 * Posts nothing. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { ownPrice } from './agreedPrice.js';
import type { SoLineRow } from './salesOrders.js';
import { stampOfColumns } from './lineDecision.js';
import { agreedFor, amountFor, lineDiscount, lineGross, nextPart, orderNet, partDiscount, type BilledSoFar, type LineDiscount, type OrderAmount } from './lineAmount.js';
import { aboveLineRefusal, DISCOUNT, DiscountRefused, discountOf, discountSaid, offOf, type DiscountColumns, type DiscountedLine, type DiscountInput, type SettledDiscount } from './lineDiscount.js';
import { writeLineDiscount } from './lineWriter.js';
import { stockUnitOf } from './itemUnits.js';
import { NOTHING, addExact, ceilMilli, convertedPrice, exactInUnit, factorOf, factorsOf, floorMilli, isMore, lessExact, roundedRatio, sameFactor, valueOf, whole, type Exact } from './unitMath.js';
import { billedExact, LIVE } from './orderInvoiceLink.js';

/** An order line as far as its amount goes, from its row. */
export function orderAmount(l: { qty: number; unit_price_rappen: number } & DiscountColumns): OrderAmount {
  return { qty: l.qty, unitPriceMinor: l.unit_price_rappen, discount: discountOf(l) };
}

/** What `x` of an order line comes to as it was agreed (`f` of §4.10): the weight of its goods in a charge, the value delivered. */
export function agreedValue(l: { qty: number; unit_price_rappen: number } & DiscountColumns, x: Exact): number {
  return agreedFor(orderAmount(l), x);
}

/** What stands billed of an order line: the quantity and the parts of its net. */
export function billedSoFar(ctx: WorkspaceContext, soLineId: string, only: { excludeDocumentId?: string | undefined; issued?: boolean } = {}): BilledSoFar {
  const net = ctx.store.db
    .prepare(`SELECT COALESCE(SUM(l.net_minor), 0) ${LIVE} AND l.invoice_id <> ?${only.issued === true ? " AND d.status <> 'draft'" : ''}`)
    .pluck()
    .get(ctx.workspaceId, soLineId, only.excludeDocumentId ?? '') as number;
  return { qty: billedExact(ctx, soLineId, only), netMinor: net };
}

/** What an order line comes to, with the parts that stand. */
export function orderLineNet(ctx: WorkspaceContext, l: { id: string; qty: number; unit_price_rappen: number } & DiscountColumns): number {
  const amount = orderAmount(l);
  return amount.discount === null ? lineGross(l.qty, l.unit_price_rappen) : orderNet(amount, billedSoFar(ctx, l.id));
}

/** What an order line still comes to beyond its ISSUED invoices, between 0 and the gross of the open quantity (the forecast). */
export function openNetIssued(ctx: WorkspaceContext, l: { id: string; qty: number; unit_price_rappen: number } & DiscountColumns, openGrossMinor: number): number {
  const issued = billedSoFar(ctx, l.id, { issued: true });
  return Math.max(0, Math.min(openGrossMinor, agreedValue(l, whole(l.qty)) - issued.netMinor));
}

/** The two keys an order line answers, only on a line that has a discount: as stored, and what comes off with the parts that stand. */
export function orderDiscountAnswer(ctx: WorkspaceContext, l: { id: string; qty: number; unit_price_rappen: number } & DiscountColumns): { discount?: DiscountInput; discountMinor?: number } {
  const d = discountOf(l);
  return d === null ? {} : { discount: discountSaid(d), discountMinor: lineGross(l.qty, l.unit_price_rappen) - orderLineNet(ctx, l) };
}

/** A stored order line as far as its discount goes. */
export function discountedOrderLine(ctx: WorkspaceContext, l: { id: string; item_id: string | null; qty: number; unit_price_rappen: number; stamp_unit?: string | null; unit_num?: number | null; unit_den?: number | null } & DiscountColumns): DiscountedLine {
  return {
    itemId: l.item_id,
    quantityMilli: l.qty,
    unitPriceMinor: l.unit_price_rappen,
    stamp: stampOfColumns(l.stamp_unit ?? null, l.unit_num ?? null, l.unit_den ?? null),
    open: false,
    discount: discountOf(l),
    offMinor: orderDiscountAnswer(ctx, l).discountMinor ?? 0,
  };
}

/** The discount a copy of an order line gets for the quantity it takes: an amount agreed for more pieces is shared. */
export function discountOfOrderCopy(l: DiscountColumns, quantityMilli: number): LineDiscount | null {
  const d = discountOf(l);
  if (d === null || d.kind !== 'amount') return d;
  const value = amountFor(d, quantityMilli);
  return value === 0 ? null : { kind: 'amount', value, qty: null };
}

/**
 * Lays the parts of a new invoice, line by line in their order: what each line takes off and what its link holds. Null for an
 * order line without a discount.
 */
export function partLayer(ctx: WorkspaceContext): (l: SoLineRow, quantity: Exact, line: { quantityMilli: number; unitPriceMinor: number }, sameUnit: boolean) => { discount: SettledDiscount; netMinor: number } | null {
  const stands = new Map<string, BilledSoFar>();
  return (l, quantity, line, sameUnit) => {
    const order = orderAmount(l);
    if (order.discount === null) return null;
    const billed = stands.get(l.id) ?? billedSoFar(ctx, l.id);
    const netMinor = nextPart(order, billed, quantity);
    stands.set(l.id, { qty: addExact(billed.qty, quantity), netMinor: billed.netMinor + netMinor });
    const off = partDiscount(lineGross(line.quantityMilli, line.unitPriceMinor), netMinor, valueOf(quantity, l.unit_price_rappen), sameUnit);
    return { discount: discountOfPart(order.discount, off, line.quantityMilli), netMinor };
  };
}

/** The discount as the line of a part carries it: a percent as it is, an amount with its share. */
export function discountOfPart(order: LineDiscount, offMinor: number, quantityMilli: number): SettledDiscount {
  if (order.kind === 'percent') return { ...order, offMinor };
  return { kind: order.kind, value: offMinor, qty: order.kind === 'amount_grows' ? quantityMilli : null, offMinor };
}

/** An order line's discount for the quantity its line has now: an amount that stays is agreed for that quantity. */
export function forOrderLine(discount: LineDiscount | null, quantityMilli: number): LineDiscount | null {
  if (discount === null) return null;
  return { kind: discount.kind, value: discount.value, qty: discount.kind === 'amount' ? quantityMilli : discount.qty };
}

/** One link of a document to an order line with a discount, with both lines. */
interface PartRow {
  linkId: string;
  soLineId: string;
  netMinor: number | null;
  invoiceId: string;
  lineId: string;
  position: number;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  price_open: number | null;
  item_id: string | null;
  unit: string | null;
  unit_num: number | null;
  unit_den: number | null;
  discount_kind: string | null;
  discount_value: number | null;
  discount_qty: number | null;
  so_item_id: string | null;
  so_unit: string | null;
  so_unit_num: number | null;
  so_unit_den: number | null;
  so_qty: number;
  unit_price_rappen: number;
  so_kind: string | null;
  so_value: number | null;
  so_discount_qty: number | null;
  currency: string;
  so_currency: string;
}

/** `every`: also a line with a discount on an order line that has none. */
function partRows(ctx: WorkspaceContext, documentId: string, every = false): PartRow[] {
  return ctx.store.db
    .prepare(
      `SELECT l.id AS linkId, l.so_line_id AS soLineId, l.net_minor AS netMinor, l.invoice_id AS invoiceId, dl.id AS lineId, dl.position, dl.quantity_milli, dl.unit_price_minor, dl.line_total_minor,
              dl.price_open, dl.item_id, dl.unit, dl.unit_num, dl.unit_den, dl.discount_kind, dl.discount_value, dl.discount_qty,
              sl.item_id AS so_item_id, sl.stamp_unit AS so_unit, sl.unit_num AS so_unit_num, sl.unit_den AS so_unit_den, sl.qty AS so_qty, sl.unit_price_rappen,
              sl.discount_kind AS so_kind, sl.discount_value AS so_value, sl.discount_qty AS so_discount_qty, d.currency, so.currency AS so_currency
         FROM so_line_invoice l
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
         JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND (sl.discount_kind IS NOT NULL${every ? ' OR dl.discount_kind IS NOT NULL' : ''})
        ORDER BY dl.position, l.rowid`,
    )
    .all(ctx.workspaceId, documentId) as PartRow[];
}

const orderOf = (r: PartRow): OrderAmount => ({ qty: r.so_qty, unitPriceMinor: r.unit_price_rappen, discount: discountOf({ discount_kind: r.so_kind, discount_value: r.so_value, discount_qty: r.so_discount_qty }) });
const lineUnit = (r: PartRow) => ({ itemId: r.item_id, unitNum: r.unit_num, unitDen: r.unit_den });
const orderUnit = (r: PartRow) => ({ itemId: r.so_item_id, unitNum: r.so_unit_num, unitDen: r.so_unit_den });
const exactOf = (r: PartRow): Exact => exactInUnit({ quantityMilli: r.quantity_milli, ...lineUnit(r) }, orderUnit(r));
const same = (a: Exact, b: Exact): boolean => a.num * b.den === b.num * a.den;

/** The order's price in the unit of the line, as the issue holds the line against it. */
function duePrice(ctx: WorkspaceContext, r: PartRow): number {
  if (r.item_id === null || r.item_id !== r.so_item_id) return r.unit_price_rappen;
  const agreed = ownPrice(ctx, { item_id: r.so_item_id, unit_price_minor: r.unit_price_rappen, unit: r.so_unit, unit_num: r.so_unit_num, unit_den: r.so_unit_den });
  return convertedPrice(r.quantity_milli, agreed.priceMinor, agreed, ownPrice(ctx, r)).afterMinor;
}

/** Whether the line bills the order's article at the order's price. */
const atOrderPrice = (ctx: WorkspaceContext, r: PartRow): boolean => r.item_id === r.so_item_id && r.currency === r.so_currency && r.price_open !== 1 && r.unit_price_minor === duePrice(ctx, r);

/** What the part of a link takes off a line at the order's price. */
function offOfPart(ctx: WorkspaceContext, r: PartRow, netMinor: number): number {
  return partDiscount(lineGross(r.quantity_milli, duePrice(ctx, r)), netMinor, valueOf(exactOf(r), r.unit_price_rappen), sameFactor(lineUnit(r), orderUnit(r)));
}

/** Whether the discount of a stored line is the one its link gives it, whatever its price. */
function atOrderTerms(ctx: WorkspaceContext, r: PartRow): boolean {
  if (r.netMinor === null || r.discount_kind !== r.so_kind) return false;
  return r.so_kind === 'percent' ? r.discount_value === r.so_value : r.discount_value === offOfPart(ctx, r, r.netMinor);
}

/** What the links of a draft to order lines with a discount held before its lines are written. Empty: there is none. */
export type HeldParts = Map<string, { quantity: Exact; netMinor: number | null; lineId: string; atTerms: boolean }>;

export function holdParts(ctx: WorkspaceContext, documentId: string): HeldParts {
  return new Map(partRows(ctx, documentId).map((r) => [r.linkId, { quantity: exactOf(r), netMinor: r.netMinor, lineId: r.lineId, atTerms: atOrderTerms(ctx, r) }]));
}

/**
 * The lines whose AMOUNT off is the share of an order line. A percent says by itself whether it is the order's; an amount
 * does not, so the history of a draft keeps this mark beside it.
 */
export function linesAtOrderTerms(ctx: WorkspaceContext, documentId: string): Set<string> {
  return new Set(partRows(ctx, documentId).filter((r) => r.so_kind !== 'percent' && atOrderTerms(ctx, r)).map((r) => r.lineId));
}

/** What the call says of the discount of a line that bills an order line with one. */
export interface SaidOfPart {
  discount: SettledDiscount | null;
  /** Nothing else was said than what the line had: it follows its link when it stood at the order's terms. */
  asBefore: boolean;
  /** Nothing was said of a new line that names its order line: it is at the order's terms. */
  silent: boolean;
}

/**
 * Lay the parts of a document's links again and give every line at the order's terms the discount of its part. Called with
 * the lines written (at their gross) and the links on them.
 */
export function layParts(ctx: WorkspaceContext, documentId: string, held: HeldParts, said: (lineId: string) => SaidOfPart): void {
  const rows = partRows(ctx, documentId);
  const lines = [...new Set(rows.map((r) => r.soLineId))];
  for (const soLineId of lines) refuseAboveOrder(ctx, documentId, rows.filter((r) => r.soLineId === soLineId));
  const setNet = ctx.store.db.prepare('UPDATE so_line_invoice SET net_minor = ? WHERE workspace_id = ? AND id = ?');
  for (const soLineId of lines) {
    const own = rows.filter((r) => r.soLineId === soLineId);
    const stands = own.filter((r) => {
      const was = held.get(r.linkId);
      return was !== undefined && was.netMinor !== null && same(was.quantity, exactOf(r));
    });
    let billed = billedSoFar(ctx, soLineId, { excludeDocumentId: documentId });
    const add = (r: PartRow): void => {
      billed = { qty: addExact(billed.qty, exactOf(r)), netMinor: billed.netMinor + (r.netMinor as number) };
    };
    for (const r of stands) add(r);
    for (const r of own) {
      if (stands.includes(r)) continue;
      r.netMinor = nextPart(orderOf(r), billed, exactOf(r));
      setNet.run(r.netMinor, ctx.workspaceId, r.linkId);
      add(r);
    }
  }
  for (const r of rows) {
    const word = said(r.lineId);
    const order = orderOf(r).discount as LineDiscount;
    const agreed = word.silent || (order.kind === 'percent' ? word.discount?.kind === 'percent' && word.discount.value === order.value : word.asBefore && held.get(r.linkId)?.atTerms === true && held.get(r.linkId)?.lineId === r.lineId);
    const follows = (agreed || word.discount?.atOrderTerms === true) && atOrderPrice(ctx, r);
    const discount = follows ? discountOfPart(order, offOfPart(ctx, r, r.netMinor as number), r.quantity_milli) : word.discount !== null && word.discount.kind !== 'percent' && word.discount.value === 0 ? null : word.discount;
    const refused = aboveLineRefusal(r.quantity_milli, r.unit_price_minor, discount, r.position, r.price_open === 1);
    if (refused !== null) throw new DiscountRefused(refused);
    const gross = r.price_open === 1 ? 0 : lineGross(r.quantity_milli, r.unit_price_minor);
    writeLineDiscount(ctx, r.lineId, discount, r.price_open === 1 ? 0 : gross - offOf(r.quantity_milli, r.unit_price_minor, discount));
  }
}

/** Refused when a document bills more of an order line with a discount than the other documents leave of it. */
function refuseAboveOrder(ctx: WorkspaceContext, documentId: string, own: readonly PartRow[]): void {
  const first = own[0] as PartRow;
  const open = lessExact(whole(first.so_qty), billedExact(ctx, first.soLineId, { excludeDocumentId: documentId }));
  let asked: Exact = NOTHING;
  let at = first;
  for (const r of own) {
    if (!isMore(asked, open)) at = r;
    asked = addExact(asked, exactOf(r));
  }
  if (!isMore(asked, open)) return;
  const order = ctx.store.db
    .prepare('SELECT o.id, o.number, o.status FROM so_line l JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id WHERE l.workspace_id = ? AND l.id = ?')
    .get(ctx.workspaceId, first.soLineId) as { id: string; number: string; status: string };
  const others = ctx.store.db
    .prepare(`SELECT DISTINCT d.id AS documentId, d.number, d.status, d.created_at ${LIVE} AND d.type = 'invoice' AND l.invoice_id <> ? ORDER BY d.created_at, d.id`)
    .all(ctx.workspaceId, first.soLineId, documentId) as { documentId: string; number: string | null; status: string }[];
  const heldBy = others.map(({ documentId: id, number, status }) => ({ documentId: id, number, status, quantityMilli: ceilMilli(billedExact(ctx, first.soLineId, { onlyDocumentId: id })) }));
  // The order may be raised once it is confirmed only where the company allows it.
  const mayRaise = order.status !== 'cancelled' && getSetting<string>(ctx, 'sales_orders.edit_after_confirm') === 'remainder';
  throw new DiscountRefused(
    err('exceeds_order', {
      documentId,
      position: at.position,
      soLineId: first.soLineId,
      salesOrderId: order.id,
      orderNumber: order.number,
      quantityMilli: ceilMilli(asked),
      maxQuantityMilli: Math.max(0, floorMilli(open)),
      unit: first.so_unit ?? (first.so_item_id === null ? null : stockUnitOf(ctx, first.so_item_id)),
      heldBy,
      ways: [...(mayRaise ? ['sales_order_update'] : []), ...(heldBy.some((h) => h.status === 'draft') ? ['other_draft'] : []), 'own_line'],
      reason: 'this order line has a discount, and the order leaves less of it than this document would bill: raise the order, lower the other draft, or bill the surplus on a line of its own. Nothing was changed.',
    }) as Result,
  );
}

/** Whether a line that bills no order line has the discount an order line would give it: the same percent, the same share of an amount. */
export function fitsDiscount(line: DiscountColumns & { quantity_milli: number; unit_price_minor: number; line_total_minor: number }, order: { qty: number; unit_price_rappen: number } & DiscountColumns, quantity: Exact): boolean {
  const [own, agreed] = [discountOf(line), discountOf(order)];
  if (own === null || agreed === null) return own === agreed;
  if (own.kind !== agreed.kind) return false;
  if (own.kind === 'percent') return own.value === agreed.value;
  return lineGross(line.quantity_milli, line.unit_price_minor) - line.line_total_minor === valueOf(quantity, order.unit_price_rappen) - agreedValue(order, quantity);
}

/**
 * What the discount of the quote's line comes to on an invoice line made from it, against what the invoice line takes off
 * (§4.10 point 9). Null: the same discount, or the same Rappen. The price is judged beside it and on its own.
 */
export function quotedDiscountDiffers(ctx: WorkspaceContext, line: DiscountColumns & { id: string; quantity_milli: number; unit_price_minor: number; line_total_minor: number; unit_num?: number | null; unit_den?: number | null }): { quoteMinor: number; invoiceMinor: number } | null {
  const row = ctx.store.db
    .prepare(
      `SELECT s.discount_kind, s.discount_value, s.discount_qty, s.unit_num, s.unit_den FROM document_line l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.document_id
         JOIN document_line s ON s.workspace_id = l.workspace_id AND s.document_id = d.source_document_id AND s.position = l.source_line_position
        WHERE l.workspace_id = ? AND l.id = ? AND s.item_id IS l.item_id LIMIT 1`,
    )
    .get(ctx.workspaceId, line.id) as (DiscountColumns & { unit_num: number | null; unit_den: number | null }) | undefined;
  if (row === undefined) return null;
  const said = discountOf(row);
  const [fromNum, fromDen] = factorOf(factorsOf(row));
  const [toNum, toDen] = factorOf(factorsOf(line));
  // An amount that grows was agreed for a quantity of the quote's unit: the same quantity in the unit of this line.
  const quoted = said === null || said.qty === null ? said : { ...said, qty: Number(roundedRatio(BigInt(said.qty) * fromNum * toDen, fromDen * toNum)) };
  const own = discountOf(line);
  if (quoted?.kind === own?.kind && quoted?.value === own?.value && (quoted?.qty ?? null) === (own?.qty ?? null)) return null;
  const quoteMinor = lineDiscount(line.quantity_milli, line.unit_price_minor, quoted);
  const invoiceMinor = lineGross(line.quantity_milli, line.unit_price_minor) - line.line_total_minor;
  return quoteMinor === invoiceMinor ? null : { quoteMinor, invoiceMinor };
}

/** What the link of a line gives it against what the line takes off, where they differ (the issue asks why). */
export function partDeviations(ctx: WorkspaceContext, documentId: string): { position: number; soLineId: string; orderMinor: number; invoiceMinor: number }[] {
  return partRows(ctx, documentId, true).flatMap((r) => {
    if (!atOrderPrice(ctx, r)) return [];
    const orderMinor = r.netMinor === null ? 0 : offOfPart(ctx, r, r.netMinor);
    const invoiceMinor = lineGross(r.quantity_milli, r.unit_price_minor) - r.line_total_minor;
    return orderMinor === invoiceMinor ? [] : [{ position: r.position, soLineId: r.soLineId, orderMinor, invoiceMinor }];
  });
}

/** A difference this small on a line billed in parts of a unit is rounding, and no rule heals it. */
const ROUNDING_AT_MOST = 5;

/** The order lines whose standing parts cannot come to what was agreed any more (§4.10 «What no rule heals»). */
export function billedNotAsAgreed(ctx: WorkspaceContext, soLineIds: readonly string[]): unknown[] {
  const read = ctx.store.db.prepare('SELECT id, qty, unit_price_rappen, discount_kind, discount_value, discount_qty FROM so_line WHERE workspace_id = ? AND id = ? AND discount_kind IS NOT NULL');
  const parts = ctx.store.db.prepare(
    `SELECT dl.quantity_milli, dl.item_id, dl.unit_num, dl.unit_den, sl.item_id AS so_item_id, sl.unit_num AS so_unit_num, sl.unit_den AS so_unit_den FROM so_line_invoice l
       JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
       JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
      WHERE l.workspace_id = ? AND l.so_line_id = ?`,
  );
  const lines = [...new Set(soLineIds)].flatMap((id) => {
    const row = read.get(ctx.workspaceId, id) as ({ id: string; qty: number; unit_price_rappen: number } & DiscountColumns) | undefined;
    if (row === undefined) return [];
    const agreedMinor = agreedValue(row, whole(row.qty));
    const netMinor = orderLineNet(ctx, row);
    const differenceMinor = netMinor - agreedMinor;
    if (differenceMinor === 0) return [];
    if (Math.abs(differenceMinor) <= ROUNDING_AT_MOST) {
      const inParts = row.qty % 1000 !== 0 || (parts.all(ctx.workspaceId, id) as PartRow[]).some((r) => exactOf(r).num % (1000n * exactOf(r).den) !== 0n);
      if (inParts) return [];
    }
    return [{ soLineId: id, agreedMinor, netMinor, differenceMinor }];
  });
  return lines.length > 0 ? [{ code: 'billed_not_as_agreed', lines, count: lines.length }] : [];
}

/** Whether a line of this call says anything of its discount. */
export const saysDiscount = (sent: unknown): boolean => {
  const l = (sent ?? {}) as Record<PropertyKey, unknown>;
  return l.discount !== undefined || l[DISCOUNT] !== undefined;
};
