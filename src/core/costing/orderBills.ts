/**
 * B03 US-B03.1, J02 US-J02.9: which purchase order line a counted supplier bill is for, in which quantity, and which goods
 * it bought. A pure read. The accrual (`./components.ts`) falls by the quantity, the goods taken from the store
 * (`./goods.ts`) are set against the goods, so one purchase counts once whether a match ran or not.
 *
 * WHERE THE BOOK HOLDS THE RELATION, best first:
 *  1. the match of the bill (`three_way_match_line`): what it consumed is in `po_line.billed_qty`;
 *  2. a line of the bill that names the order line or its receipt line (`link_bill_line`), or that names an item which
 *     exactly one line of the order the bill was drafted from has;
 *  3. what the bill drafted from the order holds (`po_bill_link.reserved`, `po_bill_draft`).
 *
 * NO PURCHASE DISAPPEARS: a bill counts here only for the share of it the reader counts for the project. A quantity known
 * from 3 alone is worth no more than the bill brings the project before its discount lines (within the match tolerance of the book): a draft
 * somebody lowered to a part delivery leaves the rest accrued. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { shareByKey } from '../accounts/costCentreSpread.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { lineValueForQty, receiptLineValueFor, toleranceMinorFor } from '../purchase/poLineMath.js';
import { getSetting } from '../settings/settings.js';

/** A bill the reader counts for the project (`billCostRows`). */
export interface CountedBill {
  id: string;
  bill_date: string;
  /** What it counts today, after credits and Skonto. */
  base_net_minor: number | null;
  /** The project's share as the bill was written, in base currency at the bill's rate. */
  billed_net_minor: number | null;
  whole?: boolean;
}

/** Goods a bill bought: `qty` stock units of the item at `minor`, the price the bill was written with. */
export interface BoughtGoods {
  itemId: string;
  qty: number;
  minor: number;
  /** The order line they were ordered on, where the book knows it. */
  poLineId: string | null;
}

export interface BillPurchase {
  goods: BoughtGoods[];
  /** Order units per order line, of a bill without a match only: a match stands in `po_line.billed_qty`. */
  billedQty: Map<string, number>;
}

interface OrderPart {
  poLineId: string;
  itemId: string | null;
  projectId: string | null;
  factor: number;
  direct: number;
  /** Order units. */
  qty: number;
  /** The value of `qty` in the currency of the order, and in base currency at the order's own rate. */
  doc: number;
  base: number;
  currency: string;
}

interface BillLine {
  itemId: string | null;
  poLineId: string | null;
  qty: number | null;
  /** The line's net in the bill's currency, and what of it is the project's. */
  net: number;
  share: number;
}

const ORDER_LINE = `SELECT p.id AS poLineId, p.item_id AS itemId, p.project_id AS projectId, COALESCE(p.purchase_factor, 1) AS factor, COALESCE(o.dropship, 0) AS direct,
    o.currency AS currency, COALESCE(p.qty_milli, p.qty * 1000) AS qtyMilli, COALESCE(p.line_total_rappen, p.qty * p.unit_price_rappen) AS docTotal,
    COALESCE(p.line_total_base_rappen, p.qty * p.unit_price_base_rappen) AS baseTotal
  FROM po_line p JOIN purchase_order o ON o.workspace_id = p.workspace_id AND o.id = p.po_id WHERE p.workspace_id = ? AND p.id = ?`;

type OrderLineRow = Omit<OrderPart, 'qty' | 'doc' | 'base'> & { qtyMilli: number; docTotal: number; baseTotal: number };

function orderPart(ctx: WorkspaceContext, poLineId: string, qty: number): OrderPart | null {
  const row = ctx.store.db.prepare(ORDER_LINE).get(ctx.workspaceId, poLineId) as OrderLineRow | undefined;
  if (row === undefined || qty <= 0) return null;
  const { qtyMilli, docTotal, baseTotal, ...line } = row;
  const milli = Math.round(qty * 1000);
  return { ...line, qty, doc: lineValueForQty(docTotal, qtyMilli, milli), base: lineValueForQty(baseTotal, qtyMilli, milli) };
}

/** The order lines the bill's standing match billed. */
function matchedParts(ctx: WorkspaceContext, billId: string, baseCurrency: string): OrderPart[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.po_line_id AS poLineId, l.billed_qty AS qty, l.extended_po_rappen AS base
         FROM three_way_match t JOIN three_way_match_line l ON l.workspace_id = t.workspace_id AND l.match_id = t.id
        WHERE t.workspace_id = ? AND t.bill_id = ? AND t.status IN ('matched', 'partial', 'overridden') AND t.reversing_match_id IS NULL
        ORDER BY l.id`,
    )
    .all(ctx.workspaceId, billId) as { poLineId: string; qty: number; base: number }[];
  return rows.flatMap((r) => {
    const part = orderPart(ctx, r.poLineId, r.qty);
    // In base currency the match keeps the value it judged by, which may be the receipt's own price.
    return part === null ? [] : [{ ...part, base: r.base, doc: part.currency === baseCurrency ? r.base : part.doc }];
  });
}

/** A match from before the one match table (D236): what it billed stands in `po_line.billed_qty` too. */
function legacyMatched(ctx: WorkspaceContext, billId: string): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM po_match WHERE workspace_id = ? AND bill_id = ? AND status IN ('matched', 'overridden') LIMIT 1").get(ctx.workspaceId, billId) !== undefined;
}

/** What the bill holds of the order it was drafted from, and what that is worth at the price frozen at receipt, if known. */
function draftedParts(ctx: WorkspaceContext, billId: string): { parts: OrderPart[]; receiptWorth: number | null } {
  const links = ctx.store.db.prepare('SELECT reserved FROM po_bill_link WHERE workspace_id = ? AND bill_id = ? ORDER BY created_at, po_id').all(ctx.workspaceId, billId) as { reserved: string | null }[];
  const receipt = ctx.store.db.prepare('SELECT qty, unit_cost_rappen, value_rappen FROM goods_receipt_doc_line WHERE workspace_id = ? AND id = ?');
  const lines = new Map<string, number>();
  let worth = 0;
  let received = 0;
  for (const link of links) {
    const held = JSON.parse(link.reserved ?? '{}') as { lines?: Record<string, number>; receiptLines?: Record<string, number> };
    for (const [id, qty] of Object.entries(held.lines ?? {})) lines.set(id, (lines.get(id) ?? 0) + qty);
    for (const [id, qty] of Object.entries(held.receiptLines ?? {})) {
      const row = receipt.get(ctx.workspaceId, id) as { qty: number; unit_cost_rappen: number; value_rappen: number | null } | undefined;
      if (row === undefined) continue;
      worth += receiptLineValueFor(row, qty);
      received += qty;
    }
  }
  const parts = [...lines].flatMap(([id, qty]) => orderPart(ctx, id, qty) ?? []);
  return { parts, receiptWorth: received === [...lines.values()].reduce((s, q) => s + q, 0) ? worth : null };
}

/** The bill's own lines with the project's share of each, by the same key the bill itself is shared by (`projectShareOf`). */
function linesOf(ctx: WorkspaceContext, billId: string, projectId: string): BillLine[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.item_id AS itemId, COALESCE(l.po_line_id, g.po_line_id) AS poLineId, l.quantity AS qty, l.net_minor AS net, l.project_id AS projectId,
              l.splits_json AS splits, h.project_id AS headProject
         FROM vendor_bill_line l
         JOIN vendor_bill h ON h.workspace_id = l.workspace_id AND h.id = l.vendor_bill_id
         LEFT JOIN goods_receipt_doc_line g ON g.workspace_id = l.workspace_id AND g.id = l.receipt_line_id
        WHERE l.workspace_id = ? AND l.vendor_bill_id = ? ORDER BY l.position`,
    )
    .all(ctx.workspaceId, billId) as (Omit<BillLine, 'share'> & { projectId: string | null; splits: string | null; headProject: string | null })[];
  return rows.map(({ projectId: named, splits: json, headProject, ...l }) => {
    const own = named ?? headProject;
    const splits = json === null ? [] : (JSON.parse(json) as { projectId?: string; percent?: number; amountMinor?: number }[]);
    if (splits.length === 0) return { ...l, share: own === projectId ? l.net : 0 };
    const shares = shareByKey(l.net, splits.map((s) => s.amountMinor ?? s.percent ?? 0));
    return { ...l, share: splits.reduce((sum, s, i) => sum + ((s.projectId ?? own) === projectId ? (shares[i] as number) : 0), 0) };
  });
}

/**
 * The order units a line of the bill names. The bill line stores no unit, so where one order unit is several pieces the
 * price says which of the two was meant: 10 at 20.00 on an order of cartons of 5 at 100.00 are 2 cartons. A line that
 * names its order line and no quantity is worth what it bills at the order's price.
 */
function orderUnits(line: BillLine, unit: OrderPart, worthInDoc: number): number {
  const byWorth = unit.doc > 0 ? worthInDoc / unit.doc : 0;
  if (line.qty === null || line.qty <= 0) return byWorth;
  const inPieces = unit.factor > 1 && byWorth > 0 && line.qty / byWorth > Math.sqrt(unit.factor);
  return inPieces ? line.qty / unit.factor : line.qty;
}

/** What one counted bill bought for the project: the goods, and what of its order lines it bills. */
export function purchaseOf(ctx: WorkspaceContext, bill: CountedBill, projectId: string): BillPurchase {
  const out: BillPurchase = { goods: [], billedQty: new Map() };
  const net = bill.billed_net_minor ?? 0;
  if (net <= 0) return out;
  const baseCurrency = baseCurrencyOf(ctx);
  const head = ctx.store.db.prepare('SELECT currency, net_minor AS net, base_net_minor AS base FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, bill.id) as { currency: string; net: number; base: number };
  /** An order value in base currency: at the rate of the bill where both speak one currency, else at the order's. */
  const worthOf = (p: OrderPart): number => (p.currency === head.currency && head.net > 0 ? (p.doc * head.base) / head.net : p.base);
  const bought = (p: OrderPart, minor: number): void => {
    if (p.itemId !== null && p.direct === 0 && p.qty > 0 && minor > 0) out.goods.push({ itemId: p.itemId, qty: p.qty * p.factor, minor, poLineId: p.poLineId });
  };
  // Freight or a price above the order is no price of the goods: a bill of more than its order lines leaves the rest.
  const atOrderPrice = (parts: readonly OrderPart[], money: number, scale: number): void => {
    const all = parts.reduce((s, p) => s + worthOf(p) * scale, 0);
    for (const p of parts) bought({ ...p, qty: p.qty * scale }, Math.round((money * worthOf(p) * scale) / Math.max(all, money)));
  };
  /** How much of `parts` the money pays: all of it within the tolerance the book matches by, else its share. */
  const paid = (parts: readonly OrderPart[], money: number, receiptWorth: number | null): number => {
    const order = parts.reduce((s, p) => s + worthOf(p), 0);
    const worth = receiptWorth === null ? order : Math.min(order, receiptWorth);
    const off = toleranceMinorFor(worth, getSetting<number>(ctx, 'purchasing.match_tolerance_bp'), getSetting<number>(ctx, 'purchasing.match_tolerance_floor_rappen'));
    return worth <= 0 || money >= worth - off ? 1 : Math.max(0, money) / worth;
  };

  const matched = matchedParts(ctx, bill.id, baseCurrency);
  const inCounter = matched.length > 0 || legacyMatched(ctx, bill.id);
  const lines = linesOf(ctx, bill.id, projectId);
  // A discount line lowers every line of the bill alike, so the lines share what is left of the bill by their own net.
  const positive = lines.reduce((s, l) => s + Math.max(l.share, 0), 0);
  if (bill.whole === true && matched.length > 0) {
    // The match says what of the order it bills. An article neither it nor an order line knows is bought beside the order.
    const beside = lines.filter((l) => l.share > 0 && l.poLineId === null && l.itemId !== null && (l.qty ?? 0) > 0 && !matched.some((p) => p.itemId === l.itemId));
    // Where every line is such an article, the bill contradicts its match: the match stands, and beside it is only money it does not explain.
    const contradicts = beside.length > 0 && lines.every((l) => l.share <= 0 || beside.includes(l));
    const part = contradicts ? Math.max(0, net - matched.reduce((s, p) => s + worthOf(p), 0)) / net : 1;
    if (part > 0) for (const l of beside) out.goods.push({ itemId: l.itemId as string, qty: (l.qty as number) * part, minor: Math.round((net * l.share * part) / positive), poLineId: null });
    atOrderPrice(matched, net - out.goods.reduce((s, g) => s + g.minor, 0), 1);
    return out;
  }
  const drafted = matched.length > 0 ? { parts: matched, receiptWorth: null } : draftedParts(ctx, bill.id);
  const named = new Set<string>();
  const loose: { itemId: string; qty: number; minor: number }[] = [];
  let namedMoney = 0;
  for (const l of lines) {
    if (l.net <= 0) continue;
    const ofItem = drafted.parts.filter((p) => p.itemId !== null && p.itemId === l.itemId);
    const poLineId = l.poLineId ?? (ofItem.length === 1 ? (ofItem[0] as OrderPart).poLineId : null);
    const unit = poLineId === null ? null : orderPart(ctx, poLineId, 1);
    // A line of another project names its order line too: that part of the order is not this project's to count.
    if (unit !== null) named.add(unit.poLineId);
    if (l.share <= 0) continue;
    const minor = Math.round((net * l.share) / positive);
    if (unit === null) {
      if (l.itemId !== null && l.qty !== null && l.qty > 0) loose.push({ itemId: l.itemId, qty: (l.qty * l.share) / l.net, minor });
      continue;
    }
    namedMoney += minor;
    const inDoc = unit.currency === head.currency ? l.net : unit.base > 0 ? (((l.net * head.base) / head.net) * unit.doc) / unit.base : 0;
    const qty = (orderUnits(l, unit, inDoc) * l.share) / l.net;
    bought({ ...unit, itemId: l.itemId ?? unit.itemId, qty }, minor);
    if (!inCounter) out.billedQty.set(unit.poLineId, (out.billedQty.get(unit.poLineId) ?? 0) + qty);
  }
  const rest = drafted.parts.filter((p) => !named.has(p.poLineId) && (bill.whole === true || p.projectId === projectId));
  // Goods the bill names by itself and that several lines of its order have are those order lines, not more goods.
  const beside = loose.filter((g) => !rest.some((p) => p.itemId === g.itemId));
  for (const g of beside) out.goods.push({ ...g, poLineId: null });
  if (rest.length === 0) return out;
  const money = net - namedMoney - beside.reduce((s, g) => s + g.minor, 0);
  // A price frozen at receipt prices the draft only where all speak the currency of the book (`purchasing.match_price_basis`).
  const frozen = rest.length === drafted.parts.length && drafted.receiptWorth !== null && [head, ...rest].every((x) => x.currency === baseCurrency) ? (drafted.receiptWorth * head.base) / head.net : null;
  // A discount written on the bill makes the goods cheaper, not fewer.
  const afterDiscount = lines.reduce((s, l) => s + l.share, 0);
  const scale = paid(rest, positive > 0 && afterDiscount > 0 ? (money * positive) / afterDiscount : money, frozen);
  if (scale <= 0) return out;
  atOrderPrice(rest, money, scale);
  if (!inCounter) for (const p of rest) out.billedQty.set(p.poLineId, (out.billedQty.get(p.poLineId) ?? 0) + p.qty * scale);
  return out;
}

/** An order line of the project as the accrual reads it. */
interface AccruedLine {
  id: string;
  received_qty: number;
  billed_qty: number;
}

/**
 * What of each order line of the project is billed, in order units: `po_line.billed_qty` (the matches), less a match whose
 * bill this slice does not hold, plus what the counted bills without a match name. A match lowers nothing here when its
 * bill names no project at all (nobody would count the purchase then) or, where the read cuts at a day, is dated later.
 */
export function billedOnOrderLines(ctx: WorkspaceContext, projectId: string, lines: readonly AccruedLine[], bills: readonly CountedBill[], asOf: string | undefined): Map<string, number> {
  const billed = new Map(lines.map((l) => [l.id, l.billed_qty]));
  if (lines.some((l) => l.billed_qty > 0)) {
    const elsewhere = ctx.store.db
      .prepare(
        `SELECT l.po_line_id AS id, SUM(l.billed_qty) AS qty
           FROM three_way_match t
           JOIN three_way_match_line l ON l.workspace_id = t.workspace_id AND l.match_id = t.id
           JOIN po_line p ON p.workspace_id = l.workspace_id AND p.id = l.po_line_id
           JOIN vendor_bill b ON b.workspace_id = t.workspace_id AND b.id = t.bill_id
           LEFT JOIN three_way_match_ext x ON x.workspace_id = t.workspace_id AND x.match_id = t.id
          WHERE t.workspace_id = ? AND p.project_id = ? AND t.status IN ('matched', 'partial', 'overridden') AND t.reversing_match_id IS NULL
            AND (x.match_id IS NULL OR x.consumption = 'applied')
            AND ((? IS NOT NULL AND b.bill_date > ?)
                 OR (b.project_id IS NULL AND NOT EXISTS (
                       SELECT 1 FROM vendor_bill_line n WHERE n.workspace_id = b.workspace_id AND n.vendor_bill_id = b.id
                          AND (n.project_id IS NOT NULL
                               OR (n.splits_json IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(n.splits_json) WHERE json_extract(value, '$.projectId') IS NOT NULL))))))
          GROUP BY l.po_line_id`,
      )
      .all(ctx.workspaceId, projectId, asOf ?? null, asOf ?? null) as { id: string; qty: number }[];
    for (const e of elsewhere) if (billed.has(e.id)) billed.set(e.id, Math.max(0, (billed.get(e.id) as number) - e.qty));
  }
  if (!lines.some((l) => l.received_qty > (billed.get(l.id) as number))) return billed;
  for (const bill of bills) {
    for (const [id, qty] of purchaseOf(ctx, bill, projectId).billedQty) if (billed.has(id)) billed.set(id, (billed.get(id) as number) + qty);
  }
  return billed;
}
